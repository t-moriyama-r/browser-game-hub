import { setTimeout as sleep } from 'node:timers/promises';
import {
  InvalidSignatureError,
  type PaymentEvent,
  type PayoutEvent,
  type WebhookInput,
} from '@game-api/payments';
import type { CoreContext, StepOptions } from './context.ts';
import { askFor } from './errands.ts';
import { notFound, ServiceError } from './errors.ts';
import type { WebhookResult } from './payments.ts';
import type { ErrandKind, JobQueue, QueuedJob } from './queue.ts';

/** 時刻までの残りがこれより短ければ、頼み直さずに待つ。ほとんどは、機械ごとの時計のずれ。 */
const WAIT_MS = 2_000;

/** 日時は、列の中では文字になっている。 */
const asDate = (value: Date | string) => new Date(value);
const revive = (event: PaymentEvent): PaymentEvent => ({
  ...event,
  ...('occurredAt' in event && event.occurredAt ? { occurredAt: asDate(event.occurredAt) } : {}),
  ...('respondBy' in event && event.respondBy ? { respondBy: asDate(event.respondBy) } : {}),
  ...('holdUntil' in event && event.holdUntil ? { holdUntil: asDate(event.holdUntil) } : {}),
});

/** 会社からの通知を、受け取って列に並べる所と、列から取り出して片付ける所。 */
export function webhookService(
  { providers, payoutProviders }: CoreContext,
  {
    queue,
    applyPaymentEvent,
    applyPayoutEvent,
    reportTrouble,
    errands,
  }: {
    queue: JobQueue;
    applyPaymentEvent: (provider: string, event: PaymentEvent) => Promise<WebhookResult>;
    applyPayoutEvent: (provider: string, event: PayoutEvent) => Promise<boolean>;
    reportTrouble: (
      kind: 'webhook_failed' | 'payout_webhook_failed',
      provider: string,
    ) => Promise<void>;
    /** 頼まれたときに見に行く仕事。 */
    errands: Record<ErrandKind, (step: StepOptions) => Promise<unknown>>;
  },
) {
  /** 署名を確かめて、列に入れる形に直す。こちらに関係のない通知なら null。 */
  async function readWebhook(
    from: 'payments' | 'payouts',
    name: string,
    input: WebhookInput,
  ): Promise<QueuedJob | null> {
    try {
      if (from === 'payments') {
        const provider = providers.find((p) => p.name === name);
        if (!provider) throw notFound('決済手段');
        const event = await provider.parseEvent(input);
        return event && { kind: 'payment_event', provider: name, event };
      }
      const provider = payoutProviders.find((p) => p.name === name);
      if (!provider) throw notFound('振込の会社');
      const event = await provider.parseEvent(input);
      return event && { kind: 'payout_event', provider: name, event };
    } catch (error) {
      // 署名の違うものは誰でも送れるので、運営には知らせない。設定の誤りなら、取り直したときに分かる。
      if (error instanceof InvalidSignatureError) {
        throw new ServiceError('invalid_signature', {
          ja: '通知の署名が正しくありません',
          en: 'The signature of the notification is not correct',
        });
      }
      throw error;
    }
  }

  return {
    readWebhook,

    /** 通知を受け取り、列に入れ終えてから戻る。例外を投げたときは、会社に送り直してもらう。 */
    async acceptWebhook(...given: Parameters<typeof readWebhook>): Promise<void> {
      const job = await readWebhook(...given);
      if (job) await queue.send(job);
    },

    /** 列から取り出したものを片付ける。何度動かしても、順番が違っても、結果は同じ。例外を投げたら、あとでもう一度渡す。 */
    runJob: async (job: QueuedJob, step: StepOptions = {}): Promise<WebhookResult | boolean> => {
      if ('at' in job) {
        const left = Date.parse(job.at) - Date.now();
        // 長く待てない列から、早く渡された。
        if (left > WAIT_MS) {
          await queue.send(job, left);
          return true;
        }
        // 頼んだ側の時計より先に見に行くと、書いたものが「まだ」に見える。
        for (let rest = left; rest > 0; rest = Date.parse(job.at) - Date.now()) await sleep(rest);
        await errands[job.kind](step);
        // 途中で止められた。残りは、次に取り出したものがする。
        if (step.signal?.aborted) askFor(job.kind);
        return true;
      }
      try {
        switch (job.kind) {
          case 'payment_event':
            return await applyPaymentEvent(job.provider, revive(job.event));
          case 'payout_event':
            return await applyPayoutEvent(job.provider, job.event);
          default:
            // 入れ替えの途中で、新しい版が入れたもの。片付けたことにせず、列に残す。
            throw new Error('知らない種類の仕事です');
        }
      } catch (error) {
        // 知らせることもできなければ、もとの失敗だけを伝える。
        const kind = job.kind === 'payout_event' ? 'payout_webhook_failed' : 'webhook_failed';
        await reportTrouble(kind, job.provider).catch(() => undefined);
        throw error;
      }
    },
  };
}

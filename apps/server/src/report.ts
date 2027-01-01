import type { CodeTrouble } from '@game-api/auth';
import { MailRejectedError } from '@game-api/core';
import { withoutValues, type OperatorAlert } from '@game-api/db';

/** 誤りの記録。会員のアドレスなどの値は、外してから出す。 */
export function report(error: unknown, job?: string): void {
  if (job) console.error(`[${job}]`, withoutValues(error));
  else console.error(withoutValues(error));
}

/** AWS の警報が、この印の付いた行を数える。 */
export const MAILS_CROWDED_LOG = '[mails_crowded]';

export const CODE_TROUBLE_LOGS: Record<CodeTrouble, string> = {
  ...{ wrong: '[code_wrong]', unsent: '[code_unsent]' },
};

/** 確認コードのつまずき。1回を1行で書き、数えるのは警報に任せる。だれのことかは書かない。 */
export function logCodeTrouble(trouble: CodeTrouble, error?: unknown): void {
  // 宛先がないのは、入れたアドレスの間違いで、送る側の故障ではない。
  if (!(error instanceof MailRejectedError)) console.error(CODE_TROUBLE_LOGS[trouble]);
}

/** 確認コードのメールが増えすぎた知らせ。同じ送信の会社を通さずに届くように、記録に書いて、警報に拾わせる。 */
export function logCrowdedMails(alert: OperatorAlert): Promise<void> {
  if (alert.kind === 'mails_crowded')
    console.error(MAILS_CROWDED_LOG, `${alert.state} ${alert.count}/${alert.max}`);
  return Promise.resolve();
}

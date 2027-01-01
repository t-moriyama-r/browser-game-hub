import { setTimeout as sleep } from 'node:timers/promises';
import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, ne, sql } from 'drizzle-orm';
import { schema, type Database } from '@game-api/db';
import type { PaymentEvent, PayoutEvent } from '@game-api/payments';
import type { StepOptions } from './context.ts';

const { queuedJobs } = schema;

/** 列に入れるもの。JSON にして運ぶので、取り出したときの日時は文字になっている。 */
export type QueuedJob =
  | { kind: 'payment_event'; provider: string; event: PaymentEvent }
  | { kind: 'payout_event'; provider: string; event: PayoutEvent }
  /** 仕事の中身はデータベースにあり、これは「見に行って」と伝えるだけ。at より前に渡されたら、列に戻す。 */
  | { kind: ErrandKind; at: string };

/** mails は送るメール、checks は品の確認、checkouts は売れなくなった支払いの画面、marks は持ち物が変わった印、cards は見分けられない止めたカード、saved_cards は残すか外すかを決めるカード、guides は書き直す説明。 */
export type ErrandKind =
  'mails' | 'checks' | 'checkouts' | 'marks' | 'cards' | 'saved_cards' | 'guides';
export type JobKind = QueuedJob['kind'];

/**
 * 頼まれた仕事を、あとで片付けるための列の差し替え口。取り出した側は、core.runJob に渡す。
 * 同じものを2回渡しても、順番が入れ替わってもよい。失うことだけは、あってはいけない。
 */
export interface JobQueue {
  /**
   * 失われない所に書き終えてから戻る。書けなければ、例外を投げる。
   * delayMs がたつまでは渡さない。そんなに長く待てない列なら、待てるだけ待って渡せば、core.runJob が残りを頼み直す。
   */
  send(job: QueuedJob, delayMs?: number): Promise<void>;
}

/** 同時に片付ける数。通知を片付ける時間のほとんどは、決済会社の返事を待っている。 */
const LANES = 16;
const IDLE_MS = 500;
/**
 * 始めたものが、この時間のうちに終わらなければ、途中で落ちたとみて、もう一度取り出す。
 * 決済会社の返事を待つ、いちばん長い時間より長くしておく。
 */
const LEASE_SECONDS = 300;
/** 失敗したとき、次に試すまでの秒。使い切ったら、あきらめて残しておく。合わせて3日ほどになる。 */
const RETRY_SECONDS = [10, 60, 300, 1_800, 7_200, 21_600, 43_200, 86_400, 86_400];
/** attempts 回目が失敗したあと、次に試すまでの秒。もう試さないなら undefined。外の列でも、同じ間を空ける。 */
export const retrySeconds = (attempts: number): number | undefined => RETRY_SECONDS[attempts - 1];

export const ERRANDS = [
  'mails',
  'checks',
  'checkouts',
  'marks',
  'cards',
  'saved_cards',
  'guides',
] as const satisfies JobKind[];
const kindOf = sql<string>`${queuedJobs.job}->>'kind'`;

export interface WorkOptions extends StepOptions {
  /** 列が空になったら戻る。書かなければ、signal が止まるまで待ち続ける。 */
  once?: boolean;
  onError?: (error: unknown) => void;
  /** 取り出す種類。書かなければ、すべて。長くかかる仕事が、通知の片付けをふさがないように、分けて動かす。 */
  kinds?: readonly JobKind[];
  /** 同時に片付ける数。 */
  lanes?: number;
  /** 列が空のとき、次に見るまで(ミリ秒)。 */
  idleMs?: number;
}

/** PostgreSQL の表を使った列。手元とテストと、ワーカーを動かしたままにする置き場所で使う。 */
export function postgresQueue(db: Database) {
  /** 取り出すときに、次に試す時刻を先に書く。ほかのワーカーは同じものを取らず、途中で落ちても後でやり直せる。 */
  const claim = async (kinds?: readonly JobKind[]) => {
    const isMine = kinds ? inArray(kindOf, [...kinds]) : undefined;
    const next = db
      .select({ id: queuedJobs.id })
      .from(queuedJobs)
      .where(and(isNull(queuedJobs.failedAt), lte(queuedJobs.runAt, sql`now()`), isMine))
      .orderBy(asc(queuedJobs.runAt))
      .limit(1)
      .for('update', { skipLocked: true });
    const [claimed] = await db
      .update(queuedJobs)
      .set({
        attempts: sql`${queuedJobs.attempts} + 1`,
        runAt: sql`now() + make_interval(secs => ${LEASE_SECONDS})`,
      })
      .where(eq(queuedJobs.id, sql`(${next})`))
      .returning();
    if (!claimed) return null;
    const job = claimed.job as QueuedJob;
    if (!('at' in job)) return { ...claimed, job };
    // これから見に行くので、もう時刻の来ている同じ頼みは、まとめて済ませたことにする。時刻は、いちばん遅いものに合わせる。
    const others = await db
      .delete(queuedJobs)
      .where(
        and(
          ...[eq(kindOf, job.kind), ne(queuedJobs.id, claimed.id), eq(queuedJobs.attempts, 0)],
          lte(queuedJobs.runAt, sql`now()`),
          // 時計の大きく進んだ機械が入れた分に、ほかの分を待たせない。
          sql`(${queuedJobs.job}->>'at')::timestamptz <= now() + interval '2 seconds'`,
        ),
      )
      .returning({ at: sql<string>`${queuedJobs.job}->>'at'` });
    const at = [job.at, ...others.map((other) => other.at)].reduce((a, b) => (a > b ? a : b));
    return { ...claimed, job: { ...job, at } };
  };

  /** 失敗を控える。その間に、ほかのワーカーが取り直していれば、そちらに任せる。 */
  const retryLater = async (id: string, attempts: number) => {
    const wait = retrySeconds(attempts);
    await db
      .update(queuedJobs)
      .set(
        wait === undefined
          ? { failedAt: sql`now()` }
          : { runAt: sql`now() + make_interval(secs => ${wait})` },
      )
      .where(and(eq(queuedJobs.id, id), eq(queuedJobs.attempts, attempts)));
  };

  return {
    async send(job: QueuedJob, delayMs = 0): Promise<void> {
      const runAt = sql`now() + make_interval(secs => ${delayMs / 1_000})`;
      await db.insert(queuedJobs).values({ job, runAt });
    },

    /** あきらめた分を、もう一度初めからやり直す。やり直す数を返す。 */
    async retryFailed(): Promise<number> {
      const again = await db
        .update(queuedJobs)
        .set({ failedAt: null, attempts: 0, runAt: sql`now()` })
        .where(isNotNull(queuedJobs.failedAt))
        .returning({ id: queuedJobs.id });
      return again.length;
    },

    /** あきらめてから90日たったものを消す。決済会社にも、もう残っていない。 */
    async forgetFailed(): Promise<void> {
      await db.delete(queuedJobs).where(lt(queuedJobs.failedAt, sql`now() - interval '90 days'`));
    },

    /** 列にあるものを、run で片付ける。1つがつまずいても、ほかは止めない。片付けた数を返す。 */
    async work(
      run: (job: QueuedJob, step: StepOptions) => Promise<unknown>,
      {
        signal,
        onStep,
        once = false,
        onError,
        kinds,
        lanes = LANES,
        idleMs = IDLE_MS,
      }: WorkOptions = {},
    ): Promise<number> {
      const running = new Set<Promise<void>>();
      let done = 0;
      const start = ({ id, job, attempts }: NonNullable<Awaited<ReturnType<typeof claim>>>) => {
        const step = { ...(signal ? { signal } : {}), ...(onStep ? { onStep } : {}) };
        const task = run(job, step)
          .then(
            async () => {
              await db.delete(queuedJobs).where(eq(queuedJobs.id, id));
              done += 1;
            },
            async (error: unknown) => {
              onError?.(error);
              await retryLater(id, attempts);
            },
          )
          // 控えられなくても、時間がたてば、もう一度取り出される。
          .catch((error: unknown) => onError?.(error))
          .finally(() => running.delete(task));
        running.add(task);
      };
      try {
        while (!signal?.aborted) {
          if (running.size >= lanes) {
            await Promise.race(running);
            continue;
          }
          onStep?.();
          const claimed = await claim(kinds);
          if (claimed) start(claimed);
          else if (running.size > 0 && once) await Promise.race(running);
          else if (once) break;
          else await sleep(idleMs, undefined, signal ? { signal } : {}).catch(() => undefined);
        }
      } finally {
        await Promise.all(running);
      }
      return done;
    },
  };
}

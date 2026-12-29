import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import { payoutPeriod, today, type Core } from '@game-api/core';
import { deleteExpiredLimits, schema, type Database } from '@game-api/db';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
/** 1つの仕事が、これだけ1つも進まなければ、固まったとみなす。 */
const STUCK = HOUR;

export interface Job {
  name: string;
  /** 終わってから、次に始めるまで(ミリ秒)。 */
  every: number;
  run: (step: { signal: AbortSignal; onStep: () => void }) => Promise<unknown>;
}

/**
 * period ごとに1回だけ動かす。ワーカーがいくつあっても、動くのは1つ。
 * 途中で落ちたり失敗したりすれば印は残らず、次の回にやり直す。止まっていて過ぎた分も、次に動いたときに片付く。
 */
export async function runOnce(
  db: Database,
  job: string,
  period: string,
  run: () => Promise<unknown>,
): Promise<boolean> {
  const { jobRuns } = schema;
  return db.transaction(async (tx) => {
    // 先に印を書いた者が終わるまで、後の者はここで待つ。長くは待たず、次の回に任せる。
    await tx.execute(sql`set local lock_timeout = '2s'`);
    const written = await tx
      .insert(jobRuns)
      .values({ job, period })
      .onConflictDoNothing()
      .returning()
      .catch((error: unknown) => {
        if (isLockTimeout(error)) return null;
        throw error;
      });
    if (!written?.length) return false;
    await run();
    return true;
  });
}

/** 裏で動かす仕事のすべて。どれも、何度動かしても、同時に動かしても、同じ結果になる。 */
export function jobsOf({
  core,
  db,
  now = () => new Date(),
  onError = () => undefined,
}: {
  core: Core;
  db: Database;
  now?: () => Date;
  /** 列の中の仕事が失敗したとき。あとでやり直す。 */
  onError?: (error: unknown) => void;
}): Job[] {
  return [
    // 止める合図があるまで、終わらずに待ち続ける。
    { name: 'queue', every: SECOND, run: (step) => core.workQueue({ ...step, onError }) },
    { name: 'mails', every: 3 * SECOND, run: (step) => core.deliverMails(step) },
    { name: 'checks', every: 10 * SECOND, run: (step) => core.runChecks(step) },
    { name: 'checkouts', every: MINUTE, run: () => core.closeStoppedCheckouts() },
    { name: 'recovery', every: 5 * MINUTE, run: () => core.recoverPayments() },
    { name: 'holds', every: 10 * MINUTE, run: () => core.holdSales() },
    // 1時間ごとに、1日近く見ていないゲームだけを見る。1度に集まらない。
    {
      name: 'pages',
      every: HOUR,
      run: (step) => core.watchPages({ restMs: 23 * HOUR, ...step }),
    },
    {
      name: 'limits',
      every: HOUR,
      run: () => Promise.all([deleteExpiredLimits(db), core.forgetFailedJobs()]),
    },
    {
      ...{ name: 'audit', every: 10 * MINUTE },
      run: () => runOnce(db, 'audit', today(now()), () => core.auditLedger()),
    },
    {
      ...{ name: 'payouts', every: 10 * MINUTE },
      run: () => {
        const at = now();
        return runOnce(db, 'payouts', today(payoutPeriod(at)), () => core.settlePayouts(at));
      },
    },
  ];
}

export interface Worker {
  /** 固まった仕事の名前。空なら、すべて動いている。 */
  stuck: () => string[];
  /** 新しい仕事を始めず、いまの仕事が終わるのを待つ。 */
  stop: () => Promise<void>;
}

/** 仕事ごとに、終わったら間を空けて、また始める。1つがつまずいても、ほかの仕事も、次の回も止めない。 */
export function startJobs(jobs: Job[], onError: (error: unknown, job: string) => void): Worker {
  const stopping = new AbortController();
  const { signal } = stopping;
  const lastStep = new Map(jobs.map(({ name }) => [name, Date.now()]));
  const loop = async ({ name, every, run }: Job) => {
    const onStep = () => void lastStep.set(name, Date.now());
    while (!signal.aborted) {
      try {
        await run({ signal, onStep });
      } catch (error) {
        onError(error, name);
      }
      onStep();
      await sleep(every, undefined, { signal }).catch(() => undefined);
    }
  };
  const loops = jobs.map(loop);
  return {
    stuck: () =>
      jobs
        .filter(({ name, every }) => Date.now() - (lastStep.get(name) ?? 0) > every + STUCK)
        .map(({ name }) => name),
    stop: async () => {
      stopping.abort();
      await Promise.all(loops);
    },
  };
}

/** ワーカーが生きているかを見る入口。固まっていれば 503 を返し、置き場所の側で立ち上げ直す。 */
export function serveHealth(worker: Worker, port: number) {
  return createServer((request, response) => {
    const isUp = request.url === '/up';
    const stuck = isUp ? worker.stuck() : [];
    response.writeHead(isUp ? (stuck.length > 0 ? 503 : 200) : 404, {
      'content-type': 'text/plain',
    });
    response.end(isUp ? (stuck.length > 0 ? `stuck: ${stuck.join(', ')}` : 'ok') : 'Not found');
  }).listen(port);
}

/** 途中でデータベースの文が待ちきれなかったとき。55P03 は lock_not_available。 */
function isLockTimeout(error: unknown): boolean {
  const { code, cause } = error as { code?: unknown; cause?: { code?: unknown } };
  return code === '55P03' || cause?.code === '55P03';
}

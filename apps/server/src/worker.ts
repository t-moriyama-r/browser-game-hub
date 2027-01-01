import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import { createLineRevoker, type LineRevoker } from '@game-api/auth';
import { ERRANDS, payoutPeriod, today, type Core } from '@game-api/core';
import { deleteExpiredCodes, deleteExpiredLimits, schema, type Database } from '@game-api/db';
import type { Settings } from './settings.ts';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
/** LINE に頼みそこねた取り消しを、見回りでやり直す。 */
export const revokerFrom = (
  { providers, authSecret }: Pick<Settings, 'providers' | 'authSecret'>,
  db: Database,
  onError: (error: unknown) => void,
): LineRevoker => createLineRevoker({ db, line: providers.line, secret: authSecret, onError });

/** 1つの仕事が、これだけ1つも進まなければ、固まったとみなす。 */
const STUCK = HOUR;

interface Step {
  signal: AbortSignal;
  onStep: () => void;
}

export interface Job {
  name: string;
  /** 終わってから、次に始めるまで(ミリ秒)。 */
  every: number;
  run: (step: Step) => Promise<unknown>;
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

/**
 * 列に入った仕事を、すぐに片付ける。止める合図があるまで、終わらずに待ち続ける。
 * 品の確認は1件に何分もかかるので、種類ごとに分けて、ほかの仕事をふさがないようにする。
 */
export function queueJobs(core: Core, onError: (error: unknown) => void = () => undefined): Job[] {
  const errands = ERRANDS.map((kind) => ({
    ...{ name: `queue:${kind}`, every: SECOND },
    run: (step: Step) =>
      core.workQueue({ ...step, onError, kinds: [kind], lanes: 1, idleMs: SECOND }),
  }));
  const kinds = ['payment_event', 'payout_event'] as const;
  return [
    { name: 'queue', every: SECOND, run: (step) => core.workQueue({ ...step, onError, kinds }) },
    ...errands,
  ];
}

/**
 * 決まった間隔で見回る仕事。どれも、何度動かしても、同時に動かしても、同じ結果になる。
 * ここで every ごとに動かしても、`sweep` で日に何度かまとめて動かしてもよい。
 */
export function rounds({
  core,
  db,
  revoker,
  now = () => new Date(),
}: {
  core: Core;
  db: Database;
  /** LINE に頼みそこねた取り消しを、やり直す。 */
  revoker: Pick<LineRevoker, 'retry'> | undefined;
  now?: () => Date;
}): Job[] {
  return [
    // メール、品の確認、支払いの画面などは、頼まれたときに動く。ここでは、頼みを列に入れそこねた分のために、見に行くように頼む。
    { name: 'errands', every: 10 * MINUTE, run: () => core.askErrands() },
    { name: 'recovery', every: 5 * MINUTE, run: () => core.recoverPayments() },
    { name: 'holds', every: 10 * MINUTE, run: () => core.holdSales() },
    // 1時間ごとに、1日近く見ていないゲームだけを見る。1度に集まらない。
    {
      name: 'pages',
      every: HOUR,
      run: (step) => core.watchPages({ restMs: 23 * HOUR, ...step }),
    },
    // 登録されたページを、危険なサイトの一覧と照らす。照らせなかった分は、1時間後にまた試す。
    {
      name: 'sites',
      every: HOUR,
      run: (step) => core.checkSites({ restMs: 23 * HOUR, ...step }),
    },
    {
      name: 'limits',
      every: HOUR,
      run: () =>
        Promise.all([
          ...[deleteExpiredLimits(db), deleteExpiredCodes(db), core.forgetFailedJobs()],
          ...[core.tidyCards(), core.forgetBanks()],
        ]),
    },
    // 控えそこねた顧客を探してから、残すか外すかを決め、外しそこねた分をやり直す。
    {
      name: 'saved-cards',
      every: HOUR,
      run: async (step) => {
        try {
          await core.findLostCards();
        } finally {
          await core.settleSavedCards(step);
        }
      },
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
    // ここから先は、よそのサービスを待つので、精算のあとにする。
    // 申し立てや運営の確認が続く間、写真を消さずに置く。1日に何度か見れば足りる。
    { name: 'pictures', every: 6 * HOUR, run: (step) => core.holdPictures(step) },
    ...(revoker
      ? [{ name: 'revocations', every: HOUR, run: (step: Step) => revoker.retry(step) }]
      : []),
  ];
}

/** 見回りを、1つずつ、1回だけ動かす。1つがつまずいても、残りは動かす。つまずいた仕事の名前を返す。 */
export async function sweep(
  jobs: Job[],
  signal: AbortSignal,
  onError: (error: unknown, job: string) => void,
): Promise<string[]> {
  const failed: string[] = [];
  for (const { name, run } of jobs) {
    if (signal.aborted) break;
    try {
      await run({ signal, onStep: () => undefined });
    } catch (error) {
      onError(error, name);
      failed.push(name);
    }
  }
  return failed;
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

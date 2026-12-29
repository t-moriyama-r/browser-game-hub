import type { Core, ErrandKind, JobQueue, QueuedJob } from '@game-api/core';

/** 外の列の代わり。入れたものを控えるだけで、データベースは使わない。 */
export function memoryQueue() {
  let jobs: { job: QueuedJob; delayMs: number }[] = [];
  let isDown = false;
  const queue: JobQueue = {
    send: (job, delayMs = 0) => {
      if (isDown) return Promise.reject(new Error('列に届かない'));
      // 外の列は、文字にして運ぶ。
      jobs.push({ job: JSON.parse(JSON.stringify(job)) as QueuedJob, delayMs });
      return Promise.resolve();
    },
  };
  const isKind = (kind: ErrandKind) => (one: { job: QueuedJob }) => one.job.kind === kind;
  return {
    queue,
    /** 待っている頼みの、いまから待つ時間(ミリ秒)。 */
    waits: (kind: ErrandKind) => jobs.filter(isKind(kind)).map(({ delayMs }) => delayMs),
    /** 待たなくてよい分を、空になるまで片付ける。片付けた種類を返す。 */
    work: async (core: Core): Promise<string[]> => {
      const done: string[] = [];
      for (;;) {
        const next = jobs.find(({ delayMs }) => delayMs === 0);
        if (!next) return done;
        jobs = jobs.filter((one) => one !== next);
        await core.runJob(next.job);
        done.push(next.job.kind);
      }
    },
    /** 待つはずの時間がたったことにする。時計は、使う側で進める。 */
    ripen: () => (jobs = jobs.map(({ job }) => ({ job, delayMs: 0 }))),
    clear: () => (jobs = []),
    /** 入れられないようにする。 */
    down: (value: boolean) => (isDown = value),
  };
}

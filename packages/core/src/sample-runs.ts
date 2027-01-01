import { eq, sql } from 'drizzle-orm';
import { SAMPLE_IDS, trySample, type Runner } from '@game-api/checks';
import { schema, type Transaction } from '@game-api/db';
import type { checkRunService } from './check-runs.ts';
import type { CheckOptions, CoreContext } from './context.ts';
import { askFor } from './errands.ts';
import { defaultRunWaits } from './report-runs.ts';
import { sdkUrlsOf } from './sdk-tag.ts';

const { sampleRuns } = schema;
const NAME = 'sample';
const DAY = 24 * 60 * 60_000;

/** 商品を止める前に、見本のゲームを動かして、こちらの故障と見分ける。 */
export function sampleService(
  context: CoreContext,
  settings: () => CheckOptions,
  albums: ReturnType<typeof checkRunService>,
) {
  const { db, onOperatorAlert } = context;
  const runSample = async (runner: Runner): Promise<boolean> => {
    const album = await albums.open({ gameId: null, kind: 'sample', hash: '' }, [
      { productId: null, keys: SAMPLE_IDS, steps: null },
    ]);
    const works = await trySample(runner, sdkUrlsOf(context), album.camera);
    await album.close(() => ({ result: works ? 'works' : 'broken' }));
    return works;
  };
  /**
   * 見本も動かないか。動かなければ、運営に1日1回だけ知らせる。
   * 動かない結果は、しばらく使い回す。動く結果は、うまくいかなかった回を始めた since よりあとの分だけを使う。そのあとで壊れたかもしれないため。
   */
  const isOurFault = async (since: Date): Promise<boolean> => {
    const { runner, runWaits = defaultRunWaits } = settings();
    const now = new Date();
    const mine = eq(sampleRuns.name, NAME);
    const last = await db.query.sampleRuns.findFirst({ where: mine });
    const isFresh =
      last !== undefined &&
      (last.works ? last.ranAt >= since : now.getTime() - last.ranAt.getTime() < runWaits.fresh);
    const works = isFresh ? last.works : await runSample(runner);
    const ran = { ranAt: isFresh ? last.ranAt : now, works };
    // 期限を延ばし終えるまでは、動くようになっても消さない。
    const pausedAt = works ? null : now;
    const isTold = await db.transaction(async (tx) => {
      await tx
        .insert(sampleRuns)
        .values({ name: NAME, ...ran, pausedAt })
        .onConflictDoUpdate({
          target: sampleRuns.name,
          set: { ...ran, pausedAt: sql`coalesce(${sampleRuns.pausedAt}, excluded.paused_at)` },
        });
      if (works) return true;
      const [row] = await tx.select().from(sampleRuns).where(mine).for('update');
      if (row?.toldAt && now.getTime() - row.toldAt.getTime() < DAY) return true;
      await tx.update(sampleRuns).set({ toldAt: now }).where(mine);
      return false;
    });
    // 動かした回だけが、次に見に来る時刻を決める。仕事が動くたびに頼むと、予定が増え続ける。
    if (!works && !isFresh) askFor('checks', new Date(now.getTime() + runWaits.fresh));
    if (!isTold) await onOperatorAlert({ kind: 'checks_broken' });
    return !works;
  };
  /** 前に壊れていると分かり、まだ直っていないか。直るまでは、どの商品も確かめない。 */
  const isStillBroken = async (): Promise<boolean> => {
    const last = await db.query.sampleRuns.findFirst({ where: eq(sampleRuns.name, NAME) });
    return last?.works === false && (await isOurFault(new Date()));
  };
  /**
   * 壊れていた間の長さだけ move を呼び、運営の期限を延ばす。isOver は、もう直ったか。
   * 壊れているかは、待っている仕事がなくても、ここで見る。
   */
  const pause = async (
    move: (tx: Transaction, by: { from: Date; to: Date; isOver: boolean }) => Promise<void>,
  ): Promise<void> => {
    const mine = eq(sampleRuns.name, NAME);
    const before = await db.query.sampleRuns.findFirst({ where: mine });
    if (!before?.pausedAt && before?.works !== false) return;
    const isOver = !(await isStillBroken());
    await db.transaction(async (tx) => {
      const [row] = await tx.select().from(sampleRuns).where(mine).for('update');
      // ほかのワーカーが、もう延ばし終えた。
      if (!row || (row.works && !row.pausedAt)) return;
      const to = new Date();
      await move(tx, { from: row.pausedAt ?? row.ranAt, to, isOver });
      await tx
        .update(sampleRuns)
        .set({ pausedAt: isOver ? null : to })
        .where(mine);
    });
  };
  return { isOurFault, isStillBroken, pause };
}

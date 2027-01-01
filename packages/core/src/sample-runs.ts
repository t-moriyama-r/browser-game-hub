import { eq } from 'drizzle-orm';
import { trySample } from '@game-api/checks';
import { schema } from '@game-api/db';
import type { CheckOptions, CoreContext } from './context.ts';
import { defaultRunWaits } from './report-runs.ts';
import { sdkUrlsOf } from './sdk-tag.ts';

const { sampleRuns } = schema;
const NAME = 'sample';
const DAY = 24 * 60 * 60_000;

/** 商品を止める前に、見本のゲームを動かして、こちらの故障と見分ける。 */
export function sampleService(context: CoreContext, settings: () => CheckOptions) {
  const { db, onOperatorAlert } = context;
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
    const works = isFresh ? last.works : await trySample(runner, sdkUrlsOf(context));
    const ran = { ranAt: isFresh ? last.ranAt : now, works };
    const isTold = await db.transaction(async (tx) => {
      await tx
        .insert(sampleRuns)
        .values({ name: NAME, ...ran })
        .onConflictDoUpdate({ target: sampleRuns.name, set: ran });
      if (works) return true;
      const [row] = await tx.select().from(sampleRuns).where(mine).for('update');
      if (row?.toldAt && now.getTime() - row.toldAt.getTime() < DAY) return true;
      await tx.update(sampleRuns).set({ toldAt: now }).where(mine);
      return false;
    });
    if (!isTold) await onOperatorAlert({ kind: 'checks_broken' });
    return !works;
  };
  /** 前に壊れていると分かり、まだ直っていないか。直るまでは、どの商品も確かめない。 */
  const isStillBroken = async (): Promise<boolean> => {
    const last = await db.query.sampleRuns.findFirst({ where: eq(sampleRuns.name, NAME) });
    return last?.works === false && (await isOurFault(new Date()));
  };
  return { isOurFault, isStillBroken };
}

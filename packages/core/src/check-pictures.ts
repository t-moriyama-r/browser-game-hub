import { and, between, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import type { Seen } from '@game-api/checks';
import type { CheckRunView, ProductRunsView } from '@game-api/contracts';
import { schema, type KeptShot } from '@game-api/db';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import { latestVersion } from './catalog.ts';
import type { CoreContext } from './context.ts';
import { KEPT_FOR } from './picture-holds.ts';
import { notFound, ServiceError } from './errors.ts';

const { auditLogs, checkRuns, games, products } = schema;

/** 画面に出す回数。見本のゲームの分は、別に数える。 */
const RUNS_SHOWN = 20;
const SAMPLES_SHOWN = 3;
/** 1回の確認と見本を、続けて動かし終えるまでの長さ。 */
const NEAR_MS = 40 * 60_000;
/** 見本の結果を使い回す長さ。 */
const REUSED_MS = 60 * 60_000;
/** 「画面を見る」を押してから、写真を受け取れる長さ。過ぎたら、もう一度押して、見た記録を残してもらう。 */
const VIEW_MS = 5 * 60_000;
const KEPT = /^kept\/([0-9a-f-]{36})\.jpg$/;

const idOf = ({ key }: KeptShot): string | undefined => KEPT.exec(key)?.[1];

/** 商品を動かして確かめた記録と、そのときの画面を、運営の人だけが見る。開発者と買った人には渡さない。 */
export function checkPictureService({ db, checks }: CoreContext) {
  const archive = checks?.archive;

  const viewOf = (run: typeof checkRuns.$inferSelect): CheckRunView => {
    // 置き場所が期限で消した分は、もうないものとして見せる。
    const isOver = !run.isHeld && Date.now() - run.startedAt.getTime() > KEPT_FOR;
    const shots = isOver ? [] : run.shots;
    const { reason = null, steps = null, lost = [] } = run.details ?? {};
    const seen = (run.details?.seen ?? []) as Seen[];
    return {
      ...{ id: run.id, kind: run.kind, result: run.result, isOurs: run.isOurs },
      at: run.startedAt.toISOString(),
      pictures: isOver && run.shots.length > 0 ? 'expired' : run.pictures,
      ...{ reason, lost, seen },
      steps: steps === null ? null : JSON.stringify(steps),
      shots: shots.flatMap((shot) => {
        const id = idOf(shot);
        const { item, scene, step, isMissed } = shot;
        return id ? [{ id, item, scene, step, isMissed }] : [];
      }),
    };
  };

  const runOf = async (runId: string) => {
    const run = await db.query.checkRuns.findFirst({ where: eq(checkRuns.id, runId) });
    if (!run) throw notFound('確認の記録');
    return run;
  };

  /**
   * その回の故障を見分けるのに使った見本。使えなかった回のすぐあとに動かすが、少し前の結果を使い回すこともある。
   * 見本の多い日でも、どの回にも近い分が並ぶように、回ごとに探す。
   */
  const samplesNear = (at: Date) =>
    db
      .select()
      .from(checkRuns)
      .where(
        and(
          ...[isNull(checkRuns.productId), eq(checkRuns.kind, 'sample')],
          between(
            checkRuns.startedAt,
            new Date(at.getTime() - REUSED_MS),
            new Date(at.getTime() + NEAR_MS),
          ),
        ),
      )
      .orderBy(
        sql`abs(extract(epoch from ${checkRuns.startedAt} - ${at.toISOString()}::timestamptz))`,
      )
      .limit(SAMPLES_SHOWN);

  return {
    /** その商品を動かした記録。こちらの故障と見分けられるように、同じころに見本を動かした分も並べる。 */
    async listCheckRuns(productId: string): Promise<ProductRunsView> {
      const [product] = await db
        .select({ id: products.id, key: products.key, gameName: games.name })
        .from(products)
        .innerJoin(games, eq(games.id, products.gameId))
        .where(eq(products.id, productId));
      if (!product) throw notFound('商品');
      const runs = await db
        .select()
        .from(checkRuns)
        .where(eq(checkRuns.productId, productId))
        .orderBy(desc(checkRuns.startedAt))
        .limit(RUNS_SHOWN);
      const near = await Promise.all(runs.map(({ startedAt }) => samplesNear(startedAt)));
      const samples = new Map(near.flat().map((run) => [run.id, run]));
      const all = [...runs, ...samples.values()].map(viewOf);
      const name = (await latestVersion(db, product.id))?.name ?? product.key;
      return {
        name,
        gameName: product.gameName,
        runs: all.sort((a, b) => b.at.localeCompare(a.at)),
      };
    },

    /** 写真を見る前に、だれが、どの回を見るかを残す。 */
    async openPictures(runId: string, by: Pick<OperatorAction, 'operatorId'>): Promise<void> {
      const { gameId, productId } = await runOf(runId);
      await record(db, {
        ...{ actor: operatorActor(by), action: 'check_run.viewed', subjectId: runId, gameId },
        detail: { productId },
      });
    },

    /** 写真の中身。見た記録を残してから5分の間だけ渡す。 */
    async readPicture(
      { runId, pictureId }: { runId: string; pictureId: string },
      by: Pick<OperatorAction, 'operatorId'>,
    ): Promise<Uint8Array> {
      const isOpened = await db.query.auditLogs.findFirst({
        columns: { id: true },
        where: and(
          ...[eq(auditLogs.actor, operatorActor(by)), eq(auditLogs.action, 'check_run.viewed')],
          ...[eq(auditLogs.subjectId, runId)],
          gt(auditLogs.createdAt, new Date(Date.now() - VIEW_MS)),
        ),
      });
      if (!isOpened)
        throw new ServiceError('forbidden', {
          ja: '時間が過ぎました。もう一度「画面を見る」を押してください',
          en: 'This has expired. Please open the pictures again',
        });
      const shot = (await runOf(runId)).shots.find((one) => idOf(one) === pictureId);
      const jpeg = shot && (await archive?.get(shot.key));
      if (!jpeg) throw notFound('写真');
      return jpeg;
    },

    /** 残しておけないものが写った写真を、1枚だけ消す。文字の記録は残る。 */
    async removePicture(
      { runId, pictureId }: { runId: string; pictureId: string },
      by: OperatorAction,
    ): Promise<void> {
      await db.transaction(async (tx) => {
        const [run] = await tx
          .select()
          .from(checkRuns)
          .where(eq(checkRuns.id, runId))
          .for('update');
        const shot = run?.shots.find((one) => idOf(one) === pictureId);
        if (!run || !shot || !archive) throw notFound('写真');
        await tx
          .update(checkRuns)
          .set({ shots: run.shots.filter((one) => one !== shot) })
          .where(eq(checkRuns.id, runId));
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'check_run.picture_removed', subjectId: runId },
          ...{ gameId: run.gameId, detail: { productId: run.productId, reason: by.reason } },
        });
        // 最後に消す。消せなければ、記録も元に戻り、もう一度押せる。
        await archive.remove(shot.key);
      });
    },
  };
}

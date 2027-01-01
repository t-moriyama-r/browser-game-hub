import { and, between, desc, eq, gt, or } from 'drizzle-orm';
import type { Seen } from '@game-api/checks';
import type { CheckRunView, ProductRunsView } from '@game-api/contracts';
import { schema, type KeptShot } from '@game-api/db';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import { latestVersion } from './catalog.ts';
import type { CoreContext } from './context.ts';
import { notFound, ServiceError } from './errors.ts';

const { auditLogs, checkRuns, games, products } = schema;

/** 画面に出す回数。見本のゲームの分は、別に数える。 */
const RUNS_SHOWN = 20;
const SAMPLES_SHOWN = 40;
/** 1回の確認と見本を、続けて動かし終えるまでの長さ。 */
const NEAR_MS = 40 * 60_000;
/** 置き場所が自分で消すまでの日数。過ぎた分は、もうないものとして見せる。 */
const KEPT_DAYS = 180;
/** 「画面を見る」を押してから、写真を受け取れる長さ。過ぎたら、もう一度押して、見た記録を残してもらう。 */
const VIEW_MS = 5 * 60_000;
const KEPT = /^kept\/([0-9a-f-]{36})\.jpg$/;

const idOf = ({ key }: KeptShot): string | undefined => KEPT.exec(key)?.[1];

/** 商品を動かして確かめた記録と、そのときの画面を、運営の人だけが見る。開発者と買った人には渡さない。 */
export function checkPictureService({ db, checks }: CoreContext) {
  const archive = checks?.archive;

  const viewOf = (run: typeof checkRuns.$inferSelect): CheckRunView => {
    const isOver = Date.now() - run.startedAt.getTime() > KEPT_DAYS * 24 * 60 * 60_000;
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
      // 見本は、使えなかった回のすぐあとに動かす。古い回の分も並べられるように、回ごとに近い分を探す。
      const near = runs.map(({ startedAt }) =>
        between(checkRuns.startedAt, startedAt, new Date(startedAt.getTime() + NEAR_MS)),
      );
      const samples =
        near.length > 0
          ? await db
              .select()
              .from(checkRuns)
              .where(and(eq(checkRuns.kind, 'sample'), or(...near)))
              .orderBy(desc(checkRuns.startedAt))
              .limit(SAMPLES_SHOWN)
          : [];
      const all = [...runs, ...samples].map(viewOf);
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

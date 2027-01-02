import { and, eq, gt, inArray, lte, or, sql } from 'drizzle-orm';
import { schema } from '@game-api/db';
import { carryOut, closeHold, dropHeld } from './card-holds.ts';
import type { CoreContext, StepOptions } from './context.ts';
import { askFor } from './errands.ts';
import { defaultWaits } from './file-watch.ts';
import { findSales, judgeSale, type Sale } from './sale-evidence.ts';

const { cardHolds, gamePages, itemReports, orders, players, productChecks } = schema;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** 一度に読む購入の数。 */
const BATCH = 500;
/** 品が使えるかを決められない購入が残っているとき、もう一度見に行くまで。 */
const LOOK_AGAIN = HOUR;

/** 売れた品の中身を見に行き、使えるかを決めて、枠を締めるか、購入を取り消す。 */
export function saleCheckService(context: CoreContext) {
  const { db, providers } = context;

  /** まだ締めていない枠の、確認中の注文。 */
  const waiting = and(eq(orders.status, 'checking'), eq(cardHolds.status, 'open'));

  /**
   * 売れたあとにまだ見ていないゲーム。同じゲームは、everyMs に1回まで。
   * 開けなかったゲームと、見ても決まらない購入が残っているゲームは、間をあけてまた見る。
   */
  async function gamesToSee(): Promise<string[]> {
    const { checks } = context;
    if (!checks) return [];
    const { everyMs = MINUTE } = checks.sales ?? {};
    const { again } = checks.fileWaits ?? defaultWaits;
    const rows = await db
      .select({
        gameId: players.gameId,
        lookedAt: gamePages.lookedAt,
        triedAt: gamePages.triedAt,
        failedAt: gamePages.failedAt,
        soldAt: sql`max(${orders.heldAt})`.mapWith(orders.heldAt),
      })
      .from(orders)
      .innerJoin(cardHolds, eq(cardHolds.id, orders.holdId))
      .innerJoin(players, eq(players.id, orders.playerId))
      .leftJoin(gamePages, eq(gamePages.gameId, players.gameId))
      .where(waiting)
      .groupBy(players.gameId, gamePages.gameId);
    const now = Date.now();
    return rows.flatMap(({ gameId, lookedAt, triedAt, failedAt, soldAt }) => {
      const seen = lookedAt?.getTime() ?? 0;
      const isNew = soldAt.getTime() >= seen;
      const tried = (triedAt ?? failedAt)?.getTime() ?? 0;
      const at = failedAt ? tried + again : seen + (isNew ? everyMs : LOOK_AGAIN);
      if (at > now) askFor('checks', new Date(at));
      return at > now ? [] : [gameId];
    });
  }

  /** 見に行った中身で決められる購入を、すべて決める。 */
  async function settleSales({ signal, onStep }: StepOptions = {}): Promise<void> {
    if (!context.checks) return;
    const { batch = BATCH } = context.checks.sales ?? {};
    const failures: unknown[] = [];
    const seen = or(lte(orders.heldAt, gamePages.lookedAt), eq(productChecks.status, 'stopped'));
    // 決まらない購入がたまっても、後ろの購入を待たせないように、番号の順に最後まで読む。
    let last: string | null = null;
    while (!signal?.aborted) {
      const where = and(waiting, seen, last === null ? undefined : gt(orders.id, last));
      const sales: Sale[] = await findSales(db, where, batch);
      for (const sale of sales) {
        if (signal?.aborted) break;
        try {
          const verdict = judgeSale(sale, sale);
          if (verdict && (await settle(sale.orderId, sale.holdId, verdict))) {
            const provider = providers.find(({ name }) => name === sale.provider);
            // 頼めなければ、見回りが続きから頼む。
            if (provider) await carryOut(context, provider, sale.holdId);
          }
        } catch (error) {
          failures.push(error);
        }
        onStep?.();
      }
      if (sales.length < batch) break;
      last = sales.at(-1)?.orderId ?? null;
    }
    if (failures.length > 0) throw new AggregateError(failures, 'some sales failed');
  }

  /** 決めたことを書く。「使えない」が届いていれば、そちらの答えを待つ。 */
  const settle = (orderId: string, holdId: string, verdict: 'works' | 'broken') =>
    db.transaction(async (tx) => {
      const [order] = await tx
        .select()
        .from(orders)
        .where(and(eq(orders.id, orderId), eq(orders.status, 'checking')))
        .for('update');
      if (!order) return false;
      if (verdict === 'broken') return dropHeld(tx, order, 'unusable');
      const asked = and(
        eq(itemReports.orderId, orderId),
        inArray(itemReports.status, ['checking', 'person']),
      );
      if ((await tx.$count(itemReports, asked)) > 0) return false;
      await closeHold(tx, holdId);
      return true;
    });

  return { gamesToSee, settleSales };
}

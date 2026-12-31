import { and, eq, gte, isNotNull, sql } from 'drizzle-orm';
import { schema, type CheckCause, type Database, type Transaction } from '@game-api/db';
import { dayStart } from './calendar.ts';
import type { CoreContext } from './context.ts';
import type { Order } from './fulfillment.ts';
import { askFor } from './errands.ts';

const { developers, gameChecks, gamePages, games, players, productChecks, productVersions } =
  schema;

/** 今日、このゲームを AI に見せた回数。 */
export async function reviewsToday(db: Database | Transaction, gameId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql`coalesce(sum(${gameChecks.reviews}), 0)`.mapWith(Number) })
    .from(gameChecks)
    .where(and(eq(gameChecks.gameId, gameId), gte(gameChecks.reviewedAt, dayStart())));
  return row?.count ?? 0;
}

/**
 * ゲームの品を確かめる仕事を頼む。もう待っていれば、1つにまとまる。
 * もとの処理と同じトランザクションで書くので、頼み忘れも、取り消した処理の分も残らない。
 * 売る前の確認(sale)は、続けて試した品をまとめられるように、少し待ってから始める。
 */
export async function requestCheck(
  tx: Database | Transaction,
  { checks }: Pick<CoreContext, 'checks'>,
  gameId: string,
  cause: CheckCause,
): Promise<void> {
  if (!checks) return;
  const { gatherMs = 60_000 } = checks;
  const wait = cause === 'sale' ? gatherMs * 2 ** (await reviewsToday(tx, gameId)) : 0;
  const now = new Date();
  const nextAttemptAt = new Date(now.getTime() + wait);
  const { cause: before, createdAt, nextAttemptAt: planned } = gameChecks;
  // 続けて頼まれるたびに延ばすが、ずっと始まらないことはないようにする。
  const gathered = sql`least(${nextAttemptAt.toISOString()}::timestamptz, ${createdAt} + interval '30 minutes')`;
  await tx
    .insert(gameChecks)
    .values({ gameId, cause, nextAttemptAt, createdAt: now })
    .onConflictDoUpdate({
      target: gameChecks.gameId,
      targetWhere: sql`status = 'waiting'`,
      set: {
        // 急ぐ用が重なったら、急ぐほうにする。
        cause: sql`case when excluded.cause = 'page'
          or (excluded.cause = 'files' and ${before} <> 'page')
          or (excluded.cause = 'sale' and ${before} not in ('page', 'files')) then ${before} else excluded.cause end`,
        nextAttemptAt:
          cause === 'sale'
            ? sql`case when ${before} in ('sale', 'page', 'files') then ${gathered} else ${planned} end`
            : cause === 'page'
              ? planned
              : nextAttemptAt,
      },
    });
  askFor('checks', nextAttemptAt);
}

/** 商品の支払いが済んだとき。開発者のテスト購入なら売る前の確認を始め、本物なら、変わったままのページを見直す。 */
export async function checkAfterPurchase(
  tx: Transaction,
  context: Pick<CoreContext, 'checks'>,
  order: Order,
): Promise<void> {
  if (!context.checks || !order.playerId || !order.productVersionId) return;
  const [row] = await tx
    .select({ gameId: games.id, owner: developers.userId, productId: productVersions.productId })
    .from(players)
    .innerJoin(games, eq(games.id, players.gameId))
    .innerJoin(developers, eq(developers.id, games.developerId))
    .innerJoin(productVersions, eq(productVersions.id, order.productVersionId))
    .where(eq(players.id, order.playerId));
  if (!row) return;
  const { gameId, owner, productId } = row;
  if (order.isTest) {
    if (owner === order.userId) await requestCheck(tx, context, gameId, 'sale');
    return;
  }
  const [changed] = await tx
    .select({ hash: gamePages.hash })
    .from(gamePages)
    .innerJoin(productChecks, eq(productChecks.productId, productId))
    .where(
      and(
        ...[eq(gamePages.gameId, gameId), isNotNull(productChecks.contentHash)],
        sql`${gamePages.hash} <> ${productChecks.contentHash}`,
      ),
    );
  if (changed) await requestCheck(tx, context, gameId, 'page');
}

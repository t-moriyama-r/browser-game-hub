import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { schema, type CheckCause, type Database, type Transaction } from '@game-api/db';
import type { CoreContext } from './context.ts';
import type { Order } from './fulfillment.ts';

const { developers, gameChecks, gamePages, games, players, productChecks, productVersions } =
  schema;

/**
 * ゲームの品を確かめる仕事を頼む。もう待っていれば、1つにまとまる。
 * もとの処理と同じトランザクションで書くので、頼み忘れも、取り消した処理の分も残らない。
 */
export async function requestCheck(
  tx: Database | Transaction,
  { checks }: Pick<CoreContext, 'checks'>,
  gameId: string,
  cause: CheckCause,
): Promise<void> {
  if (!checks) return;
  const nextAttemptAt = new Date();
  await tx
    .insert(gameChecks)
    .values({ gameId, cause, nextAttemptAt })
    .onConflictDoUpdate({
      target: gameChecks.gameId,
      targetWhere: sql`status = 'waiting'`,
      set: {
        // 急がない見直しに、急ぐ用が重なったら、急ぐほうにする。
        cause: sql`case when excluded.cause = 'page' then ${gameChecks.cause} else excluded.cause end`,
        nextAttemptAt,
      },
    });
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

import { and, asc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { OwnedItem } from '@game-api/contracts';
import { schema, type Database, type Transaction } from '@game-api/db';
import { askFor } from './errands.ts';
import type { CoreContext } from './context.ts';
import { ServiceError, notFound, one } from './errors.ts';
import { requireVisit } from './origins.ts';

const { itemConsumptions, itemGrants, items, orders, players } = schema;

/** 取り消しも、止められもせず、残っている付与。 */
export const usableGrant = and(
  isNull(itemGrants.revokedAt),
  isNull(itemGrants.suspendedAt),
  gt(itemGrants.remaining, 0),
);

const usable = (playerId: string) => and(eq(itemGrants.playerId, playerId), usableGrant);

/** 同じプレイヤーへの操作を順番に行う。付与の外部キーとは競合しない強さのロックを使う。 */
export async function lockPlayer(tx: Transaction, playerId: string) {
  const [player] = await tx
    .select()
    .from(players)
    .where(eq(players.id, playerId))
    .for('no key update');
  if (!player) throw notFound('プレイヤー');
  return player;
}

export async function ownedItemIds(
  db: Database | Transaction,
  playerId: string,
): Promise<Set<string>> {
  const rows = await db
    .selectDistinct({ itemId: itemGrants.itemId })
    .from(itemGrants)
    .where(usable(playerId));
  return new Set(rows.map((r) => r.itemId));
}

export function itemService(context: CoreContext) {
  const { db } = context;
  async function listItems(playerId: string): Promise<OwnedItem[]> {
    return db
      .select({
        id: items.key,
        name: items.name,
        consumable: items.consumable,
        count: sql`sum(${itemGrants.remaining})`.mapWith(Number),
      })
      .from(itemGrants)
      .innerJoin(items, eq(items.id, itemGrants.itemId))
      .where(usable(playerId))
      .groupBy(items.id)
      .orderBy(asc(items.key));
  }

  return {
    listItems,

    /** ゲームが、遊ぶ人の持ち物を受け取る。それまでに買った分は、届いたことにする。 */
    async receiveItems(playerId: string): Promise<OwnedItem[]> {
      // 先に印を付ける。読んだあとで支払いが済んだ分まで、届いたことにしない。
      await db
        .update(orders)
        .set({ deliveredAt: new Date() })
        .where(
          and(
            ...[eq(orders.playerId, playerId), inArray(orders.status, ['checking', 'paid'])],
            isNull(orders.deliveredAt),
          ),
        );
      return listItems(playerId);
    },

    /** 本人が、そのゲームで持っているもの。ゲームとつなぐ前に、何が戻るかを見せるために使う。 */
    async listOwnItems(userId: string, gameId: string, origin: string): Promise<OwnedItem[]> {
      const { isTest } = await requireVisit(context, { gameId, origin, userId });
      const [player] = await db
        .select({ id: players.id })
        .from(players)
        .where(
          and(
            ...[eq(players.userId, userId), eq(players.gameId, gameId)],
            eq(players.isTest, isTest),
          ),
        );
      return player ? listItems(player.id) : [];
    },

    /** 開発者のサーバーから、鍵のゲームのプレイヤーの持ち物を確かめる。 */
    async listItemsForGame(gameId: string, playerId: string): Promise<OwnedItem[]> {
      const [player] = await db
        .select({ id: players.id })
        .from(players)
        .where(and(eq(players.id, playerId), eq(players.gameId, gameId)));
      if (!player) throw notFound('プレイヤー');
      return listItems(playerId);
    },

    /** 使うと減る品を使う。古く手に入れた分から減らし、使った後の持ち数を返す。 */
    consumeItem(
      playerId: string,
      itemKey: string,
      input: { count: number },
      idempotencyKey: string,
    ): Promise<{ id: string; count: number }> {
      return db.transaction(async (tx) => {
        const player = await lockPlayer(tx, playerId);
        const item = await tx.query.items.findFirst({
          where: and(eq(items.gameId, player.gameId), eq(items.key, itemKey)),
        });
        if (!item) throw notFound('アイテム');
        if (!item.consumable) {
          throw new ServiceError('not_consumable', {
            ja: `${itemKey} は使っても減らないアイテムです`,
            en: `${itemKey} is not an item that gets used up`,
          });
        }

        const previous = await tx.query.itemConsumptions.findFirst({
          where: and(
            eq(itemConsumptions.playerId, playerId),
            eq(itemConsumptions.idempotencyKey, idempotencyKey),
          ),
        });
        if (previous) {
          if (previous.itemId !== item.id || previous.quantity !== input.count) {
            throw new ServiceError('conflict', {
              ja: '同じ冪等キーが、別の内容に使われています',
              en: 'The same idempotency key was used for a different request',
            });
          }
          return { id: itemKey, count: previous.quantityAfter };
        }

        const grants = await tx
          .select()
          .from(itemGrants)
          .where(and(usable(playerId), eq(itemGrants.itemId, item.id)))
          .orderBy(asc(itemGrants.createdAt), asc(itemGrants.id))
          .for('update');
        const owned = grants.reduce((total, grant) => total + grant.remaining, 0);
        if (owned < input.count) {
          throw new ServiceError(
            'insufficient_items',
            { ja: `${itemKey} が足りません`, en: `Not enough ${itemKey}` },
            { owned },
          );
        }

        let left = input.count;
        for (const grant of grants) {
          if (left === 0) break;
          const used = Math.min(left, grant.remaining);
          await tx
            .update(itemGrants)
            .set({ remaining: grant.remaining - used })
            .where(eq(itemGrants.id, grant.id));
          left -= used;
        }
        const record = one(
          await tx
            .insert(itemConsumptions)
            .values({
              playerId,
              itemId: item.id,
              quantity: input.count,
              quantityAfter: owned - input.count,
              idempotencyKey,
            })
            .returning(),
        );
        askFor('marks');
        return { id: itemKey, count: record.quantityAfter };
      });
    },
  };
}

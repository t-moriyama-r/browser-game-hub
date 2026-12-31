/** ITEM_SECRET を控えごと失くしたあとの、立て直し。運営の人が、サーバーの中でコマンドとして動かす。 */
import { createHmac, randomBytes } from 'node:crypto';
import { asc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { schema, type Database, type Transaction } from '@game-api/db';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import { latestVersion } from './catalog.ts';
import { describe, lockProduct, logCheck } from './check-records.ts';
import { KEYS_LOST } from './checks.ts';
import type { CoreContext } from './context.ts';
import { ServiceError } from './errors.ts';
import { formerGamesLine, isGameId } from './ids.ts';
import type { ItemKeyStore } from './item-keys.ts';
import { postToDeveloper } from './mails.ts';

const { apiKeys, games, items, orders, productChecks, products, stoppedCards } = schema;

/** 立て直しで変わるものの数。 */
export interface LostSecret {
  /** 番号の印を確かめられないゲーム。 */
  games: number;
  /** 読めなくなった、品の鍵。 */
  itemKeys: number;
  /** 販売を止める商品。守ったファイルが、作り直した鍵では開かない。 */
  products: number;
  /** どのカードだったかを、決済会社に聞き直す、止めてあるカード。 */
  cards: number;
}

export function lostSecretService(
  context: CoreContext,
  { canRead, seal }: Pick<ItemKeyStore, 'canRead' | 'seal'>,
) {
  const { db } = context;

  async function read(from: Database | Transaction) {
    const made = await from.select({ id: games.id }).from(games).orderBy(asc(games.createdAt));
    const sealed = await from
      .select({
        ...{ id: items.id, gameId: items.gameId, name: items.name },
        ...{ sealed: items.sealedKey, lockedAt: items.lockedAt },
        hasData: sql<boolean>`${items.data} is not null`,
      })
      .from(items)
      .where(isNotNull(items.sealedKey))
      .orderBy(asc(items.createdAt), asc(items.key));
    const gameIds = made.map(({ id }) => id);
    return {
      gameIds,
      strangers: gameIds.filter((id) => !isGameId(context, id)),
      lost: sealed.filter((item) => item.sealed !== null && !canRead(item.id, item.sealed)),
    };
  }

  /** いま売っている商品のうち、守ったファイルを新しい鍵では開けないもの。 */
  async function closedProducts(from: Database | Transaction, lost: { id: string }[]) {
    const ids = new Set(lost.map(({ id }) => id));
    if (ids.size === 0) return [];
    const rows = await from
      .select({ id: products.id, gameId: products.gameId })
      .from(products)
      .innerJoin(productChecks, eq(productChecks.productId, products.id))
      .where(eq(productChecks.status, 'passed'));
    const found: { id: string; gameId: string }[] = [];
    for (const row of rows) {
      const definition = (await latestVersion(from, row.id))?.definition;
      if (!definition) continue;
      const parts = definition.kind === 'grant' ? definition.grants : definition.odds;
      if (parts.some(({ itemId }) => ids.has(itemId))) found.push(row);
    }
    return found;
  }

  const lockedOf = <T extends { lockedAt: Date | null }>(lost: T[]) =>
    lost.filter(({ lockedAt }) => lockedAt !== null);

  return {
    /** 失くしたもの。何も変えない。すべて読めるなら null。 */
    async findLostSecret(): Promise<LostSecret | null> {
      const { strangers, lost } = await read(db);
      if (strangers.length + lost.length === 0) return null;
      return {
        ...{ games: strangers.length, itemKeys: lost.length },
        products: (await closedProducts(db, lockedOf(lost))).length,
        cards: await db.$count(stoppedCards),
      };
    },

    /**
     * 読めなくなった鍵を捨てて作り直し、FORMER_GAMES に入れる1行を返す。捨てた鍵は、二度と戻らない。
     * expected は、先に findLostSecret で見た鍵の数。違っていれば、見ていないものを捨てることになるので、何もしない。
     */
    async replaceLostSecret(
      by: OperatorAction,
      expected: number,
    ): Promise<LostSecret & { formerGames: string }> {
      return db.transaction(async (tx) => {
        // 同時に2回動かしても、1つずつ順に見る。鍵を作る人も、終わるまで待つ。
        await tx.execute(sql`lock table ${items} in share row exclusive mode`);
        const { gameIds, strangers, lost } = await read(tx);
        if (strangers.length + lost.length === 0) {
          throw new ServiceError('conflict', {
            ja: '鍵もゲームの番号も確かめられます。立て直しは要りません',
            en: 'Every key and game can be read. There is nothing to recover',
          });
        }
        if (lost.length !== expected) {
          throw new ServiceError('conflict', {
            ja: `読めない鍵は、いま${lost.length}個です。もう一度、何が変わるかを見てください`,
            en: `There are ${lost.length} unreadable keys now. Please review what will change again`,
          });
        }
        for (const { id } of lost) {
          await tx
            .update(items)
            .set({ sealedKey: seal(id, randomBytes(32)) })
            .where(eq(items.id, id));
        }
        // 性能のファイルは、こちらで新しい鍵で作り直せる。番号を増やすと、買った人の端末が受け取り直す。
        const withData = [...new Set(lost.filter((one) => one.hasData).map((one) => one.gameId))];
        for (const gameId of withData) {
          await tx
            .update(games)
            .set({ itemDataVersion: sql`${games.itemDataVersion} + 1` })
            .where(eq(games.id, gameId));
        }
        const locked = lockedOf(lost);
        const closed = await closedProducts(tx, locked);
        for (const { id, gameId } of closed) await stopSelling(tx, id, gameId);
        // カードの印も、失くした値で作ってある。消しておくと、tidyCards がどのカードかを決済会社に聞き直す。
        const cards = await tx.update(stoppedCards).set({ mark: null }).returning();
        await tx.update(orders).set({ cardMark: null }).where(isNotNull(orders.cardMark));
        const formerGames = formerGamesLine(context, gameIds);
        await tellDevelopers(tx, locked);
        const count = {
          ...{ games: strangers.length, itemKeys: lost.length },
          ...{ products: closed.length, cards: cards.length },
        };
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'service.keys_replaced' },
          detail: { ...count, reason: by.reason },
        });
        return { ...count, formerGames };
      });
    },
  };

  async function stopSelling(tx: Transaction, productId: string, gameId: string): Promise<void> {
    const row = await lockProduct(tx, productId);
    const found = await describe(tx, gameId, productId, row?.hint ?? null);
    if (row?.status !== 'passed' || !found) return;
    await tx
      .update(productChecks)
      .set({
        ...{ status: 'stopped', reason: KEYS_LOST, item: null, advice: null, byPerson: false },
        // 前に頼まれていた確認で、作り直す前のファイルを見に行かない。
        ...{ askedAt: null, note: null },
      })
      .where(eq(productChecks.productId, productId));
    const { name } = found.product;
    await logCheck(tx, 'system', false, { gameId, productId, name, reason: KEYS_LOST });
  }

  /**
   * やることのある開発者にだけ、ゲームごとに1通送る。もう一度動かしても、合言葉が同じうちは重ねて送らない。
   * 秘密鍵は元の形で残していないので、使えなくなったかどうかが分からない。持っているゲームのすべてに知らせる。
   */
  async function tellDevelopers(
    tx: Transaction,
    locked: { gameId: string; name: string }[],
  ): Promise<void> {
    const active = await tx
      .selectDistinct({ gameId: apiKeys.gameId })
      .from(apiKeys)
      .where(isNull(apiKeys.revokedAt));
    const withKeys = new Set(active.map(({ gameId }) => gameId));
    const round = createHmac('sha256', context.itemSecret).update('keys_lost').digest('hex');
    for (const gameId of new Set([...locked.map((item) => item.gameId), ...withKeys])) {
      const names = locked.filter((item) => item.gameId === gameId).map(({ name }) => name);
      await postToDeveloper(
        tx,
        gameId,
        (gameName) => ({
          kind: 'keys_lost',
          ...{ gameName, items: names, hasKey: withKeys.has(gameId) },
        }),
        `keys_lost:${gameId}:${round.slice(0, 16)}`,
      );
    }
  }
}

/** ITEM_SECRET を控えごと失くしたあとの、立て直し。運営の人が、サーバーの中でコマンドとして動かす。 */
import { createHmac, randomBytes } from 'node:crypto';
import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { schema, type Database, type Transaction } from '@game-api/db';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import { cardMark } from './cards.ts';
import { latestVersion } from './catalog.ts';
import { requestCheck } from './check-queue.ts';
import { describe, lockProduct, logCheck, type CheckRow } from './check-records.ts';
import { isBanned, KEYS_LOST } from './checks.ts';
import type { CoreContext } from './context.ts';
import { ServiceError } from './errors.ts';
import { formerGamesLine, isGameId, isNewGame } from './ids.ts';
import type { ItemKeyStore } from './item-keys.ts';
import { postToDeveloper } from './mails.ts';
import { markGame } from './marks.ts';

const { apiKeys, auditLogs, games, items, orders, players, productChecks, products, stoppedCards } =
  schema;
/** 一度に入れられる値の数には限りがある。 */
const AT_ONCE = 1_000;

/** 立て直しで変わるものの数。 */
export interface LostSecret {
  /** 番号の印を確かめられないゲーム。 */
  games: number;
  /** 読めなくなった、品の鍵。 */
  itemKeys: number;
  /** itemKeys のうち、前に間違えて作り直したもので、いまの合言葉なら元の鍵に戻せるもの。 */
  restorable: number;
  /** 販売を止める商品。守ったファイルが、作り直した鍵では開かない。 */
  products: number;
  /** どのカードだったかを、決済会社に聞き直す、止めてあるカード。 */
  cards: number;
}

export interface Recovered extends LostSecret {
  /** 決済会社に聞いても、どのカードかがまだ分からないもの。見回りが、あとで聞き直す。 */
  unknownCards: number;
  /** FORMER_GAMES に入れる1行。印だけで見分けられるなら空。 */
  formerGames: string;
}

export function lostSecretService(
  context: CoreContext,
  { canRead, seal }: Pick<ItemKeyStore, 'canRead' | 'seal'>,
) {
  const { db, providers } = context;
  /** どの合言葉で立て直したか。合言葉そのものは分からない。 */
  const round = createHmac('sha256', context.itemSecret)
    .update('keys_lost')
    .digest('hex')
    .slice(0, 16);

  async function read(from: Database | Transaction) {
    const made = await from.select({ id: games.id }).from(games).orderBy(asc(games.createdAt));
    const rows = await from
      .select({
        ...{ id: items.id, gameId: items.gameId, name: items.name, lockedAt: items.lockedAt },
        ...{ sealed: items.sealedKey, former: items.formerSealedKey },
        hasData: sql<boolean>`${items.data} is not null`,
      })
      .from(items)
      .where(isNotNull(items.sealedKey))
      .orderBy(asc(items.createdAt), asc(items.key));
    const gameIds = made.map(({ id }) => id);
    const lost = rows
      .filter(({ id, sealed }) => sealed !== null && !canRead(id, sealed))
      .map((item) => ({
        ...item,
        kept: item.former !== null && canRead(item.id, item.former) ? item.former : null,
      }));
    const remade = lost.filter(({ kept }) => kept === null);
    return {
      ...{ gameIds, lost },
      strangers: gameIds.filter((id) => !isGameId(context, id)),
      /** 新しい鍵にするので、開発者にファイルを作り直してもらう品。 */
      locked: remade.filter(({ lockedAt }) => lockedAt !== null),
    };
  }

  /**
   * 守ったファイルを新しい鍵では開けない商品。いま売っているもののほか、
   * ページが開けるようになったときや、運営が決めたときに、確かめずに売り始めるものも含む。
   */
  async function closedProducts(from: Database | Transaction, locked: { id: string }[]) {
    const ids = new Set(locked.map(({ id }) => id));
    if (ids.size === 0) return [];
    const rows = await from
      .select({ id: products.id, gameId: products.gameId, check: productChecks })
      .from(products)
      .innerJoin(productChecks, eq(productChecks.productId, products.id));
    const found: { id: string; gameId: string; check: CheckRow }[] = [];
    for (const row of rows) {
      // 決まりで売れないと人が決めた商品は、直しても、もう一度人が見るまで売らない。
      if (isBanned(row.check)) continue;
      const definition = (await latestVersion(from, row.id))?.definition;
      if (!definition) continue;
      const parts = definition.kind === 'grant' ? definition.grants : definition.odds;
      if (parts.some(({ itemId }) => ids.has(itemId))) found.push(row);
    }
    return found;
  }
  const selling = (closed: { check: CheckRow }[]) =>
    closed.filter(({ check }) => check.status === 'passed').length;

  /** 止めてあるカードが、どのカードだったか。長くかかるので、行を押さえる前に聞く。 */
  async function askCards(): Promise<Map<string, string>> {
    const rows = await db
      .select({ id: orders.id, name: orders.provider, paymentId: orders.paymentId })
      .from(stoppedCards)
      .innerJoin(orders, eq(orders.id, stoppedCards.orderId));
    const marks = new Map<string, string>();
    for (const { id, name, paymentId } of rows) {
      const provider = providers.find((one) => one.name === name);
      if (!provider || !paymentId) continue;
      const card = await provider.cardOf(paymentId).catch(() => null);
      const mark = cardMark(context, provider.name, card);
      if (mark) marks.set(id, mark);
    }
    return marks;
  }

  const hasRecovered = async (from: Database | Transaction) =>
    (await from.$count(
      auditLogs,
      and(
        eq(auditLogs.action, 'service.keys_replaced'),
        sql`${auditLogs.detail} ->> 'round' = ${round}`,
      ),
    )) > 0;

  return {
    /** 失くしたもの。何も変えない。すべて確かめられるなら null。 */
    async findLostSecret(): Promise<LostSecret | null> {
      const { strangers, lost, locked } = await read(db);
      if (strangers.length + lost.length === 0) return null;
      return {
        ...{ games: strangers.length, itemKeys: lost.length },
        restorable: lost.filter(({ kept }) => kept !== null).length,
        products: selling(await closedProducts(db, locked)),
        cards: await db.$count(stoppedCards),
      };
    },

    /**
     * 読めなくなった鍵を作り直し、FORMER_GAMES に入れる1行を返す。
     * expected は、先に findLostSecret で見た鍵の数。違っていれば、見ていないものを変えることになるので、何もしない。
     * 同じ合言葉で済んでいれば、同じ1行をもう一度返すだけにする。
     */
    async replaceLostSecret(by: OperatorAction, expected: number): Promise<Recovered> {
      const cards = await askCards();
      return db.transaction(async (tx) => {
        // 同時に2回動かしても、1つずつ順に見る。鍵を作る人も、終わるまで待つ。
        await tx.execute(sql`lock table ${items} in share row exclusive mode`);
        const { gameIds, strangers, lost, locked } = await read(tx);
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
        const formerGames = formerGamesLine(context, gameIds);
        if (lost.length === 0 && (await hasRecovered(tx))) {
          const none = { itemKeys: 0, restorable: 0, products: 0, cards: 0, unknownCards: 0 };
          return { ...none, games: strangers.length, formerGames };
        }

        const restored = lost.filter(({ kept }) => kept !== null);
        for (const { id, sealed, kept } of lost) {
          const next = kept
            ? { sealedKey: kept, formerSealedKey: null }
            : { sealedKey: seal(id, randomBytes(32)), formerSealedKey: sealed };
          await tx.update(items).set(next).where(eq(items.id, id));
        }
        // 性能のファイルは、こちらで作り直せる。番号を増やすと、買った人の端末が受け取り直す。
        const withData = new Set(lost.filter((one) => one.hasData).map((one) => one.gameId));
        for (const gameId of withData) {
          await tx
            .update(games)
            .set({ itemDataVersion: sql`${games.itemDataVersion} + 1` })
            .where(eq(games.id, gameId));
        }
        const closed = await closedProducts(tx, locked);
        for (const row of closed) await stopSelling(tx, row);
        for (const gameId of new Set(restored.map((one) => one.gameId))) await reopen(tx, gameId);
        const unknownCards = await remark(tx, gameIds, cards);
        if (strangers.length + locked.length > 0) await tellDevelopers(tx, locked);
        const count = {
          ...{ games: strangers.length, itemKeys: lost.length, restorable: restored.length },
          ...{ products: selling(closed), cards: cards.size + unknownCards },
        };
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'service.keys_replaced' },
          detail: { ...count, round, reason: by.reason },
        });
        return { ...count, unknownCards, formerGames };
      });
    },
  };

  async function stopSelling(
    tx: Transaction,
    { id: productId, gameId }: { id: string; gameId: string },
  ): Promise<void> {
    const row = await lockProduct(tx, productId);
    const found = await describe(tx, gameId, productId, row?.hint ?? null);
    if (!row || !found) return;
    await tx
      .update(productChecks)
      .set({
        ...{ status: 'stopped', reason: KEYS_LOST, item: null, advice: null, byPerson: false },
        ...{ promise: found.promise, checkedAt: new Date() },
        // 前に頼まれていた確認で、作り直す前のファイルを見に行かない。運営の確認待ちからも外す。
        ...{ askedAt: null, note: null, reviewSince: null, reviewCause: null, reviewBy: null },
      })
      .where(eq(productChecks.productId, productId));
    if (row.status !== 'passed') return;
    const { name } = found.product;
    await logCheck(tx, 'system', false, { gameId, productId, name, reason: KEYS_LOST });
  }

  /** 元の鍵に戻したゲーム。止めた商品は、前のファイルのまま確かめ直せば売れる。買った人にも、鍵を受け取り直してもらう。 */
  async function reopen(tx: Transaction, gameId: string): Promise<void> {
    await markGame(tx, gameId);
    const ids = tx.select({ id: products.id }).from(products).where(eq(products.gameId, gameId));
    await tx
      .update(productChecks)
      .set({ askedAt: new Date() })
      .where(and(eq(productChecks.reason, KEYS_LOST), inArray(productChecks.productId, ids)));
    await requestCheck(tx, context, gameId, 'developer');
  }

  /**
   * カードの印も、失くした値で作ってある。止めてあるカードには、新しい値で付け直す。
   * 前からあるゲームの注文の印は消す。あとで申し立てが届いたら、どのカードかを決済会社に聞く。
   */
  async function remark(
    tx: Transaction,
    gameIds: string[],
    cards: Map<string, string>,
  ): Promise<number> {
    const stopped = await tx.select({ orderId: stoppedCards.orderId }).from(stoppedCards);
    for (const { orderId } of stopped) {
      const mark = cards.get(orderId) ?? null;
      await tx.update(stoppedCards).set({ mark }).where(eq(stoppedCards.orderId, orderId));
    }
    const old = gameIds.filter((id) => !isNewGame(context, id));
    for (let i = 0; i < old.length; i += AT_ONCE) {
      const own = tx
        .select({ id: players.id })
        .from(players)
        .where(inArray(players.gameId, old.slice(i, i + AT_ONCE)));
      await tx
        .update(orders)
        .set({ cardMark: null })
        .where(and(isNotNull(orders.cardMark), inArray(orders.playerId, own)));
    }
    return stopped.filter(({ orderId }) => !cards.has(orderId)).length;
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
    for (const gameId of new Set([...locked.map((item) => item.gameId), ...withKeys])) {
      const names = locked.filter((item) => item.gameId === gameId).map(({ name }) => name);
      await postToDeveloper(
        tx,
        gameId,
        (gameName) => ({
          kind: 'keys_lost',
          ...{ gameName, items: names, hasKey: withKeys.has(gameId) },
        }),
        `keys_lost:${gameId}:${round}`,
      );
    }
  }
}

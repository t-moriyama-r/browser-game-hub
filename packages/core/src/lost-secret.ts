/** ITEM_SECRET を控えごと失くしたあとの、立て直し。運営の人が、サーバーの中でコマンドとして動かす。 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import { schema, type Database, type OperatorAlert, type Transaction } from '@game-api/db';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import { findUnread } from './cards.ts';
import { latestVersion } from './catalog.ts';
import type { CoreContext } from './context.ts';
import { ServiceError } from './errors.ts';
import { formerGamesLine, isGameId } from './ids.ts';
import type { ItemKeyStore } from './item-keys.ts';
import { postToDeveloper } from './mails.ts';
import { markGame } from './marks.ts';
import { clock } from './old-files.ts';

const { apiKeys, auditLogs, games, items, productChecks, products } = schema;

/** 立て直しで変わるものの数。 */
export interface LostSecret {
  /** 番号の印を確かめられないゲーム。 */
  games: number;
  /** 取り替える、品の鍵。 */
  itemKeys: number;
  /** itemKeys のうち、前に間違えて作り直したもので、元の鍵に戻すもの。 */
  restorable: number;
  /** 販売を止める商品。守ったファイルが、取り替えた鍵では開かない。 */
  products: number;
  /** 止めてあるのに、いまの合言葉では見分けられないカード。ここでは変えず、見回りが決済会社に聞き直す。 */
  cards: number;
}

export interface Recovered extends LostSecret {
  /** FORMER_GAMES に入れる1行。印だけで見分けられるなら空。 */
  formerGames: string;
}

type Item = Pick<
  typeof items.$inferSelect,
  'id' | 'gameId' | 'name' | 'lockedAt' | 'remadeAt' | 'sealedKey' | 'formerSealedKey'
> & { hasData: boolean };

/** いまの鍵を開発者に渡したあとか。渡していなければ、公開中のファイルは前の鍵のまま。 */
const isTaken = ({ lockedAt, remadeAt }: Item) =>
  lockedAt !== null && (remadeAt === null || lockedAt > remadeAt);

export function lostSecretService(
  context: CoreContext,
  {
    canRead,
    seal,
    postAlert,
  }: Pick<ItemKeyStore, 'canRead' | 'seal'> & {
    postAlert: (alert: OperatorAlert, tx: Transaction) => Promise<void>;
  },
) {
  const { db } = context;
  /** どの合言葉で立て直したか。合言葉そのものは分からない。 */
  const round = createHmac('sha256', context.itemSecret)
    .update('keys_lost')
    .digest('hex')
    .slice(0, 16);

  /** 鍵を取り替えたあとの、品の行。取り替えなくてよければ null。 */
  function change(item: Item) {
    const { id, sealedKey: sealed, formerSealedKey: former } = item;
    const readable = (text: string | null) => text !== null && canRead(id, text);
    const isLost = !readable(sealed);
    // まだ新しい鍵を渡していなければ、公開中のファイルは元の鍵で開く。いまの鍵が読めても、元に戻す。
    if (readable(former) && (isLost || !isTaken(item))) {
      const needsFiles = isTaken(item);
      // 差し替えたファイルを開ける鍵も、あとで読めるようになるかもしれないので残す。
      const next = { sealedKey: former, formerSealedKey: needsFiles ? sealed : null };
      return { ...{ item, needsFiles, isRestored: true }, next };
    }
    if (!isLost) return null;
    // 続けて間違えたときも、公開中のファイルを開ける鍵のほうを残す。
    const kept = former !== null && !isTaken(item) ? former : sealed;
    const next = { sealedKey: seal(id, randomBytes(32)), formerSealedKey: kept };
    return { ...{ item, needsFiles: item.lockedAt !== null, isRestored: false }, next };
  }

  async function read(from: Database | Transaction) {
    const made = await from.select({ id: games.id }).from(games).orderBy(asc(games.createdAt));
    const rows = await from
      .select({
        ...{ id: items.id, gameId: items.gameId, name: items.name },
        ...{ lockedAt: items.lockedAt, remadeAt: items.remadeAt },
        ...{ sealedKey: items.sealedKey, formerSealedKey: items.formerSealedKey },
        hasData: sql<boolean>`${items.data} is not null`,
      })
      .from(items)
      .where(isNotNull(items.sealedKey))
      .orderBy(asc(items.createdAt), asc(items.key));
    const changes = rows.map(change).filter((one) => one !== null);
    return {
      changes,
      gameIds: made.map(({ id }) => id),
      strangers: made.filter(({ id }) => !isGameId(context, id)).length,
      restorable: changes.filter(({ isRestored }) => isRestored).length,
    };
  }

  /** これから販売を止める商品の数。もう止まっているものは数えない。 */
  async function countClosed(from: Database | Transaction, changes: Change[]): Promise<number> {
    const ids = new Set(
      changes.flatMap(({ item, needsFiles }) =>
        needsFiles && item.remadeAt === null ? [item.id] : [],
      ),
    );
    if (ids.size === 0) return 0;
    const rows = await from
      .select({ id: products.id })
      .from(products)
      .innerJoin(productChecks, eq(productChecks.productId, products.id))
      .where(and(eq(products.active, true), eq(productChecks.status, 'passed')));
    let count = 0;
    for (const { id } of rows) {
      const definition = (await latestVersion(from, id))?.definition;
      if (!definition) continue;
      const parts = definition.kind === 'grant' ? definition.grants : definition.odds;
      if (parts.some(({ itemId }) => ids.has(itemId))) count += 1;
    }
    return count;
  }

  /** 最後に立て直したときの記録。 */
  const lastRecovery = (from: Database | Transaction) =>
    from.query.auditLogs.findFirst({
      where: eq(auditLogs.action, 'service.keys_replaced'),
      orderBy: desc(auditLogs.createdAt),
    });

  return {
    /** 失くしたもの。何も変えない。すべて確かめられるなら null。 */
    async findLostSecret(): Promise<LostSecret | null> {
      const { strangers, changes, restorable } = await read(db);
      if (strangers + changes.length === 0) return null;
      return {
        ...{ games: strangers, itemKeys: changes.length, restorable },
        cards: (await findUnread(db, context)).count,
        products: await countClosed(db, changes),
      };
    },

    /**
     * 読めなくなった鍵を取り替え、FORMER_GAMES に入れる1行を返す。
     * expected は、先に findLostSecret で見た鍵の数。違っていれば、見ていないものを変えることになるので、何もしない。
     * 同じ合言葉で済んでいれば、同じ1行をもう一度返すだけにする。
     */
    async replaceLostSecret(by: OperatorAction, expected: number): Promise<Recovered> {
      return db.transaction(async (tx) => {
        // 同時に2回動かしても、1つずつ順に見る。鍵を作る人も、終わるまで待つ。
        await tx.execute(sql`lock table ${items} in share row exclusive mode`);
        const { gameIds, strangers, changes, restorable } = await read(tx);
        if (strangers + changes.length === 0) {
          throw new ServiceError('conflict', {
            ja: '鍵もゲームの番号も確かめられます。立て直しは要りません',
            en: 'Every key and game can be read. There is nothing to recover',
          });
        }
        if (changes.length !== expected) {
          throw new ServiceError('conflict', {
            ja: `取り替える鍵は、いま${changes.length}個です。もう一度、何が変わるかを見てください`,
            en: `There are ${changes.length} keys to replace now. Please review what will change again`,
          });
        }
        const formerGames = formerGamesLine(context, gameIds);
        const last = await lastRecovery(tx);
        const isNew = last?.detail.round !== round;
        const count = {
          ...{ games: strangers, itemKeys: changes.length, restorable },
          cards: (await findUnread(tx, context)).count,
          products: await countClosed(tx, changes),
        };
        if (!isNew && changes.length === 0) return { ...count, formerGames };

        await replaceKeys(tx, changes);
        // 元に戻したときは、前からの秘密鍵もまた使える。間違えてから作った分だけ、作り直してもらう。
        const madeAfter = restorable > 0 ? last?.createdAt : undefined;
        await tellDevelopers(tx, changes, isNew ? await gamesWithKeys(tx, madeAfter) : new Set());
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'service.keys_replaced' },
          detail: { ...count, round, reason: by.reason },
        });
        const { cards, ...replaced } = count;
        await postAlert({ kind: 'keys_replaced', operatorId: by.operatorId, ...replaced }, tx);
        return { ...replaced, cards, formerGames };
      });
    },
  };

  type Change = NonNullable<ReturnType<typeof change>>;

  async function replaceKeys(tx: Transaction, changes: Change[]): Promise<void> {
    for (const { item, needsFiles, next } of changes) {
      await tx
        .update(items)
        .set({ ...next, remadeAt: needsFiles ? clock : null })
        .where(eq(items.id, item.id));
    }
    const gamesOf = (some: Change[]) => new Set(some.map(({ item }) => item.gameId));
    // 性能のファイルは、こちらで作り直せる。番号を増やすと、買った人の端末が受け取り直す。
    for (const gameId of gamesOf(changes.filter(({ item }) => item.hasData))) {
      await tx
        .update(games)
        .set({ itemDataVersion: sql`${games.itemDataVersion} + 1` })
        .where(eq(games.id, gameId));
    }
    // 間違えていた間の鍵を持つ人に、元の鍵を取りに来てもらう。
    for (const gameId of gamesOf(changes.filter(({ isRestored }) => isRestored)))
      await markGame(tx, gameId);
  }

  /**
   * 秘密鍵を持つゲーム。元の形で残していないので、使えなくなったかどうかは分からない。
   * since があれば、そのあとに作った秘密鍵だけを見る。
   */
  async function gamesWithKeys(tx: Transaction, since: Date | undefined): Promise<Set<string>> {
    const rows = await tx
      .selectDistinct({ gameId: apiKeys.gameId })
      .from(apiKeys)
      .where(and(isNull(apiKeys.revokedAt), since && gt(apiKeys.createdAt, since)));
    return new Set(rows.map(({ gameId }) => gameId));
  }

  /** やることのある開発者にだけ、ゲームごとに1通送る。 */
  async function tellDevelopers(
    tx: Transaction,
    changes: Change[],
    withKeys: Set<string>,
  ): Promise<void> {
    const locked = changes.flatMap(({ item, needsFiles }) => (needsFiles ? [item] : []));
    const id = randomUUID();
    for (const gameId of new Set([...locked.map((item) => item.gameId), ...withKeys])) {
      const names = locked.filter((item) => item.gameId === gameId).map(({ name }) => name);
      await postToDeveloper(
        tx,
        gameId,
        (gameName) => ({
          kind: 'keys_lost',
          ...{ gameName, items: names, hasKey: withKeys.has(gameId) },
        }),
        `keys_lost:${gameId}:${id}`,
      );
    }
  }
}

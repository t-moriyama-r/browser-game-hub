import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { CompactEncrypt, importJWK } from 'jose';
import type { DeviceKey, ItemKeys, ItemKeysView } from '@game-api/contracts';
import { schema, type Database, type FormerItemKey, type Transaction } from '@game-api/db';
import { actorOf, record, type DeveloperActor } from './audit.ts';
import type { CoreContext } from './context.ts';
import { requireOwnGame } from './developers.ts';
import { notFound, ServiceError } from './errors.ts';
import { isGameId } from './ids.ts';
import { markGame } from './marks.ts';
import { clock } from './old-files.ts';

const { games, items } = schema;
const CIPHER = 'aes-256-gcm';
const NONCE = 12;
const TAG = 16;

type Secrets = Pick<CoreContext, 'itemSecret' | 'formerItemSecrets'>;

const lockWith = (secret: string) => createHash('sha256').update(`item-keys:${secret}`).digest();

/** 残してある鍵を、いまの設定の合言葉で開く。どれでも開かなければ null。 */
function openSealed(
  { itemSecret, formerItemSecrets }: Secrets,
  itemId: string,
  text: string,
): string | null {
  const bytes = Buffer.from(text, 'base64url');
  const [nonce, tag] = [bytes.subarray(0, NONCE), bytes.subarray(NONCE, NONCE + TAG)];
  for (const secret of [itemSecret, ...formerItemSecrets]) {
    try {
      const cipher = createDecipheriv(CIPHER, lockWith(secret), nonce, { authTagLength: TAG })
        .setAAD(Buffer.from(itemId))
        .setAuthTag(tag);
      const key = Buffer.concat([cipher.update(bytes.subarray(NONCE + TAG)), cipher.final()]);
      return key.toString('base64url');
    } catch {
      // 前の合言葉で残した分かもしれない。
    }
  }
  return null;
}

/** 鍵を読むのに見る列。 */
const kept = {
  ...{ id: items.id, sealed: items.sealedKey, former: items.formerKeys },
  ...{ lockedAt: items.lockedAt, remadeAt: items.remadeAt },
};

/** 品の鍵と、その状態を決める列。 */
export type Kept = Pick<typeof items.$inferSelect, 'id' | 'lockedAt' | 'remadeAt'> & {
  sealed: string | null;
  former: FormerItemKey[];
};

/** ある時の品の鍵と、それを開発者に渡した時刻、作り直した時刻。 */
export interface KeyState {
  sealed: string;
  lockedAt: Date | null;
  remadeAt: Date | null;
}

/** いまの鍵と、作り直す前の鍵。新しい順。 */
export function keyStates({ sealed, former, lockedAt, remadeAt }: Omit<Kept, 'id'>): KeyState[] {
  const dateOf = (text: string | null) => (text === null ? null : new Date(text));
  return [
    ...(sealed === null ? [] : [{ sealed, lockedAt, remadeAt }]),
    ...former.map((one) => ({
      ...{ sealed: one.sealed, lockedAt: dateOf(one.lockedAt), remadeAt: dateOf(one.remadeAt) },
    })),
  ];
}

/** その鍵を開発者に渡したか。渡していなければ、公開中のファイルは、もっと前の鍵のまま。 */
export const isTaken = ({ lockedAt, remadeAt }: Pick<KeyState, 'lockedAt' | 'remadeAt'>) =>
  lockedAt !== null && (remadeAt === null || lockedAt > remadeAt);

/** 公開中のファイルを開ける見込みの、いちばん高い鍵。読めるもののうち、開発者に渡した新しいものを選ぶ。 */
export const choose = (readable: KeyState[]): KeyState | undefined =>
  readable.find(isTaken) ?? readable[0];

/**
 * 買った人に渡す鍵。いまの設定で読めなければ、作り直す前の鍵を渡す。
 * 違う合言葉で立て直しを動かされても、買った人への受け取りを止めないため。
 */
function openForBuyer(secrets: Secrets, row: Kept): string | null {
  const open = ({ sealed }: KeyState) => openSealed(secrets, row.id, sealed);
  const chosen = choose(keyStates(row).filter((one) => open(one) !== null));
  return chosen ? open(chosen) : null;
}

/** 買っても鍵を渡せない品があるか。鍵を残したときの合言葉が、いまの設定にない。 */
export async function hasUnreadKeys(
  from: Database | Transaction,
  secrets: Secrets,
  gameId: string,
  names: string[],
): Promise<boolean> {
  if (names.length === 0) return false;
  const rows = await from
    .select(kept)
    .from(items)
    .where(and(eq(items.gameId, gameId), inArray(items.key, names), isNotNull(items.sealedKey)));
  return rows.some((row) =>
    // ファイルがいまの鍵で開くと分かっている品は、前の鍵を渡しても開けない。
    row.lockedAt && !row.remadeAt
      ? openSealed(secrets, row.id, row.sealed ?? '') === null
      : openForBuyer(secrets, row) === null,
  );
}

export type ItemKeyStore = ReturnType<typeof itemKeyService>;

/**
 * 守ったファイルを開く鍵。品ごとに1つで、買った人に共通。
 * データベースには、設定の合言葉で暗号にして残す。データベースの写しだけでは開けない。
 */
export function itemKeyService(context: CoreContext) {
  const { db } = context;
  const current = lockWith(context.itemSecret);

  /** ほかの品の行に写しても開かないように、品の番号と組にする。 */
  function seal(itemId: string, key: Buffer): string {
    const nonce = randomBytes(NONCE);
    const cipher = createCipheriv(CIPHER, current, nonce).setAAD(Buffer.from(itemId));
    const sealed = Buffer.concat([cipher.update(key), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), sealed]).toString('base64url');
  }

  const canRead = (itemId: string, sealed: string) => openSealed(context, itemId, sealed) !== null;

  /** 品の ID ごとの鍵。まだなければ作る。先に買った人も、あとから守ったファイルを開ける。 */
  async function keysOf(
    this: void,
    from: Database | Transaction,
    gameId: string,
    names: string[],
  ): Promise<Record<string, string>> {
    if (names.length === 0) return {};
    const mine = and(eq(items.gameId, gameId), inArray(items.key, names));
    const columns = { name: items.key, ...kept };
    let rows = await from.select(columns).from(items).where(mine);
    if (rows.some(({ sealed }) => sealed === null)) {
      for (const { id, sealed } of rows) {
        if (sealed !== null) continue;
        await from
          .update(items)
          .set({ sealedKey: seal(id, randomBytes(32)) })
          // 同時に作ったときは、先に残したほうを使う。
          .where(and(eq(items.id, id), isNull(items.sealedKey)));
      }
      rows = await from.select(columns).from(items).where(mine);
    }
    return Object.fromEntries(
      rows.map((row) => {
        const key = openForBuyer(context, row);
        // 鍵なしで渡すと、買った人は次に持ち物が変わるまで開けない。設定を直してもらい、端末には取りに来直してもらう。
        if (key === null)
          throw new Error('品の鍵を読めません。ITEM_SECRET が、鍵を残したときと違います');
        return [row.name, key] as const;
      }),
    );
  }

  /**
   * いまの鍵が、公開中のファイルの鍵として選ばれるか。違えば、立て直しで元に戻すものが残っている。
   * その間に鍵を渡すか、ファイルを確認済みにすると、開けないファイルを売ることになる。
   */
  function isSettled(this: void, row: Kept): boolean {
    const states = keyStates(row);
    const chosen = choose(states.filter(({ sealed }) => canRead(row.id, sealed)));
    return chosen !== undefined && chosen === states[0];
  }

  return {
    keysOf,
    isSettled,
    seal,
    /** 残してある鍵を、いまの設定の合言葉のどれかで読めるか。 */
    canRead,
    /** 開発者がファイルを守った品の鍵。品を確かめるときに、買った人と同じように開くため。 */
    async lockedKeys(this: void, gameId: string): Promise<Map<string, string>> {
      const rows = await db
        .select({ name: items.key })
        .from(items)
        .where(and(eq(items.gameId, gameId), isNotNull(items.lockedAt)));
      const locked = rows.map(({ name }) => name);
      return new Map(Object.entries(await keysOf(db, gameId, locked)));
    },
    /** 守ったファイルが、いまの鍵で開くはずの品。鍵の作り直しや、設定の入れ替えの途中の品は入れない。 */
    async settledItems(this: void, gameId: string): Promise<Set<string>> {
      const rows = await db
        .select({ name: items.key, ...kept })
        .from(items)
        .where(and(eq(items.gameId, gameId), isNotNull(items.lockedAt), isNull(items.remadeAt)));
      return new Set(rows.flatMap(({ name, ...row }) => (isSettled(row) ? [name] : [])));
    },
    /** 持っている品の鍵を、宛て先の端末だけが開けられる箱に入れる。 */
    async boxFor(
      this: void,
      to: DeviceKey,
      { gameId, playerId, names }: { gameId: string; playerId: string; names: string[] },
    ): Promise<string> {
      const content: ItemKeys = {
        ...{ aud: gameId, sub: playerId },
        keys: await keysOf(db, gameId, names),
      };
      return new CompactEncrypt(Buffer.from(JSON.stringify(content)))
        .setProtectedHeader({ alg: 'ECDH-ES', enc: 'A256GCM', typ: 'item-keys+jwe' })
        .encrypt(await importJWK(to, 'ECDH-ES'));
    },

    /** 残してある鍵を読めるかを、始める前に確かめる。読めなければ、買った人が証明を受け取れない。 */
    async checkItemSecret(): Promise<boolean> {
      const some = (order: SQL) =>
        db
          .select({ id: items.id, sealed: items.sealedKey })
          .from(items)
          .where(isNotNull(items.sealedKey))
          .orderBy(order)
          .limit(100);
      // 合言葉を替えた前と後のどちらで残したものも、読めなければならない。
      const samples = [
        ...(await some(asc(items.createdAt))),
        ...(await some(desc(items.createdAt))),
      ];
      try {
        for (const { id, sealed } of samples) if (sealed && !canRead(id, sealed)) return false;
        // 1本でも合わなければ、そのゲームが見つからなくなるので、すべて見る。
        const made = await db.select({ id: games.id }).from(games);
        return made.every(({ id }) => isGameId(context, id));
      } catch {
        return false;
      }
    },

    /** 開発者のブラウザで、品のファイルを守るために渡す。渡すたびに記録する。鍵は記録に残さない。 */
    async takeItemKeys(
      actor: DeveloperActor,
      gameId: string,
      names: string[],
    ): Promise<ItemKeysView> {
      const { developerId } = actor;
      await requireOwnGame(db, developerId, gameId);
      return db.transaction(async (tx) => {
        const mine = and(eq(items.gameId, gameId), inArray(items.key, names));
        // 鍵の立て直しと重なっても、渡した鍵と記録が食い違わないようにする。表から先に押さえ、互いに待ち合わない。
        await tx.execute(sql`lock table ${items} in row exclusive mode`);
        await tx.select({ id: items.id }).from(items).where(mine).orderBy(items.id).for('update');
        const keys = await keysOf(tx, gameId, names);
        if (!names.every((name) => Object.hasOwn(keys, name))) throw notFound('アイテム');
        const rows = await tx.select(kept).from(items).where(mine);
        if (!rows.every((row) => isSettled(row))) {
          throw new ServiceError('conflict', {
            ja: 'いまは鍵を渡せません。サービス側で直しているので、時間をおいてもう一度お試しください',
            en: 'Keys are not available right now. We are fixing this, so please try again later',
          });
        }
        await tx
          .update(items)
          .set({ lockedAt: clock })
          .where(and(mine, or(isNull(items.lockedAt), isNotNull(items.remadeAt))));
        // 合言葉を失くして鍵を作り直した品なら、前に買った人は古い鍵を持っている。新しい鍵を取りに来てもらう。
        const remade = await tx.$count(items, and(mine, sql`${items.formerKeys} <> '[]'::jsonb`));
        if (remade > 0) await markGame(tx, gameId);
        await record(tx, {
          ...{ actor: actorOf(actor), action: 'item.keys_taken', developerId, gameId },
          detail: { items: Object.keys(keys) },
        });
        return { keys };
      });
    },
  };
}

/** 買った人の鍵がないと使えないもの（守ったファイルか性能）があるゲームか。 */
export async function hasLockedItems(db: Database, gameId: string): Promise<boolean> {
  const found = await db.$count(
    items,
    and(eq(items.gameId, gameId), or(isNotNull(items.lockedAt), isNotNull(items.data))),
  );
  return found > 0;
}

import { isDeepStrictEqual } from 'node:util';
import { and, asc, eq, isNotNull, sql } from 'drizzle-orm';
import type { ItemData, ItemDataClaims } from '@game-api/contracts';
import { lockFile } from '@game-api/contracts/locked';
import { schema, type Database, type Transaction } from '@game-api/db';
import type { CoreContext } from './context.ts';
import { ServiceError, notFound } from './errors.ts';
import type { ItemKeyStore } from './item-keys.ts';

const { games, items } = schema;

/** 1つの品と、ゲーム全体の、性能の大きさ(バイト)。 */
export interface ItemDataLimits {
  item: number;
  game: number;
}
export const defaultItemDataLimits: ItemDataLimits = { item: 1_024, game: 102_400 };

const sizeOf = (data: ItemData) => Buffer.byteLength(JSON.stringify(data));
const kilobytes = (bytes: number) => `${Math.round((bytes / 1024) * 10) / 10}KB`;

/** 品の ID ごとの性能。登録していない品は入らない。 */
export async function readItemData(
  db: Database | Transaction,
  gameId: string,
): Promise<Record<string, ItemData>> {
  const rows = await db
    .select({ key: items.key, data: items.data })
    .from(items)
    .where(and(eq(items.gameId, gameId), isNotNull(items.data)))
    .orderBy(asc(items.key));
  return Object.fromEntries(rows.map(({ key, data }) => [key, data as ItemData]));
}

/** 性能を書き換え、番号を増やす。given は、いま保存する品の ID ごとの性能。ない品の分は消す。 */
export async function saveItemData(
  tx: Transaction,
  { itemDataLimits: limits }: Pick<CoreContext, 'itemDataLimits'>,
  gameId: string,
  given: Map<string, ItemData | undefined>,
): Promise<void> {
  const before = await readItemData(tx, gameId);
  const changed = [...given].filter(([key, data]) => !isDeepStrictEqual(before[key], data));
  if (changed.length === 0) return;
  const tooBig = changed.filter(([, data]) => data && sizeOf(data) > limits.item);
  if (tooBig.length > 0) {
    const [key, data] = tooBig[0] as [string, ItemData];
    const [size, limit] = [kilobytes(sizeOf(data)), kilobytes(limits.item)];
    throw new ServiceError('invalid_request', {
      ja: `「${key}」の性能が大きすぎます(${size})。1つの品に ${limit} まで登録できます。攻撃力などの数値だけにしてください`,
      en: `The data of "${key}" is too large (${size}). Each item can have up to ${limit}. Keep only values such as attack power`,
    });
  }
  const after = Object.entries({ ...before, ...Object.fromEntries(given) });
  const total = after.reduce((sum, [, data]) => sum + (data ? sizeOf(data) : 0), 0);
  if (total > limits.game) {
    throw new ServiceError('invalid_request', {
      ja: `ゲーム全体の性能が大きすぎます(${kilobytes(total)})。全部の品を合わせて ${kilobytes(limits.game)} まで登録できます`,
      en: `The data of this game is too large (${kilobytes(total)}). All items together can have up to ${kilobytes(limits.game)}`,
    });
  }
  for (const [key, data] of changed) {
    await tx
      .update(items)
      .set({ data: data ?? null })
      .where(and(eq(items.gameId, gameId), eq(items.key, key)));
  }
  await tx
    .update(games)
    .set({ itemDataVersion: sql`${games.itemDataVersion} + 1` })
    .where(eq(games.id, gameId));
}

export async function itemDataVersion(db: Database, gameId: string): Promise<number> {
  const [game] = await db
    .select({ version: games.itemDataVersion })
    .from(games)
    .where(eq(games.id, gameId));
  if (!game) throw notFound('ゲーム');
  return game.version;
}

/**
 * 攻撃力などの性能を、買った人の端末に渡すファイル。
 * だれでも読めるので、品ごとに、買った人だけが持つ鍵で暗号にする。
 */
export function itemDataService(
  { db }: CoreContext,
  {
    keysOf,
    signItemData,
  }: Pick<ItemKeyStore, 'keysOf'> & { signItemData: (claims: ItemDataClaims) => Promise<string> },
) {
  return {
    /** 品の ID ごとの、性能の名前。値は、買った人にしか見せない。 */
    async itemDataNames(gameId: string): Promise<Record<string, string[]>> {
      const data = Object.entries(await readItemData(db, gameId));
      return Object.fromEntries(data.map(([key, own]) => [key, Object.keys(own)]));
    },

    itemDataVersion: (gameId: string) => itemDataVersion(db, gameId),

    /** いまのファイルと、その番号。頼まれたときに作る。 */
    async itemDataFile(gameId: string): Promise<{ version: number; file: string }> {
      // 番号を先に読む。間で変わっても、新しい中身に前の番号が付くだけで、次に開いたときに届き直す。
      const version = await itemDataVersion(db, gameId);
      const data = await readItemData(db, gameId);
      const names = Object.keys(data);
      const keys = await keysOf(db, gameId, names);
      const sealed = await Promise.all(
        names.map(async (itemId) => {
          const content = new Uint8Array(Buffer.from(JSON.stringify(data[itemId])));
          const file = await lockFile(content, { itemId, key: keys[itemId] ?? '' });
          return [itemId, Buffer.from(file).toString('base64url')] as const;
        }),
      );
      const file = await signItemData({ aud: gameId, version, items: Object.fromEntries(sealed) });
      return { version, file };
    },
  };
}

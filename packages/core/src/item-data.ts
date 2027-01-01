import { isDeepStrictEqual } from 'node:util';
import { and, asc, eq, isNotNull, sql } from 'drizzle-orm';
import type { ItemData, ItemDataClaims } from '@game-api/contracts';
import { lockFile } from '@game-api/contracts/locked';
import { schema, type Database, type Transaction } from '@game-api/db';
import type { CoreContext } from './context.ts';
import { askFor } from './errands.ts';
import { ServiceError, notFound } from './errors.ts';
import type { ItemKeyStore } from './item-keys.ts';

const { games, items } = schema;

/** 1つの品と、ゲーム全体の、性能の大きさ(バイト)。 */
export interface ItemDataLimits {
  item: number;
  game: number;
}
export const defaultItemDataLimits: ItemDataLimits = { item: 1_024, game: 102_400 };

/** 暗号と署名で、品ごとに増える分。小さい性能を何万も登録して、ファイルを重くすることを防ぐ。 */
const SEALING_BYTES = 100;
/** できたファイルを控えておくゲームの数。 */
const KEPT_FILES = 100;

const sizeOf = (data: ItemData) => Buffer.byteLength(JSON.stringify(data));
const kilobytes = (bytes: number) => `${Math.round((bytes / 1024) * 10) / 10}KB`;

/** 品の ID ごとの性能。登録していない品は入らない。 */
export async function readItemData(
  db: Database | Transaction,
  gameId: string,
): Promise<Map<string, ItemData>> {
  const rows = await db
    .select({ key: items.key, data: items.data })
    .from(items)
    .where(and(eq(items.gameId, gameId), isNotNull(items.data)))
    .orderBy(asc(items.key));
  return new Map(rows.map(({ key, data }) => [key, data as ItemData]));
}

/**
 * 性能を書き換え、番号を増やす。given は、性能を変える品の ID ごとの性能。undefined なら消す。
 * ゲーム全体のいまの性能と、変わった品の ID を返す。
 */
export async function saveItemData(
  tx: Transaction,
  { itemDataLimits: limits }: Pick<CoreContext, 'itemDataLimits'>,
  gameId: string,
  given: Map<string, ItemData | undefined>,
): Promise<{ data: Map<string, ItemData>; changed: string[] }> {
  const data = await readItemData(tx, gameId);
  const changed = [...given].filter(([key, own]) => !isDeepStrictEqual(data.get(key), own));
  if (changed.length === 0) return { data, changed: [] };
  for (const [key, own] of changed) {
    if (own && sizeOf(own) > limits.item) {
      const [size, limit] = [kilobytes(sizeOf(own)), kilobytes(limits.item)];
      throw new ServiceError('invalid_request', {
        ja: `「${key}」の性能が大きすぎます(${size})。1つの商品に ${limit} まで登録できます。攻撃力などの数値だけにしてください`,
        en: `The data of "${key}" is too large (${size}). Each item can have up to ${limit}. Keep only values such as attack power`,
      });
    }
    if (own) data.set(key, own);
    else data.delete(key);
  }
  const total = [...data.values()].reduce((sum, own) => sum + sizeOf(own) + SEALING_BYTES, 0);
  if (total > limits.game) {
    throw new ServiceError('invalid_request', {
      ja: `ゲーム全体の性能が大きすぎます(${kilobytes(total)})。全部の商品を合わせて ${kilobytes(limits.game)} まで登録できます`,
      en: `The data of this game is too large (${kilobytes(total)}). All items together can have up to ${kilobytes(limits.game)}`,
    });
  }
  for (const [key, own] of changed) {
    await tx
      .update(items)
      .set({ data: own ?? null })
      .where(and(eq(items.gameId, gameId), eq(items.key, key)));
  }
  await tx
    .update(games)
    .set({ itemDataVersion: sql`${games.itemDataVersion} + 1` })
    .where(eq(games.id, gameId));
  askFor('marks');
  return { data, changed: changed.map(([key]) => key) };
}

export async function itemDataVersion(db: Database, gameId: string): Promise<number> {
  const [game] = await db
    .select({ version: games.itemDataVersion })
    .from(games)
    .where(eq(games.id, gameId));
  if (!game) throw notFound('ゲーム');
  return game.version;
}

interface ItemDataFile {
  version: number;
  /** 署名した鍵の名前。 */
  key: string;
  file: string;
}

/**
 * 攻撃力などの性能を、買った人の端末に渡すファイル。
 * だれでも読めるので、品ごとに、買った人だけが持つ鍵で暗号にする。
 */
export function itemDataService(
  { db, marks }: CoreContext,
  {
    keysOf,
    signItemData,
  }: Pick<ItemKeyStore, 'keysOf'> & {
    signItemData: (claims: ItemDataClaims) => Promise<{ key: string; file: string }>;
  },
) {
  /** 作るのは重いので、番号ごとに1回だけ作る。同時に頼まれた分も、1つを待つ。古いゲームの分から捨てる。 */
  const kept = new Map<string, { version: number; made: Promise<ItemDataFile> }>();

  async function make(gameId: string, version: number): Promise<ItemDataFile> {
    const data = await readItemData(db, gameId);
    const keys = await keysOf(db, gameId, [...data.keys()]);
    const sealed: [string, string][] = [];
    for (const [itemId, own] of data) {
      const content = new Uint8Array(Buffer.from(JSON.stringify(own)));
      const file = await lockFile(content, { itemId, key: keys[itemId] ?? '' });
      sealed.push([itemId, Buffer.from(file).toString('base64url')]);
    }
    const claims = { aud: gameId, version, items: Object.fromEntries(sealed) };
    return { version, ...(await signItemData(claims)) };
  }

  return {
    /** 品の ID ごとの、性能の名前。値は、買った人にしか見せない。 */
    async itemDataNames(gameId: string): Promise<Record<string, string[]>> {
      const data = [...(await readItemData(db, gameId))];
      return Object.fromEntries(data.map(([key, own]) => [key, Object.keys(own)]));
    },

    /**
     * 性能の番号。ゲームの印に残っていれば、データベースを起こさずに答える。
     * beforeDatabase は、データベースに聞く前に呼ぶ。眠っていれば、ここで例外を投げて、出直してもらう。
     */
    async itemDataVersion(
      gameId: string,
      beforeDatabase: () => Promise<void> = () => Promise.resolve(),
    ): Promise<number> {
      // 印の鍵は文字として比べるので、データベースの書き方にそろえる。
      const [mark] = (await marks?.latest([gameId.toLowerCase()])) ?? [];
      if (mark?.data !== undefined) return mark.data;
      await beforeDatabase();
      return itemDataVersion(db, gameId);
    },

    /** いまのファイルと、その番号。 */
    async itemDataFile(gameId: string): Promise<ItemDataFile> {
      // 番号を先に読む。間で変わっても、新しい中身に前の番号が付くだけで、次に開いたときに届き直す。
      const version = await itemDataVersion(db, gameId);
      const last = kept.get(gameId);
      kept.delete(gameId);
      const entry = last?.version === version ? last : { version, made: make(gameId, version) };
      kept.set(gameId, entry);
      const [oldest] = kept.keys();
      if (kept.size > KEPT_FILES && oldest !== undefined) kept.delete(oldest);
      try {
        return await entry.made;
      } catch (error) {
        // 作れなかったものは控えず、次に頼まれたときに作り直す。
        if (kept.get(gameId) === entry) kept.delete(gameId);
        throw error;
      }
    },
  };
}

import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { schema, type Database, type Transaction } from '@game-api/db';
import type { CheckedProduct } from '@game-api/checks';
import { describe } from './check-records.ts';
import type { Kept } from './item-keys.ts';

const { items } = schema;

/** データベースの時計。鍵を作り直した機械と、渡した機械の時計がずれていても、順番が分かる。 */
export const clock = sql<Date>`date_trunc('milliseconds', clock_timestamp())`;

/** 鍵を作り直した品。名前は、ゲームで使う品の ID。 */
type OldFiles = ReadonlyMap<
  string,
  { id: string; remadeAt: Date; takenAt: Date | null; kept: Kept }
>;

/** 鍵を作り直したあと、守ったファイルがまだ新しくなっていない品。takenAt は、開発者が新しい鍵を最後に受け取った時刻。 */
export async function oldFiles(from: Database | Transaction, gameId: string): Promise<OldFiles> {
  const rows = await from
    .select({
      ...{ id: items.id, name: items.key, remadeAt: items.remadeAt },
      ...{ lockedAt: items.lockedAt, sealed: items.sealedKey, former: items.formerKeys },
    })
    .from(items)
    .where(and(eq(items.gameId, gameId), isNotNull(items.remadeAt)));
  return new Map(
    rows.flatMap(({ name, ...kept }) => {
      const { id, lockedAt, remadeAt } = kept;
      const takenAt = lockedAt && remadeAt && lockedAt > remadeAt ? lockedAt : null;
      return remadeAt ? [[name, { id, remadeAt, takenAt, kept }]] : [];
    }),
  );
}

/** 新しく買っても、守ったファイルを開けない商品か。 */
export const isWaitingForFiles = ({ items: own }: Pick<CheckedProduct, 'items'>, old: OldFiles) =>
  own.some(({ id }) => old.has(id));

/** 番号で選んだ商品が、ファイルの作り直しを待っているか。 */
export async function waitsForFiles(
  from: Database | Transaction,
  gameId: string,
  productId: string,
): Promise<boolean> {
  const old = await oldFiles(from, gameId);
  const found = old.size > 0 ? await describe(from, gameId, productId, null) : null;
  return found !== null && isWaitingForFiles(found.product, old);
}

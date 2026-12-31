import { and, eq, isNotNull } from 'drizzle-orm';
import { schema, type Database, type Transaction } from '@game-api/db';
import type { CheckedProduct } from '@game-api/checks';

const { items } = schema;

/** 鍵を作り直した品。名前は、ゲームで使う品の ID。 */
type OldFiles = ReadonlyMap<string, { id: string; remadeAt: Date; isTaken: boolean }>;

/** 鍵を作り直したあと、守ったファイルがまだ新しくなっていない品。isTaken は、開発者が新しい鍵を受け取ったか。 */
export async function oldFiles(from: Database | Transaction, gameId: string): Promise<OldFiles> {
  const rows = await from
    .select({ ...{ id: items.id, name: items.key, remadeAt: items.remadeAt }, at: items.lockedAt })
    .from(items)
    .where(and(eq(items.gameId, gameId), isNotNull(items.remadeAt)));
  return new Map(
    rows.flatMap(({ id, name, remadeAt, at }) =>
      remadeAt ? [[name, { id, remadeAt, isTaken: at !== null && at > remadeAt }]] : [],
    ),
  );
}

/** 新しく買っても、守ったファイルを開けない商品か。 */
export const isWaitingForFiles = ({ items: own }: Pick<CheckedProduct, 'items'>, old: OldFiles) =>
  own.some(({ id }) => old.has(id));

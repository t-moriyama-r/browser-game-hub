import { MAX_PRIZES, trialsFor, type CheckedProduct } from '@game-api/checks';
import { schema, type Database } from '@game-api/db';
import { and, eq, gte, sum } from 'drizzle-orm';
import { dayStart } from './calendar.ts';

const { checkRuns } = schema;

/**
 * 今日、このゲームをあと何回開けるか。
 * 「使えない」で動かす分は、その分だけを数える。売る前の確認で使い切っても、買った人を待たせないため。
 */
export async function opensLeft(
  db: Database,
  gameId: string,
  { perDay, isForReports }: { perDay: number; isForReports: boolean },
): Promise<number> {
  const [row] = await db
    .select({ opens: sum(checkRuns.opens).mapWith(Number) })
    .from(checkRuns)
    .where(
      and(
        ...[eq(checkRuns.gameId, gameId), gte(checkRuns.startedAt, dayStart())],
        isForReports ? eq(checkRuns.kind, 'reports') : undefined,
      ),
    );
  return perDay - (row?.opens ?? 0);
}

/** 残りの回数に収まる分。ガチャは、収まるだけの景品に減らす。 */
export function fitting<T extends { product: CheckedProduct }>(due: T[], opens: number): T[] {
  let left = opens;
  return due.flatMap((one) => {
    const { product } = one;
    const fits = (items: CheckedProduct['items']) => trialsFor({ ...product, items }) <= left;
    let items = product.items;
    if (product.kind === 'gacha') {
      items = items.slice(0, MAX_PRIZES);
      while (items.length > 1 && !fits(items)) items = items.slice(0, -1);
    }
    if (!fits(items)) return [];
    left -= trialsFor({ ...product, items });
    return [{ ...one, product: { ...product, items } }];
  });
}

/** 動かす分を、商品か景品の途中までに減らしたか。 */
export const isCutShort = (
  batch: { product: CheckedProduct }[],
  wanted: { product: CheckedProduct }[],
): boolean => {
  const count = (some: typeof batch) =>
    some.reduce((all, { product }) => all + 1 + product.items.length, 0);
  return count(batch) < count(wanted);
};

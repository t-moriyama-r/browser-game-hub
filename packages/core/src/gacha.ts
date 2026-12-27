import { RATE_TOTAL } from '@game-api/contracts';
import { schema, type ProductDefinition, type Transaction } from '@game-api/db';

type Odds = Extract<ProductDefinition, { kind: 'gacha' }>['odds'];

/** 乱数を、公開した提供割合の並びに当てはめる。記録を後から検算するときも、この関数を使う。 */
export function pick(odds: Odds, roll: number): string {
  let upper = 0;
  for (const { itemId, rate } of odds) {
    upper += rate;
    if (roll < upper) return itemId;
  }
  throw new RangeError(`roll ${roll} is out of range`);
}

/** 抽選して1回ごとに記録し、アイテムごとの当たった数を返す。支払いの確定と同じトランザクションで呼ぶ。 */
export async function draw(
  tx: Transaction,
  order: { id: string; draws: number | null },
  odds: Odds,
  random: (max: number) => number,
): Promise<{ itemId: string; quantity: number }[]> {
  if (order.draws === null) throw new Error(`order ${order.id} has no draw count`);
  const draws = Array.from({ length: order.draws }, (_, drawIndex) => {
    const roll = random(RATE_TOTAL);
    return { orderId: order.id, drawIndex, roll, itemId: pick(odds, roll) };
  });
  await tx.insert(schema.gachaDraws).values(draws);

  const counts = new Map<string, number>();
  for (const { itemId } of draws) counts.set(itemId, (counts.get(itemId) ?? 0) + 1);
  return [...counts].map(([itemId, quantity]) => ({ itemId, quantity }));
}

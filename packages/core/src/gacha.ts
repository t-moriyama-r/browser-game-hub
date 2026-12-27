import { schema, type ProductDefinition, type Transaction } from '@hub/db';
import { sumWeights } from './catalog.ts';

type GachaDefinition = Extract<ProductDefinition, { kind: 'gacha' }>;

/** 乱数を、公開した確率の並びに当てはめる。記録を後から検算するときも、この関数を使う。 */
export function pick(odds: GachaDefinition['odds'], roll: number): string {
  let upper = 0;
  for (const { itemId, weight } of odds) {
    upper += weight;
    if (roll < upper) return itemId;
  }
  throw new RangeError(`roll ${roll} is out of range`);
}

/** 抽選して1回ごとに記録し、アイテムごとの当たった数を返す。支払いの確定と同じトランザクションで呼ぶ。 */
export async function draw(
  tx: Transaction,
  orderId: string,
  definition: GachaDefinition,
  random: (max: number) => number,
): Promise<{ itemId: string; quantity: number }[]> {
  const totalWeight = sumWeights(definition.odds);
  const draws = Array.from({ length: definition.draws }, (_, drawIndex) => {
    const roll = random(totalWeight);
    return { orderId, drawIndex, roll, totalWeight, itemId: pick(definition.odds, roll) };
  });
  await tx.insert(schema.gachaDraws).values(draws);

  const counts = new Map<string, number>();
  for (const { itemId } of draws) counts.set(itemId, (counts.get(itemId) ?? 0) + 1);
  return [...counts].map(([itemId, quantity]) => ({ itemId, quantity }));
}

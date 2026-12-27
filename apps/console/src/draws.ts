/** まとめ引きの回数。1回の値段から、買える組だけを選ぶ。 */
const DRAWS = [1, 5, 10, 30];
const MAX_PRICE = 100_000;

export function drawOptions(single: number, minimum: number): { draws: number; price: number }[] {
  if (!Number.isInteger(single) || single < 1) return [];
  return DRAWS.map((draws) => ({ draws, price: single * draws })).filter(
    ({ price }) => price >= minimum && price <= MAX_PRICE,
  );
}

/** まとめ引きにすれば売れる、いちばん安い1回の値段。 */
export const cheapestSingle = (minimumAmount: number) =>
  Math.ceil(minimumAmount / Math.max(...DRAWS));

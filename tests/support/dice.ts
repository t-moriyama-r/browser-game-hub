/** 種が同じなら、同じ並びになる乱数。 */
export function dice(seed: number) {
  let state = seed;
  const roll = () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647;
  const pick = (count: number) => Math.floor(roll() * count);
  const one = <T>(list: readonly T[]): T => {
    const found = list[pick(list.length)];
    if (found === undefined) throw new Error('空の一覧から選べません');
    return found;
  };
  return { roll, chance: (rate: number) => roll() < rate, pick, one };
}

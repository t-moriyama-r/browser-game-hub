import { developerShare } from '@game-api/core';
import { payoutRules as rules } from './harness.ts';
import type { payoutWorld } from './payout-world.ts';

type World = Pick<ReturnType<typeof payoutWorld>, 'company' | 'work'>;

/** 少ない額の振込から引いた、振込の実費。開発者が持つ分なので、払ったものとして数える。 */
const costOf = (rows: World['work']['rows'], payoutId: string, amount: number) => {
  const own = rows.filter((row) => row.payoutId === payoutId);
  const [gross, fees] = [sum(own.map((row) => row.amount)), sum(own.map((row) => row.fee))];
  return Math.max(0, developerShare(rules, gross) - fees - amount);
};
const sum = (list: number[]) => list.reduce((total, one) => total + one, 0);

/**
 * 1人の開発者に払いすぎている円。振込のプログラムの判定や控えは使わない。
 * 口座に出て戻っていない円から、そのお金で払った注文のうち、会社に残っている売上の取り分を引く。
 */
export function overpaid({ company, work }: World, developer: string): number {
  const live = new Map<string, number>();
  const back = new Set<string>();
  for (const { payoutId, account, amount, isTakenBack } of company.transfers) {
    if (account !== `acct_${developer}`) continue;
    if (isTakenBack) back.add(payoutId);
    else live.set(payoutId, amount + costOf(work.rows, payoutId, amount));
  }
  // 注文に会社が残している円を、払った注文に割り当てる。1つの注文の分を、2度は使わない。
  const left = new Map<string, number>();
  for (const { order, captured, refunded, ...payment } of company.payments.values())
    if (payment.developer === developer) left.set(order, captured - refunded);
  const use = (order: string, most: number) => {
    const has = left.get(order) ?? 0;
    const used = Math.min(has, Math.max(0, most));
    left.set(order, has - used);
    return used;
  };
  const partsOf = (payoutId: string) =>
    [
      ...Map.groupBy(
        work.rows.filter((row) => row.payoutId === payoutId),
        ({ order }) => order,
      ),
    ].map(([order, rows]) => ({ order, counted: rows.reduce((t, { amount }) => t + amount, 0) }));
  let covered = 0;
  for (const id of live.keys())
    for (const { order, counted } of partsOf(id)) covered += use(order, counted);
  // 戻った振込が差し引いた分は、同じ振込に入れた、まだこちらに残っている売上で埋まる。
  for (const id of back) {
    if (live.has(id)) continue;
    const parts = partsOf(id);
    let owed = parts.reduce((total, { counted }) => total + Math.max(0, -counted), 0);
    for (const { order, counted } of parts) {
      const used = use(order, Math.min(counted, owed));
      covered += used;
      owed -= used;
    }
  }
  const sent = [...live.values()].reduce((total, amount) => total + amount, 0);
  return Math.max(0, sent - developerShare(rules, covered));
}

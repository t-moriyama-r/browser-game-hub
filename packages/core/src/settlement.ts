import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { schema, type Database, type Transaction } from '@game-api/db';
import { monthEnd, today } from './calendar.ts';
import type { PayoutRules, PayoutTerms } from './context.ts';

const { games, ledgerEntries, ledgerTransactions, orders, payoutItems, payouts } = schema;

/** 開発者の取り分。1円に満たない分は切り捨てる。 */
export const developerShare = ({ servicePercent }: PayoutRules, gross: number) =>
  Math.floor((gross * (100 - servicePercent)) / 100);

/** 返金しても戻らない決済の手数料。サービスの持ち出しにならないように、1円に満たない分は切り上げる。 */
export const paymentFee = ({ paymentFeePercent }: PayoutRules, amount: number) =>
  Math.ceil((amount * Math.round(paymentFeePercent * 100)) / 10_000);

export const termsFor = ({ terms }: PayoutRules, country: string): PayoutTerms =>
  terms[country] ?? terms.other;

/**
 * 販売をやめる人への、最後の振込。最低入金額に届いていれば、何も引かない。
 * 届かなければ、振込の実費を引く。残りが実費に届かなければ、振り込む額は 0 になる。
 */
export function closingPayout(
  { minimum, cost }: PayoutTerms,
  share: number,
): { amount: number; fee: number } {
  if (share >= minimum) return { amount: share, fee: 0 };
  // 率は振り込む額にかかるので、額と費用を足すと、ちょうど share になる額を求める。小数を避けて計算する。
  const rate = Math.round(cost.percent * 100);
  const amount = Math.max(0, Math.floor(((share - cost.fixed) * 10_000) / (10_000 + rate)));
  return { amount, fee: amount === 0 ? 0 : share - amount };
}

/**
 * いま販売をやめると、いつ振り込まれるか(日本の日付)。最後に売れた月の翌月末で、もう過ぎていれば次の月末になる。
 * 月末の当日は、その日の精算が済んだか分からないので、遅いほうを答える。
 */
export function closingDate(lastPaidAt: Date, now = new Date()): string {
  const due = monthEnd(lastPaidAt, 1);
  const next = monthEnd(now, today(now) === monthEnd(now, 0) ? 1 : 0);
  return due > next ? due : next;
}

/** まだどの振込にも入っていない、売上、返金、返金の手数料の台帳の行。売上が負、ほかは正になっている。 */
export const unsettledEntries = (
  db: Database | Transaction,
  developerId: string,
  ...filters: SQL[]
) =>
  db
    .select({
      ...{ id: ledgerEntries.id, gameId: games.id, amount: ledgerEntries.amount },
      paidAt: orders.paidAt,
      isFee: sql<boolean>`${ledgerEntries.account} = 'game:' || ${games.id} || ':refund-fees'`,
    })
    .from(ledgerEntries)
    .innerJoin(
      games,
      sql`${ledgerEntries.account} in ('game:' || ${games.id} || ':unallocated', 'game:' || ${games.id} || ':refund-fees')`,
    )
    .innerJoin(ledgerTransactions, eq(ledgerTransactions.id, ledgerEntries.transactionId))
    .innerJoin(orders, eq(orders.id, ledgerTransactions.orderId))
    .leftJoin(payoutItems, eq(payoutItems.entryId, ledgerEntries.id))
    .where(and(eq(games.developerId, developerId), isNull(payoutItems.entryId), ...filters));

/**
 * まだ振り込んでいない取り分。返金の手数料は、分けたあとの取り分から引く。
 * 引き切れなければ負になり、次の売上から引く。開発者に請求はしない。
 */
export function unpaidShare(rules: PayoutRules, rows: { amount: number; isFee: boolean }[]) {
  const sum = (isFee: boolean) =>
    rows.filter((row) => row.isFee === isFee).reduce((total, { amount }) => total + amount, 0);
  const gross = 0 - sum(false);
  const refundFees = sum(true);
  return { gross, refundFees, unpaid: developerShare(rules, gross) - refundFees };
}

/** 注文の売上が入った振込の状態。まだ入っていなければ null。 */
export async function payoutOf(db: Database | Transaction, orderId: string) {
  const [row] = await db
    .select({ status: payouts.status })
    .from(payoutItems)
    .innerJoin(payouts, eq(payouts.id, payoutItems.payoutId))
    .innerJoin(ledgerEntries, eq(ledgerEntries.id, payoutItems.entryId))
    .innerJoin(ledgerTransactions, eq(ledgerTransactions.id, ledgerEntries.transactionId))
    .where(and(eq(ledgerTransactions.orderId, orderId), eq(ledgerTransactions.kind, 'sale')))
    .limit(1);
  return row?.status ?? null;
}

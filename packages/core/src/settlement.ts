import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { schema, type Database, type Transaction } from '@game-api/db';
import type { PayoutRules, PayoutTerms } from './context.ts';

const { games, ledgerEntries, ledgerTransactions, orders, payoutItems } = schema;

/** 開発者の取り分。1円に満たない分は切り捨てる。 */
export const developerShare = ({ servicePercent }: PayoutRules, gross: number) =>
  Math.floor((gross * (100 - servicePercent)) / 100);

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

/** まだどの振込にも入っていない、売上と返金の台帳の行。売上が負、返金が正になっている。 */
export const unsettledEntries = (
  db: Database | Transaction,
  developerId: string,
  ...filters: SQL[]
) =>
  db
    .select({ id: ledgerEntries.id, gameId: games.id, amount: ledgerEntries.amount })
    .from(ledgerEntries)
    .innerJoin(games, eq(ledgerEntries.account, sql`'game:' || ${games.id} || ':unallocated'`))
    .innerJoin(ledgerTransactions, eq(ledgerTransactions.id, ledgerEntries.transactionId))
    .innerJoin(orders, eq(orders.id, ledgerTransactions.orderId))
    .leftJoin(payoutItems, eq(payoutItems.entryId, ledgerEntries.id))
    .where(and(eq(games.developerId, developerId), isNull(payoutItems.entryId), ...filters));

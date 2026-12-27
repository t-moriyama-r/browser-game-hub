import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { schema, type Database, type Transaction } from '@game-api/db';
import type { PayoutRules } from './context.ts';

const { games, ledgerEntries, ledgerTransactions, orders, payoutItems } = schema;

/** 開発者の取り分。1円に満たない分は切り捨てる。 */
export const developerShare = ({ servicePercent }: PayoutRules, gross: number) =>
  Math.floor((gross * (100 - servicePercent)) / 100);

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

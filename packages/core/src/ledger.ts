import { eq, sql } from 'drizzle-orm';
import { schema, type Transaction } from '@hub/db';
import type { CoreContext } from './context.ts';
import { one } from './errors.ts';

const { ledgerEntries, ledgerTransactions } = schema;

export interface LedgerPosting {
  kind: 'sale' | 'refund';
  orderId: string;
  gameId: string;
  provider: string;
  eventId: string;
  amount: number;
  currency: 'JPY';
}

/**
 * 売上は「まだ分けていない」口座に入れる。
 * 売り手と取り分が決まったら、この口座からハブと開発者へ移す取引を足せばよく、過去の記録は変えずに済む。
 */
const unallocated = (gameId: string) => `game:${gameId}:unallocated`;

export async function post(tx: Transaction, posting: LedgerPosting): Promise<void> {
  const { kind, orderId, gameId, provider, eventId, amount, currency } = posting;
  const transaction = one(
    await tx.insert(ledgerTransactions).values({ kind, orderId, provider, eventId }).returning(),
  );
  const received = kind === 'sale' ? amount : -amount;
  await tx.insert(ledgerEntries).values([
    { transactionId: transaction.id, account: `provider:${provider}`, amount: received, currency },
    { transactionId: transaction.id, account: unallocated(gameId), amount: -received, currency },
  ]);
}

export function ledgerService({ db }: CoreContext) {
  return {
    async ledgerBalance(account: string): Promise<number> {
      const { balance } = one(
        await db
          .select({ balance: sql`coalesce(sum(${ledgerEntries.amount}), 0)`.mapWith(Number) })
          .from(ledgerEntries)
          .where(eq(ledgerEntries.account, account)),
      );
      return balance;
    },
  };
}

import { eq, sql } from 'drizzle-orm';
import { schema, type Transaction } from '@game-api/db';
import type { CoreContext } from './context.ts';
import { one } from './errors.ts';

const { ledgerEntries, ledgerTransactions } = schema;

/** もとになった決済の通知。コインでの支払いには無い。 */
export interface EventRef {
  provider: string;
  eventId: string;
}

export const accounts = {
  /** 決済会社から受け取る、または受け取ったお金。 */
  provider: (name: string) => `provider:${name}`,
  /**
   * 売上は「まだ分けていない」口座に入れる。
   * 売り手と取り分が決まったら、この口座からサービスと開発者へ移す取引を足せばよく、過去の記録は変えずに済む。
   */
  game: (gameId: string) => `game:${gameId}:unallocated`,
  /** 売ったがまだ使われていないコイン。使われたときに、ゲームの売上へ移す。 */
  coins: 'coins:outstanding',
};

/** 取引を1つ書く。入ってきた側を正、出どころを負にし、合計は 0 になる。テスト購入ではお金が動かないので、何も書かない。 */
export async function post(
  tx: Transaction,
  {
    kind,
    order,
    event,
  }: {
    kind: 'sale' | 'refund';
    order: { id: string; isTest: boolean };
    event: EventRef | null;
  },
  amounts: Map<string, number>,
): Promise<void> {
  const entries = [...amounts].filter(([, amount]) => amount !== 0);
  if (order.isTest || entries.length === 0) return;
  const { id } = one(
    await tx
      .insert(ledgerTransactions)
      .values({ kind, orderId: order.id, ...event })
      .returning(),
  );
  await tx.insert(ledgerEntries).values(
    entries.map(([account, amount]) => ({
      ...{ transactionId: id, account, amount, currency: 'JPY' as const },
    })),
  );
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

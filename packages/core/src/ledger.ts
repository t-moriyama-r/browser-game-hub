import { eq, sql } from 'drizzle-orm';
import { schema, type Transaction } from '@game-api/db';
import type { CoreContext } from './context.ts';
import { one } from './errors.ts';

const { ledgerEntries, ledgerTransactions } = schema;

/** もとになった決済の通知。 */
export interface EventRef {
  provider: string;
  eventId: string;
}

export const accounts = {
  /** 決済会社から受け取る、または受け取ったお金。 */
  provider: (name: string) => `provider:${name}`,
  /**
   * 売上は「まだ分けていない」口座に入れ、精算のときに、サービスと開発者へ移す取引を足す。
   */
  game: (gameId: string) => `game:${gameId}:unallocated`,
  /** 動かなかった品を返金したときの、戻らない決済の手数料。次の精算で、開発者の取り分から引く。 */
  gameRefundFees: (gameId: string) => `game:${gameId}:refund-fees`,
  /** 上の手数料のうち、開発者が持つ分。サービスが決済会社に払った分と打ち消し合う。 */
  refundFees: 'service:refund-fees',
  /** 動かないと決めたのが間違いだったので、開発者に戻した売上。サービスの損になる。 */
  mistakes: 'service:mistakes',
  /** 決済会社からの返金が届かず、ほかの方法で買った人に返したお金。サービスが自分の口座から出す。 */
  otherRefunds: 'service:other-refunds',
  /** 取り分を決めて、まだ振り込んでいない分。 */
  developer: (developerId: string) => `developer:${developerId}:payable`,
  /** サービスの取り分。 */
  revenue: 'service:revenue',
  /** 最後の振込から引いた実費。サービスの売上とは分ける。 */
  payoutFees: 'service:payout-fees',
  /** 振込の会社に預けたお金。 */
  payoutProvider: (name: string) => `payout-provider:${name}`,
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
  if (order.isTest) return;
  await postEntries(tx, { kind, orderId: order.id, ...event }, amounts);
}

export async function postEntries(
  tx: Transaction,
  source: typeof ledgerTransactions.$inferInsert,
  amounts: Map<string, number>,
): Promise<void> {
  const entries = [...amounts].filter(([, amount]) => amount !== 0);
  if (entries.length === 0) return;
  const { id } = one(await tx.insert(ledgerTransactions).values(source).returning());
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

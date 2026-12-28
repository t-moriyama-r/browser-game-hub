import { and, eq, isNotNull, or, sql, type SQL } from 'drizzle-orm';
import { schema, type Transaction } from '@game-api/db';
import type { CoreContext } from './context.ts';

const { ledgerEntries, ledgerTransactions, orders, payoutItems, payouts, players } = schema;

/** 食い違いのあった所。order と payout は、台帳と、注文か振込の控えが合わないもの。 */
export interface LedgerGap {
  kind: 'transaction' | 'order' | 'payout';
  /** 注文か振込の番号。 */
  id: string;
}

/** 知らせに書く番号の数。残りは件数だけを書く。 */
const MAX_IDS = 5;

/** 条件に合う行だけの合計。1行もなければ 0。 */
const sumOf = (condition: SQL) =>
  sql`coalesce(sum(${ledgerEntries.amount}) filter (where ${condition}), 0)`;

export function ledgerAuditService({ db, onOperatorAlert }: CoreContext) {
  /** 1つの取引の合計は、必ず 0 になる。 */
  const unbalanced = async (tx: Transaction): Promise<LedgerGap[]> => {
    const rows = await tx
      .select({
        id: sql<string>`coalesce(${ledgerTransactions.orderId}, ${ledgerTransactions.payoutId})`,
      })
      .from(ledgerTransactions)
      .leftJoin(ledgerEntries, eq(ledgerEntries.transactionId, ledgerTransactions.id))
      .groupBy(ledgerTransactions.id)
      // 行のない取引は、書きかけか、消されたもの。
      .having(sql`count(${ledgerEntries.id}) = 0 or sum(${ledgerEntries.amount}) <> 0`);
    return rows.map(({ id }) => ({ kind: 'transaction', id }));
  };

  /**
   * 払われた注文には売上が1つあり、決済会社にあるお金と、ゲームの取り分になる前の額が、注文の額と同じになる。
   * 返金すると、どちらも 0 に戻る。間違いだったと認めた返金では、ゲームの分だけを戻してある。
   */
  const wrongOrders = async (tx: Transaction): Promise<LedgerGap[]> => {
    const isHeld = sql`${orders.status} in ('paid', 'disputed')`;
    const isRestored = sql`${orders.status} = 'refunded' and ${orders.refundCause} is not distinct from 'mistake'`;
    const account = ledgerEntries.account;
    const received = sumOf(sql`${account} like 'provider:%'`);
    const owed = sumOf(sql`${account} = 'game:' || ${players.gameId} || ':unallocated'`);
    const sales = sql`count(distinct ${ledgerTransactions.id}) filter (where ${ledgerTransactions.kind} = 'sale')`;
    const rows = await tx
      .select({ id: orders.id })
      .from(orders)
      .innerJoin(players, eq(players.id, orders.playerId))
      .leftJoin(ledgerTransactions, eq(ledgerTransactions.orderId, orders.id))
      .leftJoin(ledgerEntries, eq(ledgerEntries.transactionId, ledgerTransactions.id))
      .where(
        and(
          eq(orders.isTest, false),
          // 払われていない注文は数が多いので、台帳に何かあるときだけ見る。
          or(isNotNull(orders.paidAt), isNotNull(ledgerTransactions.id)),
        ),
      )
      .groupBy(orders.id, players.gameId)
      .having(
        sql`${sales} <> case when ${orders.paidAt} is null then 0 else 1 end
          or ${received} <> case when ${isHeld} then ${orders.amount} else 0 end
          or ${owed} <> case when ${isHeld} or ${isRestored} then -${orders.amount} else 0 end`,
      );
    return rows.map(({ id }) => ({ kind: 'order', id }));
  };

  /** 振込の控えの額が、中に入れた売上と、台帳から動かした額の両方と合う。 */
  const wrongPayouts = async (tx: Transaction): Promise<LedgerGap[]> => {
    const isFee = sql`${ledgerEntries.account} like 'game:%:refund-fees'`;
    const items = tx.$with('items').as(
      tx
        .select({
          payoutId: payoutItems.payoutId,
          gross: sql`-${sumOf(sql`not (${isFee})`)}`.as('item_gross'),
          fees: sumOf(isFee).as('item_fees'),
        })
        .from(payoutItems)
        .innerJoin(ledgerEntries, eq(ledgerEntries.id, payoutItems.entryId))
        .groupBy(payoutItems.payoutId),
    );
    const payable = sql`${ledgerEntries.account} = 'developer:' || ${payouts.developerId} || ':payable'`;
    const moved = (kind: 'settlement' | 'payout') =>
      sumOf(sql`${payable} and ${ledgerTransactions.kind} = ${kind}`);
    const rows = await tx
      .with(items)
      .select({ id: payouts.id })
      .from(payouts)
      .leftJoin(items, eq(items.payoutId, payouts.id))
      .leftJoin(ledgerTransactions, eq(ledgerTransactions.payoutId, payouts.id))
      .leftJoin(ledgerEntries, eq(ledgerEntries.transactionId, ledgerTransactions.id))
      .groupBy(payouts.id, items.gross, items.fees)
      .having(
        sql`coalesce(${items.gross}, 0) <> ${payouts.gross}
          or coalesce(${items.fees}, 0) <> ${payouts.refundFees}
          or ${moved('settlement')} <> -${payouts.amount}
          or ${moved('payout')} <> case when ${payouts.status} = 'paid' then ${payouts.amount} else 0 end`,
      );
    return rows.map(({ id }) => ({ kind: 'payout', id }));
  };

  return {
    /**
     * 台帳と、注文と振込の控えを突き合わせ、合わなければ運営に知らせる。1日1回動かす。
     * 見つけるだけで、何も直さない。直し方は、わけによって違うので、人が決める。
     */
    async auditLedger(): Promise<LedgerGap[]> {
      const gaps = await db.transaction(
        async (tx) => [
          ...(await unbalanced(tx)),
          ...(await wrongOrders(tx)),
          ...(await wrongPayouts(tx)),
        ],
        // 見ている間に進んだ支払いを、食い違いと間違えない。
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
      );
      if (gaps.length > 0) {
        const ids = [...new Set(gaps.map(({ id }) => id))];
        await onOperatorAlert({
          ...{ kind: 'ledger_mismatch', count: ids.length, ids: ids.slice(0, MAX_IDS) },
        });
      }
      return gaps;
    },
  };
}

import { and, eq } from 'drizzle-orm';
import { schema, type Transaction } from '@game-api/db';
import type { PaymentProvider } from '@game-api/payments';
import type { CoreContext } from './context.ts';
import type { Order } from './fulfillment.ts';
import { accounts, postEntries } from './ledger.ts';
import { paymentFee } from './settlement.ts';

const { ledgerEntries, ledgerTransactions, orders, players } = schema;

export type RefundCause = NonNullable<Order['refundCause']>;

/** 頼んだ返金の知らせを待つ時間。ふつうは数秒で届くので、過ぎたら人が見て、もう一度頼めるようにする。 */
const WAIT_MINUTES = 10;

/** これより前に頼んで、まだ結果が届いていないものは、遅れている。 */
export const refundDeadline = () => new Date(Date.now() - WAIT_MINUTES * 60_000);

/**
 * 返金を頼んでよければ、頼んだ印を付ける。結果を待っている間は false で、依頼は1つにまとまる。
 * 注文の行は、呼び出し側がロックしておくこと。
 */
export async function claimRefund(
  tx: Transaction,
  order: Order,
  refundCause: RefundCause,
): Promise<boolean> {
  if (order.refundRequestedAt && order.refundRequestedAt >= refundDeadline()) return false;
  await tx
    .update(orders)
    .set({ refundRequestedAt: new Date(), refundCause })
    .where(eq(orders.id, order.id));
  return true;
}

/**
 * 印を付けたあとで、決済会社に頼む。権利と台帳は、返金した知らせが届いてから変わる。
 * 失敗したら印を外し、すぐに頼み直せるようにする。実は届いていても、決済会社の側で1回にまとまる。
 */
export async function askRefund(
  { db }: Pick<CoreContext, 'db'>,
  provider: PaymentProvider,
  { id: orderId, paymentId, amount, currency }: Order,
): Promise<void> {
  if (!paymentId) throw new Error(`order ${orderId} has no payment`);
  try {
    await provider.refund({ orderId, paymentId, amount, currency });
  } catch (error) {
    await db
      .update(orders)
      .set({ refundRequestedAt: null })
      .where(and(eq(orders.id, orderId), eq(orders.status, 'paid')));
    throw error;
  }
}

/**
 * 返金が済んだあとで、戻らない決済の手数料を誰が持つかを記録する。
 * 品が動かなかったときだけ、開発者の、まだ振り込んでいない取り分から引く。ほかは、何も書かずにサービスが持つ。
 */
export async function chargeRefundFee(
  tx: Transaction,
  { payoutRules }: Pick<CoreContext, 'payoutRules'>,
  order: Order,
): Promise<void> {
  if (order.refundCause === 'mistake') return giveBack(tx, order);
  if (order.refundCause !== 'broken') return;
  const gameId = await gameOf(tx, order);
  const fee = paymentFee(payoutRules, order.amount);
  await postEntries(
    tx,
    { kind: 'refund_fee', orderId: order.id },
    new Map([
      [accounts.gameRefundFees(gameId), fee],
      [accounts.refundFees, -fee],
    ]),
  );
}

/**
 * 動かないと決めたのは間違いだった。売れたままだったのと同じ取り分を開発者に戻し、手数料も引かない。
 * 買った人への返金はそのままなので、どちらもサービスの損になる。もう戻してあれば false。
 */
export async function restoreShare(tx: Transaction, orderId: string): Promise<boolean> {
  const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update');
  if (order?.refundCause !== 'broken') return false;
  await tx.update(orders).set({ refundCause: 'mistake' }).where(eq(orders.id, orderId));
  // 返金の結果がまだなら、届いたときに戻す。
  if (order.status === 'refunded') await giveBack(tx, order);
  return true;
}

async function giveBack(tx: Transaction, order: Order): Promise<void> {
  const gameId = await gameOf(tx, order);
  const charged = await tx
    .select({ amount: ledgerEntries.amount })
    .from(ledgerEntries)
    .innerJoin(ledgerTransactions, eq(ledgerTransactions.id, ledgerEntries.transactionId))
    .where(
      and(
        ...[eq(ledgerTransactions.orderId, order.id), eq(ledgerTransactions.kind, 'refund_fee')],
        eq(ledgerEntries.account, accounts.gameRefundFees(gameId)),
      ),
    );
  const fee = charged.reduce((sum, { amount }) => sum + amount, 0);
  await postEntries(
    tx,
    { kind: 'refund_restore', orderId: order.id },
    new Map([
      [accounts.game(gameId), -order.amount],
      [accounts.mistakes, order.amount],
      [accounts.gameRefundFees(gameId), -fee],
      [accounts.refundFees, fee],
    ]),
  );
}

async function gameOf(tx: Transaction, { id, playerId }: Order): Promise<string> {
  const player =
    playerId && (await tx.query.players.findFirst({ where: eq(players.id, playerId) }));
  if (!player) throw new Error(`order ${id} has no game`);
  return player.gameId;
}

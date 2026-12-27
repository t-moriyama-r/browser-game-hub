import { and, eq } from 'drizzle-orm';
import { schema, type Transaction } from '@game-api/db';
import type { PaymentProvider } from '@game-api/payments';
import type { CoreContext } from './context.ts';
import type { Order } from './fulfillment.ts';

const { orders } = schema;

/** 頼んだ返金の知らせを待つ時間。ふつうは数秒で届くので、過ぎたら人が見て、もう一度頼めるようにする。 */
const WAIT_MINUTES = 10;

/** これより前に頼んで、まだ結果が届いていないものは、遅れている。 */
export const refundDeadline = () => new Date(Date.now() - WAIT_MINUTES * 60_000);

/**
 * 返金を頼んでよければ、頼んだ印を付ける。結果を待っている間は false で、依頼は1つにまとまる。
 * 注文の行は、呼び出し側がロックしておくこと。
 */
export async function claimRefund(tx: Transaction, order: Order): Promise<boolean> {
  if (order.refundRequestedAt && order.refundRequestedAt >= refundDeadline()) return false;
  await tx.update(orders).set({ refundRequestedAt: new Date() }).where(eq(orders.id, order.id));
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

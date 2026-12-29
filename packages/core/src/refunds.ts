import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { schema, type Transaction } from '@game-api/db';
import { askFor } from './errands.ts';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import type { CoreContext } from './context.ts';
import { heldAgainAt, type Order } from './fulfillment.ts';
import { accounts, postEntries, type EventRef } from './ledger.ts';
import { paymentFee } from './settlement.ts';

const { itemGrants, itemReports, ledgerEntries, ledgerTransactions, orders, players } = schema;

export type RefundCause = NonNullable<Order['refundCause']>;

/** 頼んだ返金の知らせを待つ時間。ふつうは数秒で届くので、過ぎたら人が見て、もう一度頼めるようにする。 */
export const REFUND_WAIT_MS = 10 * 60_000;

/** これより前に頼んで、まだ結果が届いていないものは、遅れている。 */
export const refundDeadline = () => new Date(Date.now() - REFUND_WAIT_MS);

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
 * 運営が返金を頼む印を付け、誰がなぜしたかを残す。もう頼んであれば false。
 * cause を書かなければ、前に頼んだときのわけか、運営の判断とする。
 */
export async function claimByOperator(
  tx: Transaction,
  order: Order,
  by: OperatorAction,
  cause?: RefundCause,
): Promise<boolean> {
  // 動かないと決めたのが間違いだった分は、返し直すときも、開発者に取り分を残す。
  const isMistake = order.refundCause === 'mistake' && cause !== 'broken';
  const refundCause = isMistake ? 'mistake' : (cause ?? order.refundCause ?? 'operator');
  if (!order.isTest && !(await claimRefund(tx, order, refundCause))) return false;
  await record(tx, {
    ...{ actor: operatorActor(by), action: 'order.refund_requested', subjectId: order.id },
    detail: { amount: order.amount, reason: by.reason },
  });
  return true;
}

/** 「使えない」からの自動の返金を、まだ頼んでいる途中の知らせ。頼めなければ、もう一度頼む。 */
export const retrying = and(eq(itemReports.automatic, true), eq(itemReports.status, 'refunded'));

/**
 * ほかの方法で返してよい注文か。決済会社に一度は頼んだか、済んだ返金が届かなかったもので、結果を待っていないこと。
 * 待っている間や、自動で頼み直している間(isRetrying)に返すと、二重に返すことがある。
 */
export const canRefundOtherwise = (order: Order, isRetrying: boolean): boolean =>
  !isRetrying &&
  order.status === 'paid' &&
  !order.isTest &&
  order.refundRequestedAt === null &&
  (order.refundCause !== null || order.reviewReason === 'refund_failed');

/**
 * 印を付けたあとで、決済会社に頼む。権利と台帳は、返金した知らせが届いてから変わる。
 * 失敗したら印を外し、すぐに頼み直せるようにする。どの画面から頼んでも、「使えない」は「要対応」に戻る。実は届いていても、決済会社の側で1回にまとまる。
 */
export async function askRefund(
  { db, providers }: Pick<CoreContext, 'db' | 'providers'>,
  { id: orderId, provider: name, paymentId, amount, currency }: Order,
): Promise<void> {
  try {
    const provider = providers.find((p) => p.name === name);
    if (!provider) throw new Error(`payment provider is not configured: ${name}`);
    if (!paymentId) throw new Error(`order ${orderId} has no payment`);
    await provider.refund({ orderId, paymentId, amount, currency });
  } catch (error) {
    await db.transaction(async (tx) => {
      const [released] = await tx
        .update(orders)
        .set({ refundRequestedAt: null, payoutHeldAt: heldAgainAt() })
        .where(and(eq(orders.id, orderId), inArray(orders.status, ['paid', 'disputed'])))
        .returning();
      if (!released) return;
      // 「使えない」を返金で片付けてあれば、また人が決める。人に回したわけは、自動の返金の上限を数えるのにも使うので残す。自動の返金は、あとでもう一度頼む。
      await tx
        .update(itemReports)
        .set({
          status: 'person',
          cause: sql`coalesce(${itemReports.cause}, 'refund_failed')`,
          settledAt: null,
        })
        .where(
          and(
            ...[eq(itemReports.orderId, orderId), eq(itemReports.status, 'refunded')],
            eq(itemReports.automatic, false),
          ),
        );
    });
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
  event?: EventRef,
): Promise<void> {
  if (order.refundCause === 'mistake') return restoreMistake(tx, order, event);
  if (order.refundCause !== 'broken') return;
  const gameId = await gameOf(tx, order);
  const fee = paymentFee(payoutRules, order.amount);
  await postEntries(
    tx,
    { kind: 'refund_fee', orderId: order.id, ...event },
    new Map([
      [accounts.gameRefundFees(gameId), fee],
      [accounts.refundFees, -fee],
    ]),
  );
}

/**
 * 済んだはずの返金が、買った人に届かなかった。取り消した品と台帳を、返金の前に戻す。
 * もう一度返金するか、ほかの方法で返すかは、人が決める。注文の行は、呼び出し側がロックしておくこと。
 */
export async function undoRefund(tx: Transaction, order: Order, event: EventRef): Promise<void> {
  await tx.update(itemGrants).set({ revokedAt: null }).where(eq(itemGrants.orderId, order.id));
  askFor('marks');
  // 返金で動いた分を、手数料と、開発者に戻した分も含めて、口座ごとに打ち消す。
  const moved = await tx
    .select({
      account: ledgerEntries.account,
      amount: sql`sum(${ledgerEntries.amount})`.mapWith(Number),
    })
    .from(ledgerEntries)
    .innerJoin(ledgerTransactions, eq(ledgerTransactions.id, ledgerEntries.transactionId))
    .where(and(eq(ledgerTransactions.orderId, order.id), ne(ledgerTransactions.kind, 'sale')))
    .groupBy(ledgerEntries.account);
  await postEntries(
    tx,
    { kind: 'refund_failed', orderId: order.id, ...event },
    new Map(moved.map(({ account, amount }) => [account, 0 - amount])),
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

/** 動かないと決めたのが間違いだった注文の代金が、買った人に戻った。返金でも申し立てでも、開発者の取り分は残す。 */
export async function restoreMistake(
  tx: Transaction,
  order: Order,
  event?: EventRef,
): Promise<void> {
  if (order.refundCause === 'mistake') await giveBack(tx, order, event);
}

async function giveBack(tx: Transaction, order: Order, event?: EventRef): Promise<void> {
  const gameId = await gameOf(tx, order);
  const charged = await tx
    .select({ amount: ledgerEntries.amount })
    .from(ledgerEntries)
    .innerJoin(ledgerTransactions, eq(ledgerTransactions.id, ledgerEntries.transactionId))
    .where(
      and(
        // 返金が一度失敗していれば、そのときの手数料はもう打ち消してある。残っている分だけを戻す。
        eq(ledgerTransactions.orderId, order.id),
        eq(ledgerEntries.account, accounts.gameRefundFees(gameId)),
      ),
    );
  const fee = charged.reduce((sum, { amount }) => sum + amount, 0);
  await postEntries(
    tx,
    { kind: 'refund_restore', orderId: order.id, ...event },
    new Map([
      [accounts.game(gameId), -order.amount],
      [accounts.mistakes, order.amount],
      [accounts.gameRefundFees(gameId), -fee],
      [accounts.refundFees, fee],
    ]),
  );
}

async function gameOf(tx: Transaction, { id, playerId }: Order): Promise<string> {
  const player = await tx.query.players.findFirst({ where: eq(players.id, playerId) });
  if (!player) throw new Error(`order ${id} has no game`);
  return player.gameId;
}

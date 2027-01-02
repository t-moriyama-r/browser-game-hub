import { and, eq, isNotNull, lt, ne, sql } from 'drizzle-orm';
import type { RefundState } from '@game-api/contracts';
import { schema, type Transaction } from '@game-api/db';
import { askFor } from './errands.ts';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import type { CoreContext } from './context.ts';
import { heldAgainAt, release, reverse, takeBack, type Order } from './fulfillment.ts';
import { renewAnswer } from './check-records.ts';
import { dropHeld, type DropReason } from './card-holds.ts';
import { canReturn } from './order-state.ts';
import { accounts, postEntries, type EventRef } from './ledger.ts';
import { postOrder } from './mails.ts';
import { paymentFee } from './settlement.ts';

const { itemGrants, itemReports, ledgerEntries, ledgerTransactions, orders, players } = schema;

export type RefundCause = NonNullable<Order['refundCause']>;

/** 引き落とす前なら、返金の代わりに購入を取り消す。そのときのわけ。 */
const DROPS: Record<RefundCause, DropReason> = {
  ...{ broken: 'unusable', warning: 'warned', operator: 'by_operator', mistake: 'by_operator' },
};

const DAY = 24 * 60 * 60_000;
/** 決済会社に頼んだ返金の知らせを待つ時間。ふつうは数秒で届くので、過ぎたら人が見て、もう一度頼めるようにする。 */
const RESULT_WAIT = 10 * 60_000;
/** 決めてから、これより長くかかったら遅れているとみなす。返金の処理は1日に1回動く。 */
const SLOW = 2 * DAY;

/**
 * 返金の進み具合。決済会社に頼むのは振込のプログラムで、ここでは、書いてある結果を読むだけ。
 * hasOpenDispute は、一部だけに負けたあとも、別の申し立てが続いているか。続いている間に返すと、二重に返すことがある。
 */
export function refundState(order: RefundMarks, hasOpenDispute = false): RefundState | null {
  const { refundRequestedAt: requested, refundSentAt: sent, refundWait: wait } = order;
  // テスト購入は、頼んだその場で終わるので、待つことはない。
  if (!canReturn(order)) return null;
  if (!requested) return 'available';
  // 申し立てで一部が戻った支払いは、残りの額を人が確かめて、決済会社の画面で返す。
  if (order.returnedAmount !== null) return hasOpenDispute ? 'dispute' : 'rest';
  if (sent) return sent.getTime() < Date.now() - RESULT_WAIT ? 'overdue' : 'sent';
  // 次の日に回した分も、2日たって残っていれば、振込の処理が止まっているか、上限が足りていない。
  if (isSlowRefund(order) && (!wait || wait.why === 'next_day')) return 'stalled';
  return wait?.why ?? 'requested';
}
type RefundMarks = Pick<
  Order,
  'status' | 'refundRequestedAt' | 'refundSentAt' | 'refundWait' | 'returnedAmount'
>;

export const isSlowRefund = ({ refundRequestedAt: at }: Pick<Order, 'refundRequestedAt'>) =>
  at !== null && at.getTime() < Date.now() - SLOW;

/** もう返金すると決めてあり、頼み直すこともできない。 */
export const isRefunding = (order: RefundMarks) =>
  !['available', 'overdue', null].includes(refundState(order));

/**
 * 返金してよければ、返金すると決めた印を付け、買った人に知らせる。もう決めてあれば false で、依頼は1つにまとまる。
 * 引き落とす前の購入なら、返金はせずに取り消す。もう引き落としを頼んであれば、済んでから返金する。
 * 決済会社には、振込のプログラムがあとで頼む。注文の行は、呼び出し側がロックしておくこと。
 */
export async function claimRefund(
  tx: Transaction,
  order: Order,
  refundCause: RefundCause,
): Promise<boolean> {
  if (isRefunding(order)) return false;
  if (await dropHeld(tx, order, DROPS[refundCause])) return true;
  await tx
    .update(orders)
    .set({ refundRequestedAt: new Date(), refundCause, ...UNSENT })
    .where(eq(orders.id, order.id));
  // 結果が遅れて頼み直したときは、もう知らせてある。残りだけを返すときは、済んでから知らせる。
  if (!order.refundRequestedAt && order.returnedAmount === null)
    await postOrder(tx, 'refund_accepted', order.id);
  return true;
}

/** 決済会社には、まだ頼んでいない。 */
const UNSENT = { refundSentAt: null, refundWait: null };
/** 返金すると決めていない。 */
export const NOT_REFUNDING = { refundRequestedAt: null, ...UNSENT };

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
  // 一部だけの申し立てに負けた分は、もう開発者に戻してあるので、残りもそろえる。
  const isMistake =
    order.refundCause === 'mistake' && (cause !== 'broken' || order.returnedAmount !== null);
  const refundCause = isMistake ? 'mistake' : (cause ?? order.refundCause ?? 'operator');
  if (!order.isTest && !(await claimRefund(tx, order, refundCause))) return false;
  await record(tx, {
    ...{ actor: operatorActor(by), action: 'order.refund_requested', subjectId: order.id },
    detail: { amount: order.amount - (order.returnedAmount ?? 0), reason: by.reason },
  });
  return true;
}

/**
 * ほかの方法で返してよい注文か。決済会社に断られたか、済んだ返金が届かなかったもので、結果を待っていないこと。
 * 待っている間に返すと、二重に返すことがある。
 */
export const canRefundOtherwise = (order: Order): boolean =>
  order.status === 'paid' &&
  !order.isTest &&
  order.refundRequestedAt === null &&
  (order.refundCause !== null || order.reviewReason?.startsWith('refund_') === true);

/**
 * 決済会社に返金を断られた。印を外し、人が決め直す。
 * 「使えない」を返金で片付けてあれば、その連絡に戻す。人に回したわけは、自動の返金の上限を数えるのにも使うので残す。
 */
export async function refuseRefund(tx: Transaction, orderId: string): Promise<void> {
  const [released] = await tx
    .update(orders)
    .set({ ...NOT_REFUNDING, payoutHeldAt: heldAgainAt() })
    .where(and(eq(orders.id, orderId), eq(orders.status, 'paid')))
    .returning();
  if (!released) return;
  const [asked] = await tx
    .update(itemReports)
    .set({
      ...{ status: 'person', automatic: false, settledAt: null },
      cause: sql`coalesce(${itemReports.cause}, 'refund_failed')`,
    })
    .where(and(eq(itemReports.orderId, orderId), eq(itemReports.status, 'refunded')))
    .returning();
  if (asked) return;
  await tx
    .update(orders)
    .set({ reviewReason: 'refund_refused', reviewedAt: null })
    .where(eq(orders.id, orderId));
}

/** 決済会社からの返金が済んだ。売上と品を戻し、買った人に知らせる。注文の行は、呼び出し側がロックしておくこと。 */
export async function completeRefund(
  tx: Transaction,
  context: Pick<CoreContext, 'payoutRules'>,
  order: Order,
  event: EventRef,
): Promise<void> {
  if (order.returnedAmount === null) {
    await reverse(tx, order, event);
    await chargeRefundFee(tx, context, order, event);
    return postOrder(tx, 'refund', order.id);
  }
  // 一部だけの申し立てに負けたあとで、残りも返した。
  const rest = await takeBack(tx, order, event);
  if (order.refundCause === 'mistake') await restoreMistake(tx, order, event, rest);
  else await chargeRefundFee(tx, context, order, event);
  await postOrder(tx, 'refund', order.id, rest);
}

/** 申し立てが片付いたので、売上と、届いていた「使えない」を元に戻す。 */
export async function resume(tx: Transaction, order: Order): Promise<void> {
  await release(tx, order);
  await renewAnswer(tx, order.id);
}

/** 返金の失敗の時刻が、依頼よりこれ以上前なら、前の依頼の失敗とみる。 */
const SAME_REQUEST_MS = 60_000;

/** いまの依頼より前の返金の知らせか。頼み直したあとで届いた前の失敗では、いまの依頼の結果を待ち続ける。 */
export function isBeforeRequest(
  { refundSentAt, refundRequestedAt }: Order,
  occurredAt: Date | undefined,
): boolean {
  const waiting = refundSentAt ?? refundRequestedAt;
  // 通知の時刻は秒までで、時計もずれる。頼み直すのは次の日の回なので、1分までは同じ依頼とみる。
  return !!occurredAt && !!waiting && occurredAt.getTime() < waiting.getTime() - SAME_REQUEST_MS;
}

/** 「使えない」から始まった返金が届かなかった。その知らせに戻す。頼み直しても同じになりやすいので、自動では頼まない。そうでなければ false。 */
export async function reopenReport(tx: Transaction, orderId: string): Promise<boolean> {
  const asked = await tx
    .update(itemReports)
    .set({ status: 'person', cause: 'refund_returned', automatic: false, settledAt: null })
    .where(and(eq(itemReports.orderId, orderId), eq(itemReports.status, 'refunded')))
    .returning();
  return asked.length > 0;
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
  const fee = await feeOf(tx, payoutRules, order);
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
 * その品の分の、決済の手数料。手数料は支払いごとに1回だけ切り上げるので、品ごとに切り上げて足すと、決済会社に払った額を超える。
 * 番号の順に足していき、増えた分をその品の分とする。返した順では変わらないので、あとで打ち消しても、どの振込に分かれても合う。
 */
async function feeOf(
  tx: Transaction,
  payoutRules: CoreContext['payoutRules'],
  { id, amount, holdId }: Order,
): Promise<number> {
  const [before] = holdId
    ? await tx
        .select({ amount: sql`coalesce(sum(${orders.amount}), 0)`.mapWith(Number) })
        .from(orders)
        .where(and(eq(orders.holdId, holdId), lt(orders.id, id), isNotNull(orders.paidAt)))
    : [];
  const from = before?.amount ?? 0;
  return paymentFee(payoutRules, from + amount) - paymentFee(payoutRules, from);
}

/**
 * 済んだはずの返金が買った人に届かなかった。取り消した品と台帳を、返金の前に戻す。
 * lost は、申し立てに負けて買った人へ渡ったままの額で、その分は引いたままにする。isUsable が false なら、品は止めたままにする。
 * もう一度返金するか、ほかの方法で返すかは、人が決める。注文の行は、呼び出し側がロックしておくこと。
 */
export async function undoRefund(
  tx: Transaction,
  order: Order,
  event: EventRef,
  { lost = 0, isUsable = true }: { lost?: number; isUsable?: boolean } = {},
): Promise<void> {
  if (isUsable) {
    await tx.update(itemGrants).set({ revokedAt: null }).where(eq(itemGrants.orderId, order.id));
    askFor('marks');
  }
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
  const back = new Map(moved.map(({ account, amount }) => [account, 0 - amount]));
  const add = (account: string, amount: number) =>
    back.set(account, (back.get(account) ?? 0) + amount);
  const game = accounts.game(await gameOf(tx, order));
  add(accounts.provider(event.provider), -lost);
  add(game, lost);
  if (order.refundCause === 'mistake') {
    add(game, -lost);
    add(accounts.mistakes, lost);
  }
  await postEntries(tx, { kind: 'refund_failed', orderId: order.id, ...event }, back);
}

/**
 * 動かないと決めたのは間違いだった。売れたままだったのと同じ取り分を開発者に戻し、手数料も引かない。
 * 買った人への返金はそのままなので、どちらもサービスの損になる。先に一部だけの申し立てに負けていれば、その分も戻す。
 * もう戻してあれば false。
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
  amount = order.amount,
): Promise<void> {
  if (order.refundCause === 'mistake') await giveBack(tx, order, event, amount);
}

async function giveBack(
  tx: Transaction,
  order: Order,
  event?: EventRef,
  amount = order.returnedAmount ?? order.amount,
): Promise<void> {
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
      [accounts.game(gameId), -amount],
      [accounts.mistakes, amount],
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

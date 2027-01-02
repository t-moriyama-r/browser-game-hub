import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { schema, type Transaction } from '@game-api/db';
import type { RiskEvent, SettlementEvent } from '@game-api/payments';
import type { CoreContext } from './context.ts';
import { blockPurchases, heldAgainAt, hold, takeExactly, type Order } from './fulfillment.ts';
import type { EventRef } from './ledger.ts';
import { postRefundFailed } from './mails.ts';
import {
  aboutPayment,
  ignored,
  lostEvents,
  lostOf,
  needsReview,
  openDisputes,
  type Outcome,
} from './payment-events.ts';
import {
  completeRefund,
  isBeforeRequest,
  NOT_REFUNDING,
  reopenReport,
  restoreMistake,
  resume,
  undoRefund,
} from './refunds.ts';

const { ledgerEntries, ledgerTransactions, orders, providerEvents } = schema;

/**
 * 1件の支払いで何品か買ったときの、品ごとの返金と申し立て。注文が1件だけの支払いは、ここを通らない。
 *
 * 決済会社が知らせてくるのは支払いの額だけで、どの品の分かは分からない。返した合計が、いくらになっているはずかを知らせから決め、
 * いまの記録との差を、返金すると決めた品から順に当てる。知らせがどの順番で届いても、同じ知らせが何度届いても、合計は変わらない。
 */

/** 1件の注文の、買った人に戻した額。refunded は返金、lost は申し立て。 */
interface Returned {
  refunded: number;
  lost: number;
  /** 返金が済んだ時刻。決済会社の側の時刻。 */
  refundedAt: Date | null;
}
type Item = Order & Returned & { /** まだ買った人に戻していない額。 */ rest: number };

const sum = <T>(list: T[], of: (one: T) => number) =>
  list.reduce((total, one) => total + of(one), 0);
const timeOf = (one: Pick<typeof providerEvents.$inferSelect, 'occurredAt' | 'receivedAt'>) =>
  (one.occurredAt ?? one.receivedAt).getTime();

/** 決済会社を通して戻した額を、台帳から注文ごとに数える。 */
export async function returnedOf(
  tx: Transaction,
  orderIds: string[],
): Promise<Map<string, Returned>> {
  const isLoss = eq(providerEvents.type, 'payment.dispute_lost');
  const amountOf = (filter: typeof isLoss) =>
    sql`coalesce(-sum(${ledgerEntries.amount}) filter (where ${filter}), 0)`.mapWith(Number);
  const rows = await tx
    .select({
      id: ledgerTransactions.orderId,
      refunded: amountOf(ne(providerEvents.type, 'payment.dispute_lost')),
      lost: amountOf(isLoss),
      refundedAt:
        sql`max(coalesce(${providerEvents.occurredAt}, ${providerEvents.receivedAt})) filter (where ${eq(providerEvents.type, 'payment.refunded')})`.mapWith(
          providerEvents.receivedAt,
        ),
    })
    .from(ledgerTransactions)
    .innerJoin(ledgerEntries, eq(ledgerEntries.transactionId, ledgerTransactions.id))
    .innerJoin(
      providerEvents,
      and(
        eq(providerEvents.provider, ledgerTransactions.provider),
        eq(providerEvents.eventId, ledgerTransactions.eventId),
      ),
    )
    .where(
      and(
        ...[inArray(ledgerTransactions.orderId, orderIds), ne(ledgerTransactions.kind, 'sale')],
        sql`${ledgerEntries.account} like 'provider:%'`,
      ),
    )
    .groupBy(ledgerTransactions.orderId);
  return new Map(rows.flatMap(({ id, ...row }) => (id ? [[id, row] as const] : [])));
}

/** 支払い済みの注文と、それぞれの戻した額。注文は、呼び出し側が押さえておくこと。 */
async function itemsOf(tx: Transaction, members: Order[]): Promise<Item[]> {
  const ids = members.map(({ id }) => id);
  const rows = await tx
    .select()
    .from(orders)
    .where(inArray(orders.id, ids))
    .orderBy(asc(orders.id));
  const returned = await returnedOf(tx, ids);
  return rows
    .filter(({ paidAt }) => paidAt)
    .map((order) => {
      const money = returned.get(order.id) ?? { refunded: 0, lost: 0, refundedAt: null };
      // ほかの方法で返した分は、決済会社にお金が残っている。もう返すものはない。
      const rest = order.refundMethod ? 0 : order.amount - money.refunded - money.lost;
      return { ...order, ...money, rest };
    });
}

/** 返したと知らせのあった額に当たる品。返金すると決めた品を、決めた順に見る。当てはまらなければ null。 */
function pickToReturn(items: Item[], amount: number, mayBeAll = true): Item[] | null {
  const open = items.filter(({ rest }) => rest > 0);
  const asked = open
    .filter(({ refundRequestedAt }) => refundRequestedAt)
    .toSorted((a, b) => Number(a.refundRequestedAt) - Number(b.refundRequestedAt));
  const isRight = (list: Item[]) => list.length > 0 && sum(list, ({ rest }) => rest) === amount;
  const choices = [
    // 決めた順に頼むので、前から続けて済んでいる。
    ...asked.map((_, i) => asked.slice(0, i + 1)),
    // 損の上限を超えた分は、運営が1品ずつ返すこともある。
    ...asked.map((one) => [one]),
    // 決済会社の画面から、残りを全部返した。
    ...(mayBeAll ? [open] : []),
  ];
  return choices.find(isRight) ?? null;
}

/** 届かなかった返金に当たる品。一緒に頼んだ品を、新しい順に見る。 */
function pickToUndo(items: Item[], amount: number): Item[] | null {
  const done = items.filter(({ refunded }) => refunded > 0);
  const groups = [...Map.groupBy(done, ({ refundSentAt: at }) => at?.getTime() ?? 0)]
    .toSorted(([a], [b]) => b - a)
    .map(([, group]) => group);
  const newest = done.toSorted((a, b) => Number(b.refundedAt) - Number(a.refundedAt));
  const isRight = (list: Item[]) => list.length > 0 && sum(list, (one) => one.refunded) === amount;
  return [...groups, ...newest.map((one) => [one]), done].find(isRight) ?? null;
}

/** 決済会社が、いま返し終えた形にしている額。知らせがまだなければ null。 */
async function refundedNow(tx: Transaction, provider: string, paymentId: string) {
  const events = await tx
    .select()
    .from(providerEvents)
    .where(
      and(
        aboutPayment(provider, paymentId),
        inArray(providerEvents.type, ['payment.refunded', 'payment.refund_failed']),
      ),
    );
  // 返金の知らせの額は、その時までに返した合計で、前に届かなかった分は除いてある。
  const latest = events
    .filter(({ type }) => type === 'payment.refunded')
    .toSorted((a, b) => timeOf(b) - timeOf(a) || (b.amount ?? 0) - (a.amount ?? 0))[0];
  if (!latest) return { total: 0, at: null, eventId: '' };
  const failed = events.filter(
    (one) => one.type === 'payment.refund_failed' && timeOf(one) >= timeOf(latest),
  );
  const total = (latest.amount ?? 0) - sum(failed, ({ amount }) => amount ?? 0);
  return { total: Math.max(0, total), at: timeOf(latest), eventId: latest.eventId };
}

/** 返金の知らせ。members は、その支払いの注文の全部で、呼び出し側が押さえておくこと。 */
export async function applySharedRefund(
  tx: Transaction,
  context: CoreContext,
  provider: string,
  members: Order[],
  event: Pick<SettlementEvent, 'paymentId' | 'currency'>,
  mayBeAll = true,
): Promise<Outcome> {
  const items = await itemsOf(tx, members);
  // 通知の順番は保証されない。支払いの通知が届いたときに、続けて処理する。
  if (items.length === 0) return { status: 'deferred' };
  if (items.some(({ currency }) => currency !== event.currency))
    return needsReview('amount_mismatch');
  const { total, eventId } = await refundedNow(tx, provider, event.paymentId);
  const more = total - sum(items, ({ refunded }) => refunded);
  if (more === 0) {
    await closeReviews(tx, provider, event.paymentId);
    return ignored('already_refunded');
  }
  const picked = more > 0 ? pickToReturn(items, more, mayBeAll) : null;
  if (!picked) {
    const isOtherwise = items.some(({ refundMethod }) => refundMethod);
    return needsReview(isOtherwise ? 'returned_twice' : 'amount_mismatch');
  }
  for (const order of picked)
    if ((await unusedOf(tx, order, [eventId])) === null) return needsReview('amount_mismatch');
  for (const order of picked) await completeRefund(tx, context, order, { provider, eventId });
  await closeReviews(tx, provider, event.paymentId);
  return { status: 'applied' };
}

/** 返すと決めた品が、決済会社の画面などで、もう返した分と合うかを見る。合えば、知らせを待たずに終わる。 */
export async function matchReturned(
  tx: Transaction,
  context: CoreContext,
  members: Order[],
): Promise<void> {
  const [first] = members;
  if (members.length < 2 || !first?.provider || !first.paymentId) return;
  const { provider, paymentId, currency } = first;
  await applySharedRefund(tx, context, provider, members, { paymentId, currency });
}

/** 合計が合ったので、合わずに人へ回していた、前の返金の知らせを片付ける。 */
const closeReviews = (tx: Transaction, provider: string, paymentId: string) =>
  tx
    .update(providerEvents)
    .set({ reviewedAt: new Date() })
    .where(
      and(
        ...[aboutPayment(provider, paymentId), isNull(providerEvents.reviewedAt)],
        inArray(providerEvents.type, ['payment.refunded', 'payment.refund_failed']),
        inArray(providerEvents.reason, ['amount_mismatch', 'refund_failed_partly']),
      ),
    );

/** 申し立てに負けた。その額だけを売上から引き、品は全部取り消したままにする。 */
export async function applySharedLoss(
  tx: Transaction,
  context: CoreContext,
  provider: string,
  members: Order[],
  event: Pick<RiskEvent, 'id' | 'paymentId'>,
): Promise<Outcome> {
  const items = await itemsOf(tx, members);
  const open = items.filter(({ rest }) => rest > 0);
  const isOtherwise = items.some(({ refundMethod }) => refundMethod);
  if (open.length === 0)
    return isOtherwise ? needsReview('returned_twice') : ignored('already_refunded');
  const more = await takeLoss(tx, provider, items, event.paymentId);
  const { currency } = items[0] ?? {};
  // 残りの返金が先に届いて、額が合わずに人へ回っていれば、ここで合う。
  if (currency) await applySharedRefund(tx, context, provider, members, { ...event, currency });
  return more > 0 && isOtherwise ? needsReview('returned_twice') : { status: 'applied' };
}

/** 申し立てに負けた額の合計と比べて、まだ引いていない分を引く。返すのは、引く先がなくて残った額。 */
async function takeLoss(
  tx: Transaction,
  provider: string,
  items: Item[],
  paymentId: string,
): Promise<number> {
  let more = (await lostOf(tx, provider, paidAs(items, paymentId))) - sum(items, (one) => one.lost);
  const events = (await lostEvents(tx, provider, paymentId))
    .toSorted((a, b) => Number(b.receivedAt) - Number(a.receivedAt))
    .map(({ eventId }) => eventId);
  // 引く額がどの品の分かは決まっていない。開発者もゲームも同じなので、番号の順に引く。
  for (const order of items.filter(({ rest }) => rest > 0)) {
    const amount = Math.max(0, Math.min(more, order.rest));
    more -= amount;
    // もう止めてある品は、引く額がなければ、そのままでよい。
    if (amount === 0 && order.returnedAmount !== null) continue;
    const eventId = await unusedOf(tx, order, events);
    if (eventId === null) throw new Error(`order ${order.id} has no event left for the loss`);
    const ref = { provider, eventId };
    await takeExactly(tx, order, ref, amount);
    if (amount > 0) await restoreMistake(tx, order, ref, amount);
  }
  return more;
}

/** その注文の台帳にまだ書いていない知らせ。同じ知らせでは、1つの注文から1回しか引けない。なければ null。 */
async function unusedOf(tx: Transaction, { id }: Order, events: string[]): Promise<string | null> {
  const used = await tx
    .select({ eventId: ledgerTransactions.eventId })
    .from(ledgerTransactions)
    .where(and(eq(ledgerTransactions.orderId, id), eq(ledgerTransactions.kind, 'refund')));
  return events.find((one) => !used.some(({ eventId }) => eventId === one)) ?? null;
}

/** 支払い全体を、1件の注文のように見る。 */
const paidAs = (items: Item[], paymentId: string) => ({
  ...{ paymentId, currency: items[0]?.currency ?? 'JPY' },
  amount: sum(items, ({ amount }) => amount),
});

/** 済んだはずの返金が、買った人に届かなかった。当たる品と台帳を戻し、もう一度返金できるようにして、人が見る。 */
export async function failSharedRefund(
  tx: Transaction,
  context: CoreContext,
  provider: string,
  members: Order[],
  { id: eventId, paymentId, amount = 0, occurredAt }: RiskEvent,
): Promise<Outcome> {
  const items = await itemsOf(tx, members);
  const ref = { provider, eventId };
  const now = await refundedNow(tx, provider, paymentId);
  const at = occurredAt?.getTime();
  // この失敗より後に済んだ返金は、届かなかったものではない。
  const before = items.filter(
    ({ refundedAt }) => at === undefined || !refundedAt || refundedAt.getTime() <= at,
  );
  const undone = pickToUndo(before, amount);
  if (!undone) {
    // 済んだ知らせより先に、失敗が届いた。頼んだ分だけを、やり直せるようにする。
    const asked = items.filter((one) => one.status === 'paid' && one.refundRequestedAt);
    const isLater = now.at !== null && at !== undefined && now.at > at;
    const waiting = isLater ? null : pickToReturn(asked, amount);
    if (!waiting && items.some((one) => one.refundMethod && one.amount === amount))
      return ignored('refunded_otherwise');
    if (!waiting) {
      const isSettled = now.total === sum(items, ({ refunded }) => refunded);
      return isLater && isSettled ? ignored('refunded_again') : needsReview('refund_failed_partly');
    }
    for (const order of waiting) {
      const isReported = await reopenReport(tx, order.id);
      await tx
        .update(orders)
        .set({ ...askAgain(order, isReported, occurredAt), payoutHeldAt: heldAgainAt() })
        .where(eq(orders.id, order.id));
    }
    return { status: 'applied' };
  }
  const isUndone = ({ id }: Item) => undone.some((one) => one.id === id);
  const more = now.total - sum(items, ({ refunded }) => refunded) + amount;
  const others = items.filter((one) => !isUndone(one));
  // 失敗した額と同じなら、返し直した知らせかもしれない。決めてもいない品を、返したことにはしない。
  // 頼み直した品の結果を待っているなら、残りの額はその品の分かもしれない。戻してから、いちばん下で照らす。
  const isWaiting = undone.some((one) => isBeforeRequest(one, occurredAt));
  const redone = more > 0 ? pickToReturn(others, more, more !== amount && !isWaiting) : [];
  // 失敗した額と同じなら、合計はもう合っている。返し直した知らせが、先に届いていた。
  if (!redone && (!isWaiting || more === amount))
    return more === amount ? ignored('refunded_again') : needsReview('refund_failed_partly');
  const isLost = (await lostOf(tx, provider, paidAs(items, paymentId))) > 0;
  const isOpen = (await openDisputes(tx, provider, paymentId)).length > 0;
  for (const order of undone) await undoOne(tx, order, ref, { isLost, isOpen });
  // この失敗の前に、別の品の返金が済んだ知らせを、この品の分と取り違えていた。
  for (const order of redone ?? [])
    await completeRefund(tx, context, order, {
      ...{ provider, eventId: (await unusedOf(tx, order, [now.eventId])) ?? eventId },
    });
  // 返したあとで申し立てに負けていると、引く先がなかった分がある。返金が戻ってきたので、ここで引く。
  if (isLost) {
    await takeLoss(tx, provider, await itemsOf(tx, members), paymentId);
    await blockPurchases(tx, members[0]);
  }
  const after = await itemsOf(tx, members);
  for (const { id } of undone) {
    const order = after.find((one) => one.id === id);
    if (order) await askToReturn(tx, order, { eventId, occurredAt, isOpen });
  }
  const { currency } = items[0] ?? {};
  if (!currency) return { status: 'applied' };
  const event = { paymentId, currency };
  const left = await applySharedRefund(tx, context, provider, members, event, false);
  // まだ合わない分があるので、前の確認待ちも片付けない。
  return left.status === 'needs_review'
    ? needsReview('refund_failed_partly')
    : { status: 'applied' };
}

const askAgain = (order: Order, isReported: boolean, failedAt: Date | undefined) => ({
  ...(isBeforeRequest(order, failedAt) ? {} : NOT_REFUNDING),
  ...(isReported ? {} : { reviewReason: 'refund_failed' as const, reviewedAt: null }),
});

/** 品と台帳を、返金の前に戻す。 */
async function undoOne(
  tx: Transaction,
  order: Item,
  ref: EventRef,
  { isLost, isOpen }: { isLost: boolean; isOpen: boolean },
): Promise<void> {
  // 申し立てに負けた支払いでは、品は止めたままにする。
  const values = isLost
    ? { returnedAmount: order.lost }
    : { status: 'paid' as const, refundedAt: null };
  await tx.update(orders).set(values).where(eq(orders.id, order.id));
  await undoRefund(tx, order, ref, { lost: order.lost, isUsable: !isLost });
  if (!isLost) await (isOpen ? hold : resume)(tx, order);
}

/** まだ買った人に戻っていない分を、もう一度返せるようにして知らせる。申し立てで全部戻っていれば、返すものはない。 */
async function askToReturn(
  tx: Transaction,
  order: Item,
  {
    eventId,
    occurredAt,
    isOpen,
  }: { eventId: string; occurredAt?: Date | undefined; isOpen: boolean },
): Promise<void> {
  const { id, status, rest, refundCause } = order;
  const isReported = rest > 0 && (await reopenReport(tx, id));
  const values =
    rest > 0 ? askAgain(order, isReported, occurredAt) : { ...NOT_REFUNDING, reviewReason: null };
  await tx
    .update(orders)
    .set({ ...values, payoutHeldAt: heldAgainAt() })
    .where(eq(orders.id, id));
  const isUsable = status === 'paid' && !isOpen && refundCause !== 'broken';
  if (rest > 0) await postRefundFailed(tx, id, { eventId, amount: rest, isUsable });
}

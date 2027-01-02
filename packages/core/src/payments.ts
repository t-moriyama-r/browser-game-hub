import { and, asc, eq, gt, gte, inArray, isNull, lte, or, ne, notExists, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { schema, takeLimit, type OperatorAlert, type Transaction } from '@game-api/db';
import {
  type AuthorizedEvent,
  type PaymentEvent,
  type PaymentProvider,
  type RiskEvent,
  type SettlementEvent,
} from '@game-api/payments';
import {
  allowCard,
  askWhichCards,
  cardMark,
  cardMarks,
  findUnread,
  keepCard,
  stopCard,
} from './cards.ts';
import { renewAnswer } from './check-records.ts';
import type { CoreContext } from './context.ts';
import { carryOut, closeHold, deliverHeld, dropHeld, markCaptured } from './card-holds.ts';
import { UUID } from './ids.ts';
import { notFound } from './errors.ts';
import {
  fulfill,
  heldAgainAt,
  hold,
  release,
  reverse,
  takeBack,
  whyNotCapture,
  type Order,
} from './fulfillment.ts';
import { stopAfterReports, takeRoom } from './loss-limit.ts';
import { postOrder, postRefundFailed } from './mails.ts';
import {
  chargeRefundFee,
  claimRefund,
  NOT_REFUNDING,
  undoRefund,
  restoreMistake,
  type RefundCause,
} from './refunds.ts';
import { recoveryService } from './recovery.ts';
import { stopRiskyGame } from './sellers.ts';
import { askFor, askToCloseCheckouts } from './errands.ts';
import { forgetAgain } from './saved-cards.ts';

const { itemReports, operatorAlerts, orders, providerEvents, users } = schema;

const HOUR_MS = 60 * 60 * 1000;
/** 取り消したわけごとの、返金するときのわけ。 */
const REFUND_CAUSES: Partial<Record<string, RefundCause>> = {
  ...{ unusable: 'broken', warned: 'warning', left: 'operator', by_operator: 'operator' },
};

/** 同じ支払いの通知を、1つずつ順番に処理するための番号。 */
const PAYMENT_LOCK = 7_304;
/** 返金の失敗の時刻が、依頼よりこれ以上前なら、前の依頼の失敗とみる。 */
const SAME_REQUEST_MS = 60_000;

export const RESULT_TYPES = [...(['payment.dispute_won', 'payment.dispute_lost'] as const)];
/** 支払いの通知より先に届いたら、支払いのあとでやり直す知らせ。 */
const REPLAYED_TYPES = [
  ...(['payment.disputed', 'payment.refund_failed'] as const),
  ...RESULT_TYPES,
];

/** 同じ故障を、続けて知らせない間隔。 */
const QUIET = { max: 1, seconds: 3 * 60 * 60 };

type Undone = { status: 'ignored' | 'needs_review'; reason: string };
type Outcome = { status: 'applied' | 'deferred' } | Undone;
export type WebhookResult = Outcome | { status: 'duplicate' };

const ignored = (reason: string): Undone => ({ status: 'ignored', reason });
const needsReview = (reason: string): Undone => ({ status: 'needs_review', reason });

export function paymentService(
  context: CoreContext,
  {
    postAlert,
    alsoTell,
  }: {
    postAlert: (alert: OperatorAlert, tx: Transaction) => Promise<void>;
    alsoTell: (alert: OperatorAlert) => Promise<void>;
  },
) {
  const { db, providers } = context;

  /**
   * 通知の控え、注文の状態、権利、抽選、台帳を、1つのトランザクションで書く。
   * 途中で失敗すれば何も残らないので、決済会社が送り直した通知で最初からやり直せる。
   */
  async function applyEvent(
    provider: string,
    event: PaymentEvent,
    decideOn: (tx: Transaction) => Promise<Outcome>,
  ): Promise<WebhookResult> {
    const alerts: OperatorAlert[] = [];
    const result = await db.transaction(async (tx): Promise<WebhookResult> => {
      await waitTurn(tx, event.paymentId);
      const inserted = await tx
        .insert(providerEvents)
        .values({
          provider,
          eventId: event.id,
          type: event.type,
          paymentId: event.paymentId,
          ...('orderId' in event
            ? { orderId: event.orderId, amount: event.amount, currency: event.currency }
            : {
                ...{ disputeId: event.disputeId ?? null, respondBy: event.respondBy ?? null },
                ...{ amount: event.amount ?? null, currency: event.currency ?? null },
              }),
          occurredAt: ('occurredAt' in event && event.occurredAt) || null,
          status: 'applied',
        })
        .onConflictDoNothing()
        .returning();
      if (inserted.length === 0) return { status: 'duplicate' };

      const outcome = await decideOn(tx);
      if (outcome.status !== 'applied') {
        await record(tx, provider, event.id, outcome);
      }
      alerts.push(...(await alertsFor(tx, provider, event, outcome)));
      if (event.type === 'payment.succeeded' && outcome.status === 'applied') {
        alerts.push(...(await replayEarly(tx, provider, event.paymentId)));
      }
      if (!('orderId' in event))
        alerts.push(...(await stopAfterReports(tx, context, provider, event)));
      // 送る予定も一緒に書く。書けなければ、送り直された通知で最初からやり直す。
      for (const alert of alerts) await postAlert(alert, tx);
      return outcome;
    });
    for (const alert of alerts) await alsoTell(alert);
    return result;
  }

  /** 支払いと申し立てが同時に届くと、互いの控えがまだ見えず、どちらも相手を見落とす。1つずつ順番に見る。 */
  const waitTurn = (tx: Transaction, paymentId: string) =>
    tx.execute(sql`select pg_advisory_xact_lock(${PAYMENT_LOCK}, hashtext(${paymentId}))`);

  /** この通知で、運営に知らせること。 */
  async function alertsFor(
    tx: Transaction,
    provider: string,
    event: PaymentEvent,
    outcome: Outcome,
  ): Promise<OperatorAlert[]> {
    const alerts: OperatorAlert[] = [];
    if (event.type === 'payment.fraud_warning' || event.type === 'payment.disputed') {
      const order = await tx.query.orders.findFirst({
        where: and(eq(orders.provider, provider), eq(orders.paymentId, event.paymentId)),
      });
      const alert = order && (await stopRiskyGame(tx, context, order.id));
      if (alert) alerts.push(alert);
    }
    if (event.type === 'payment.disputed' && !(await isDecided(tx, provider, event))) {
      const dispute = await disputeAlert(tx, provider, event, outcome);
      return dispute ? [...alerts, dispute] : alerts;
    }
    const doubt = await doubtOf(tx, provider, event, outcome);
    return doubt ? [...alerts, { kind: 'payment_review', ...doubt }] : alerts;
  }

  /** 支払いの通知より先に届いて、注文が分からなかった申し立て、その結果、返金の失敗を、届いた順にやり直す。 */
  async function replayEarly(
    tx: Transaction,
    provider: string,
    paymentId: string,
  ): Promise<OperatorAlert[]> {
    const early = await tx
      .select()
      .from(providerEvents)
      .where(
        and(
          ...[eq(providerEvents.provider, provider), eq(providerEvents.paymentId, paymentId)],
          or(
            and(
              eq(providerEvents.reason, 'unknown_payment'),
              inArray(providerEvents.type, REPLAYED_TYPES),
            ),
            // 引き落としを頼んだあとに届いた警告。注文は分かっているので、人に回さずに待たせてある。
            and(
              eq(providerEvents.type, 'payment.fraud_warning'),
              eq(providerEvents.status, 'deferred'),
            ),
          ),
        ),
      )
      .orderBy(asc(providerEvents.receivedAt), asc(providerEvents.eventId));
    const alerts: OperatorAlert[] = [];
    for (const { eventId: id, type, ...row } of early) {
      const event = {
        ...{ id, type: type as RiskEvent['type'], paymentId },
        ...{ disputeId: row.disputeId ?? undefined, respondBy: row.respondBy ?? undefined },
        ...{ amount: row.amount ?? undefined, currency: row.currency ?? undefined },
        occurredAt: row.occurredAt ?? undefined,
      };
      const outcome = await decideRisk(tx, provider, event);
      // 注文が分からないまま運営が確かめていても、もう一度見てもらう。
      await tx
        .update(providerEvents)
        .set({ reviewedAt: null })
        .where(and(eq(providerEvents.provider, provider), eq(providerEvents.eventId, id)));
      await record(tx, provider, id, outcome);
      alerts.push(...(await alertsFor(tx, provider, event, outcome)));
    }
    return alerts;
  }

  /** この支払いへの、結果がまだ届いていない申し立ての番号。番号のない通知なら null。 */
  async function openDisputes(
    tx: Transaction,
    provider: string,
    paymentId: string,
  ): Promise<(string | null)[]> {
    const results = alias(providerEvents, 'results');
    const open = await tx
      .select({ disputeId: providerEvents.disputeId })
      .from(providerEvents)
      .where(
        and(
          ...[eq(providerEvents.provider, provider), eq(providerEvents.paymentId, paymentId)],
          eq(providerEvents.type, 'payment.disputed'),
          notExists(
            tx
              .select({ id: results.eventId })
              .from(results)
              .where(
                and(
                  ...[eq(results.provider, provider), eq(results.paymentId, paymentId)],
                  sql`${results.disputeId} is not distinct from ${providerEvents.disputeId}`,
                  inArray(results.type, RESULT_TYPES),
                ),
              ),
          ),
        ),
      );
    return open.map(({ disputeId }) => disputeId);
  }

  /** 結果がもう届いている申し立てか。反論はできないので、期限も消しておく。 */
  async function isDecided(
    tx: Transaction,
    provider: string,
    { id, disputeId }: RiskEvent,
  ): Promise<boolean> {
    if (!disputeId) return false;
    const [result] = await tx
      .select({ id: providerEvents.eventId })
      .from(providerEvents)
      .where(
        and(
          ...[eq(providerEvents.provider, provider), eq(providerEvents.disputeId, disputeId)],
          inArray(providerEvents.type, RESULT_TYPES),
        ),
      )
      .limit(1);
    if (!result) return false;
    await tx
      .update(providerEvents)
      .set({ respondBy: null })
      .where(and(eq(providerEvents.provider, provider), eq(providerEvents.eventId, id)));
    return true;
  }

  /** 反論がまだ要る申し立てなら、期限と一緒に知らせる。重ねて届いた分と、もう終わった分は知らせない。 */
  async function disputeAlert(
    tx: Transaction,
    provider: string,
    { paymentId, respondBy }: RiskEvent,
    outcome: Outcome,
  ): Promise<OperatorAlert | null> {
    const order = await tx.query.orders.findFirst({
      where: and(eq(orders.provider, provider), eq(orders.paymentId, paymentId)),
    });
    const isOpen = outcome.status === 'applied' && order?.status === 'disputed';
    if (outcome.status !== 'needs_review' && !isOpen) return null;
    return {
      ...{ kind: 'disputed', orderId: order?.id ?? null },
      respondBy: respondBy?.toISOString() ?? null,
    };
  }

  /** 人が見ないと進まない支払いなら、そのわけと注文。 */
  async function doubtOf(
    tx: Transaction,
    provider: string,
    event: PaymentEvent,
    outcome: Outcome,
  ): Promise<{ reason: string; orderId: string | null } | null> {
    const isPayment = outcome.status === 'applied' && event.type === 'payment.succeeded';
    const isFailure = outcome.status === 'applied' && event.type === 'payment.refund_failed';
    if (outcome.status !== 'needs_review' && !isPayment && !isFailure) return null;
    // 二重の支払いには、注文に残したものと違う支払いの番号が付いている。
    const named =
      'orderId' in event
        ? await tx.query.orders.findFirst({ where: eq(orders.id, asOrderId(event.orderId)) })
        : null;
    // 1件の支払いで何品か買っていれば、印の付いた注文から選ぶ。
    const isOther = named && named.paymentId !== event.paymentId;
    const members = isOther ? [] : await ordersOf(tx, provider, event.paymentId);
    const order =
      members.find(({ status, reviewReason }) => status === 'paid' && reviewReason) ??
      named ??
      members[0];
    // 返金の通知が先に届いていれば、もう返金まで済んでいる。
    const mark = order?.status === 'paid' ? order.reviewReason : null;
    const applied = isFailure ? 'refund_failed' : mark;
    const reason = outcome.status === 'needs_review' ? outcome.reason : applied;
    if (!reason) return null;
    // 二重の支払いの返金の失敗は、元の支払いの控えから、注文の番号を付けてある。
    const row = await tx.query.providerEvents.findFirst({
      where: and(eq(providerEvents.provider, provider), eq(providerEvents.eventId, event.id)),
    });
    const first = reason === 'second_refund_failed' ? row?.orderId : null;
    return { reason, orderId: order?.id ?? first ?? null };
  }

  const record = (tx: Transaction, provider: string, eventId: string, outcome: Outcome) =>
    tx
      .update(providerEvents)
      .set({ status: outcome.status, reason: 'reason' in outcome ? outcome.reason : null })
      .where(and(eq(providerEvents.provider, provider), eq(providerEvents.eventId, eventId)));

  const eventsOf = (
    tx: Transaction,
    provider: string,
    paymentId: string,
    filter: Pick<typeof providerEvents.$inferSelect, 'type' | 'status'>,
  ) =>
    tx
      .select()
      .from(providerEvents)
      .where(
        and(
          ...[eq(providerEvents.provider, provider), eq(providerEvents.paymentId, paymentId)],
          ...[eq(providerEvents.type, filter.type), eq(providerEvents.status, filter.status)],
        ),
      );

  async function decideRisk(tx: Transaction, provider: string, event: RiskEvent): Promise<Outcome> {
    const outcome = await judgeRisk(tx, provider, event);
    await judgeCard(tx, provider, event);
    return outcome;
  }

  /** 申し立てを受けたカードを止めるか、また使えるようにする。注文が返金済みでも、通知がどの順番で届いても、同じ結果になる。 */
  async function judgeCard(
    tx: Transaction,
    provider: string,
    { type, paymentId }: RiskEvent,
  ): Promise<void> {
    if (type === 'payment.fraud_warning' || type === 'payment.refund_failed') return;
    const about = and(eq(orders.provider, provider), eq(orders.paymentId, paymentId));
    const order = await tx.query.orders.findFirst({ where: about });
    // 支払いより先に届いた分は、支払いのあとでやり直す。
    if (!order) return;
    const lost = and(
      ...[eq(providerEvents.provider, provider), eq(providerEvents.paymentId, paymentId)],
      eq(providerEvents.type, 'payment.dispute_lost'),
    );
    const isLost = (await tx.$count(providerEvents, lost)) > 0;
    const isOpen = (await openDisputes(tx, provider, paymentId)).length > 0;
    if (!isOpen && !isLost) return allowCard(tx, order.id);
    // 勝った知らせでは、新しく止めることはない。残りの申し立てに合わせて、止めておく長さだけを直す。
    if (type === 'payment.dispute_won') return keepCard(tx, order.id, { isOpen });
    await stopCard(tx, context, order, { isOpen });
  }

  /** 申し立てが片付いたので、売上と、届いていた「使えない」を元に戻す。 */
  async function resume(tx: Transaction, order: Order): Promise<void> {
    await release(tx, order);
    await renewAnswer(tx, order.id);
  }

  /** 申し立てとその結果。勝ち負けが先に届いても、最後は同じ状態になる。 */
  async function judgeRisk(tx: Transaction, provider: string, event: RiskEvent): Promise<Outcome> {
    const { type, id: eventId, paymentId, disputeId } = event;
    if (disputeId && type !== 'payment.disputed') {
      // 結果が出たので、もう反論できない。
      await tx
        .update(providerEvents)
        .set({ respondBy: null })
        .where(and(eq(providerEvents.provider, provider), eq(providerEvents.disputeId, disputeId)));
    }
    const [order] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.provider, provider), eq(orders.paymentId, paymentId)))
      .for('update');
    if (!order) {
      const isSecond =
        type === 'payment.refund_failed' && (await reopenSecond(tx, provider, event));
      return isSecond || needsReview('unknown_payment');
    }
    if (order.heldAt && !order.paidAt) {
      // まだ引き落としていない。締める前なら、品を取り消して枠を放す。
      const isRisk = type === 'payment.fraud_warning' || type === 'payment.disputed';
      const isDropped = isRisk && (await dropHeld(tx, order, 'warned'));
      // 引き落とした知らせが届いてから、もう一度見る。申し立ては、取り消した購入の分でも見落とさない。
      if (type !== 'payment.fraud_warning') return needsReview('unknown_payment');
      if (isDropped) return { status: 'applied' };
      return order.status === 'checking' ? { status: 'deferred' } : ignored('released');
    }
    const seen = async (type: RiskEvent['type']) =>
      (await eventsOf(tx, provider, paymentId, { type, status: 'applied' })).some(
        (e) => e.eventId !== eventId,
      );

    /** この申し立てに、もう負けているか。番号がなければ、同じ申し立てとみる。 */
    const isLostBefore = async () =>
      (await lostEvents(tx, provider, paymentId)).some(
        (e) => !disputeId || !e.disputeId || e.disputeId === disputeId,
      );

    switch (type) {
      case 'payment.fraud_warning':
        if (order.status !== 'paid') return ignored('already_handled');
        if (
          order.amount > context.autoRefundMax ||
          (!order.refundRequestedAt && (await hasDispute(tx, provider, paymentId)))
        ) {
          return needsReview('fraud_warning');
        }
        // 少額なら、申し立てになる前に返す。
        await claimRefund(tx, order, 'warning');
        return { status: 'applied' };

      case 'payment.disputed': {
        if (order.status === 'disputed') {
          // 番号が違えば、前の1件が片付く前に来た、別の申し立て。
          const opened = await eventsOf(tx, provider, paymentId, { type, status: 'applied' });
          const isOther = opened.some(
            (e) => e.eventId !== eventId && (e.disputeId ?? undefined) !== disputeId,
          );
          return isOther ? needsReview('second_dispute') : ignored('already_disputed');
        }
        if (order.status !== 'paid') {
          // 一部だけに負けたあとの、残りへの申し立て。
          if (order.returnedAmount !== null)
            return (await isLostBefore())
              ? ignored('already_refunded')
              : needsReview('second_dispute');
          return (await seen('payment.dispute_lost')) && (await isLostBefore())
            ? ignored('already_refunded')
            : needsReview('disputed_after_refund');
        }
        const before = await eventsOf(tx, provider, paymentId, { type, status: 'applied' });
        const past = before.filter((e) => e.eventId !== eventId);
        if (disputeId && past.some((e) => e.disputeId === disputeId))
          return ignored('already_released');
        // 番号がないと、前の1件と見分けられない。
        if (past.some((e) => !disputeId || !e.disputeId)) return needsReview('second_dispute');
        await hold(tx, order);
        const won = { type: 'payment.dispute_won', status: 'deferred' } as const;
        let isWon = false;
        for (const early of await eventsOf(tx, provider, paymentId, won)) {
          if (disputeId && early.disputeId && early.disputeId !== disputeId) continue;
          isWon = true;
          await record(tx, provider, early.eventId, { status: 'applied' });
        }
        // 返金したあとに勝ちが先に届き、その返金が失敗していることもある。結果が出そろっていれば、止めない。
        const open = isWon ? [] : await openDisputes(tx, provider, paymentId);
        if (open.length === 0) await resume(tx, order);
        return { status: 'applied' };
      }

      case 'payment.dispute_won':
        if (order.status === 'disputed') {
          // 別の申し立てがまだ続いていれば、それが片付くまで止めておく。
          const open = disputeId ? await openDisputes(tx, provider, paymentId) : [];
          const others = open.filter((id) => id !== null && id !== disputeId);
          if (others.length === 0) await resume(tx, order);
          return { status: 'applied' };
        }
        if (order.status !== 'paid') return ignored('already_refunded');
        return (await seen('payment.disputed'))
          ? ignored('already_released')
          : { status: 'deferred' };

      case 'payment.dispute_lost': {
        if (order.status === 'refunded') {
          if (order.refundMethod) return needsReview('returned_twice');
          if (order.returnedAmount === null) return ignored('already_refunded');
        }
        // 届いた額をそのまま足さず、負けた分の合計と比べる。同じ知らせが何度、どの順で届いても、引く額は変わらない。
        const more = (await lostOf(tx, provider, order)) - (order.returnedAmount ?? 0);
        if (more <= 0) return ignored('already_refunded');
        const lost = await takeBack(tx, order, { provider, eventId }, more);
        await restoreMistake(tx, order, { provider, eventId }, lost);
        await settleEarlyRest(tx, provider, order);
        // 負けた後の購入は、人が確かめるまで止めておく。
        await blockPurchases(tx, order);
        return { status: 'applied' };
      }

      case 'payment.refund_failed':
        return failRefund(tx, provider, order, event);
    }
  }

  /** 申し立てに負けた人の購入を、人が確かめるまで止める。 */
  async function blockPurchases(tx: Transaction, { userId }: Order): Promise<void> {
    await tx.update(users).set({ purchasesBlockedAt: new Date() }).where(eq(users.id, userId));
    askToCloseCheckouts();
  }

  /** この支払いへの申し立てに負けた知らせ。もう引いたかどうかや、届いた順によらず、全部。 */
  const lostEvents = (tx: Transaction, provider: string, paymentId: string) =>
    tx
      .select()
      .from(providerEvents)
      .where(
        and(
          ...[eq(providerEvents.provider, provider), eq(providerEvents.paymentId, paymentId)],
          eq(providerEvents.type, 'payment.dispute_lost'),
        ),
      );

  /** 申し立てに負けて買った人へ渡った額の合計。同じ申し立ては1回だけ数え、額が分からなければ全額とみる。 */
  async function lostOf(tx: Transaction, provider: string, order: Order): Promise<number> {
    if (!order.paymentId) return 0;
    const amounts = new Map<string | null, number>();
    for (const one of await lostEvents(tx, provider, order.paymentId)) {
      const { disputeId, amount, currency } = one;
      // 通貨が違えば額を比べられないので、全額とみる。
      const isKnown = currency === order.currency && amount !== null && amount > 0;
      amounts.set(
        disputeId,
        Math.max(amounts.get(disputeId) ?? 0, isKnown ? amount : order.amount),
      );
    }
    // 番号のない知らせは、番号のある分と同じ申し立てとみる。
    if (amounts.size > 1) amounts.delete(null);
    const total = [...amounts.values()].reduce((sum, amount) => sum + amount, 0);
    return Math.min(order.amount, total);
  }

  /**
   * 残りの返金と、その失敗が、負けた知らせより先に届いていた。額が合わずに人へ回してあるので、ここで片付ける。
   * 届かなかった返金を済んだことにしないように、失敗を先に見る。
   */
  async function settleEarlyRest(tx: Transaction, provider: string, before: Order) {
    const current = () => tx.query.orders.findFirst({ where: eq(orders.id, before.id) });
    const first = await current();
    if (!first?.paymentId || first.returnedAmount === null) return;
    const early = await tx
      .select()
      .from(providerEvents)
      .where(
        and(
          ...[eq(providerEvents.provider, provider), eq(providerEvents.paymentId, first.paymentId)],
          ...[eq(providerEvents.status, 'needs_review')],
          eq(providerEvents.amount, first.amount - first.returnedAmount),
          or(
            and(
              ...[
                eq(providerEvents.type, 'payment.refunded'),
                eq(providerEvents.orderId, first.id),
              ],
              eq(providerEvents.reason, 'amount_mismatch'),
              eq(providerEvents.currency, first.currency),
            ),
            and(
              eq(providerEvents.type, 'payment.refund_failed'),
              eq(providerEvents.reason, 'refund_failed_partly'),
            ),
          ),
        ),
      )
      .orderBy(
        sql`${providerEvents.type} = 'payment.refunded'`,
        ...[asc(providerEvents.occurredAt), asc(providerEvents.receivedAt)],
      );
    for (const { eventId: id, type, paymentId, amount, occurredAt } of early) {
      const order = await current();
      if (!order) return;
      const event = { id, paymentId, occurredAt: occurredAt ?? undefined };
      const outcome =
        type === 'payment.refunded'
          ? await applyRefund(tx, provider, order, event)
          : await failRefund(tx, provider, order, {
              ...{ ...event, type: 'payment.refund_failed', amount: amount ?? undefined },
            });
      await record(tx, provider, id, outcome);
    }
  }

  /** 済んだはずの返金が届かなかった。品と台帳を戻し、もう一度返金できるようにして、人が見る。 */
  async function failRefund(
    tx: Transaction,
    provider: string,
    order: Order,
    { id: eventId, paymentId, amount, occurredAt }: RiskEvent,
  ): Promise<Outcome> {
    const about = and(
      ...[eq(providerEvents.provider, provider), eq(providerEvents.paymentId, paymentId)],
    );
    if (order.refundMethod) {
      // 残りを返すように案内すると、二重に返してしまう。
      if (amount !== order.amount) return ignored('partly_refunded_otherwise');
      // 記録したあとで済んだと届いていた返金も、届かなかった。二重には返していない。
      if (occurredAt) {
        await tx
          .update(providerEvents)
          .set({ reviewedAt: new Date() })
          .where(
            and(
              ...[about, eq(providerEvents.type, 'payment.refunded')],
              ...[eq(providerEvents.reason, 'returned_twice'), isNull(providerEvents.reviewedAt)],
              lte(providerEvents.occurredAt, occurredAt),
            ),
          );
      }
      return ignored('refunded_otherwise');
    }
    const lost = await lostOf(tx, provider, order);
    if (order.status === 'refunded') {
      // 申し立てに負けた分は、返金とは別に、もう買った人へ渡っている。返金が先に済んでいても同じ。
      if (lost >= order.amount) return ignored('already_refunded');
      if (await isRefundedAfter(tx, provider, { paymentId, occurredAt })) {
        return ignored('refunded_again');
      }
    }
    // 一部だけに負けたあとでは、残りだけを返している。
    if (amount !== order.amount && amount !== order.amount - lost)
      return needsReview('refund_failed_partly');
    // 「使えない」から始まった返金は、その知らせに戻す。頼み直しても同じになりやすいので、自動では頼まない。
    const [asked] = await tx
      .update(itemReports)
      .set({ status: 'person', cause: 'refund_returned', automatic: false, settledAt: null })
      .where(and(eq(itemReports.orderId, order.id), eq(itemReports.status, 'refunded')))
      .returning();
    const isUndone = order.status === 'refunded' && order.returnedAmount === null;
    const waiting = order.refundSentAt ?? order.refundRequestedAt;
    // 通知の時刻は秒までで、時計もずれる。頼み直すのは次の日の回なので、1分までは同じ依頼とみる。
    const isOlder =
      !!occurredAt && !!waiting && occurredAt.getTime() < waiting.getTime() - SAME_REQUEST_MS;
    await tx
      .update(orders)
      .set({
        ...(isUndone ? { status: 'paid', refundedAt: null } : {}),
        // 頼み直したあとで届いた前の失敗では、いまの依頼の結果を待ち続ける。
        ...(isOlder ? {} : NOT_REFUNDING),
        payoutHeldAt: heldAgainAt(),
        ...(asked ? {} : { reviewReason: 'refund_failed', reviewedAt: null }),
      })
      .where(eq(orders.id, order.id));
    if (isUndone) {
      const ref = { provider, eventId };
      await undoRefund(tx, order, ref);
      if (lost > 0) {
        // 負けた分は買った人に渡ったままなので、その額だけを引き直す。品は戻さない。
        await restoreMistake(tx, order, ref, await takeBack(tx, order, ref, lost));
        await blockPurchases(tx, order);
        await postRefundFailed(tx, order.id, { eventId, isUsable: false, amount });
        await settleEarlyRest(tx, provider, order);
        return { status: 'applied' };
      }
      // 申し立てが続いていれば、結果が出るまで品を止める。前に止めたままの品は、ここで動かす。
      const open = await openDisputes(tx, provider, paymentId);
      await (open.length === 0 ? resume : hold)(tx, order);
      // 動かないと認めた品を、使えるとは書かない。
      const isUsable = open.length === 0 && order.refundCause !== 'broken';
      await postRefundFailed(tx, order.id, { eventId, isUsable });
    }
    return { status: 'applied' };
  }

  /** 申し立てが一度でも来た支払いか。勝ち負けがカード会社で決まるので、警告だけでは返金しない。 */
  const hasDispute = async (tx: Transaction, provider: string, paymentId: string) =>
    (await tx.$count(
      providerEvents,
      and(
        ...[eq(providerEvents.provider, provider), eq(providerEvents.paymentId, paymentId)],
        inArray(providerEvents.type, ['payment.disputed', ...RESULT_TYPES]),
      ),
    )) > 0;

  /** 失敗の通知が遅れて届き、そのあとの返金がもう済んでいるか。額の合わない返金は数えない。 */
  async function isRefundedAfter(
    tx: Transaction,
    provider: string,
    { paymentId, occurredAt }: Pick<RiskEvent, 'paymentId' | 'occurredAt'>,
  ): Promise<boolean> {
    if (!occurredAt) return false;
    const later = await tx.$count(
      providerEvents,
      and(
        ...[eq(providerEvents.provider, provider), eq(providerEvents.paymentId, paymentId)],
        ...[eq(providerEvents.type, 'payment.refunded'), ne(providerEvents.status, 'needs_review')],
        gt(providerEvents.occurredAt, occurredAt),
      ),
    );
    return later > 0;
  }

  /** 二重に払われた分の返金が届かなかった。元の注文の番号を付けて、もう一度見てもらう。 */
  async function reopenSecond(
    tx: Transaction,
    provider: string,
    event: RiskEvent,
  ): Promise<Outcome | null> {
    const [second] = await tx
      .select({ orderId: providerEvents.orderId })
      .from(providerEvents)
      .where(
        and(
          ...[eq(providerEvents.provider, provider), eq(providerEvents.paymentId, event.paymentId)],
          eq(providerEvents.reason, 'second_payment'),
        ),
      )
      .limit(1);
    if (!second) return null;
    if (await isRefundedAfter(tx, provider, event)) return ignored('refunded_again');
    await tx
      .update(providerEvents)
      .set({ orderId: second.orderId })
      .where(and(eq(providerEvents.provider, provider), eq(providerEvents.eventId, event.id)));
    return needsReview('second_refund_failed');
  }

  /**
   * カードの枠を押さえただけの支払いを、売ってよければ品を渡し、引き落とすか放すかを、決済会社に頼む。
   * 控えより先に頼むので、頼めなければ通知も失敗し、決済会社がもう一度送ってくる。台帳には、引き落とした知らせが届いてから書く。
   */
  async function settleAuthorization(
    provider: PaymentProvider,
    event: AuthorizedEvent,
  ): Promise<WebhookResult> {
    const { name } = provider;
    const { id, paymentId, orderId } = event;
    const done = and(eq(providerEvents.provider, name), eq(providerEvents.eventId, id));
    if ((await db.$count(providerEvents, done)) > 0) return { status: 'duplicate' };
    /** 控える。引き落とさずに終えたら、注文も閉じて、買う人の画面にわけを出せるようにする。 */
    const note = (outcome: Outcome, refusedReason?: Order['refusedReason']) =>
      applyEvent(name, event, async (tx) => {
        if (refusedReason) {
          await tx
            .update(orders)
            .set({ status: 'canceled', refusedReason, checkoutExpiresAt: null })
            .where(
              and(
                eq(orders.id, asOrderId(orderId)),
                // 同じ知らせを別の処理が先に通し、品を渡していたら、そちらが最後まで片付ける。
                ...[isNull(orders.paidAt), isNull(orders.heldAt)],
              ),
            );
          if (event.customer) askFor('saved_cards');
        }
        return outcome;
      });
    const decided = await db.transaction(async (tx) => {
      await waitTurn(tx, paymentId);
      return judge(tx, name, event);
    });
    const { refused, holdId, alerts = [], ...outcome } = decided;
    for (const alert of alerts) await alsoTell(alert);
    // 品を渡した枠は、締めたときに決めた額のとおりに片付ける。まだ締めていなければ、何も頼まない。
    if (holdId) {
      const result = await carryOut(context, provider, holdId);
      return note(result === 'expired' ? ignored('expired') : outcome);
    }
    if (outcome.status === 'applied') return note(outcome);
    // 前の回で引き落とせていて、その返事だけが届かなかった。引き落とした知らせを待つ。
    if (!(await provider.cancelAuthorization(paymentId))) return note({ status: 'applied' });
    return note(outcome, refused);
  }

  /**
   * 売ってよければ、品を渡して applied を返す。holdId は、品を渡した枠。
   * refused は、買う人に伝えるわけ。放せたと分かるまでは、注文に書かない。
   */
  async function judge(
    tx: Transaction,
    provider: string,
    event: AuthorizedEvent,
  ): Promise<
    Outcome & { holdId?: string; refused?: Order['refusedReason']; alerts?: OperatorAlert[] }
  > {
    const order = await findPaid(tx, provider, event);
    if ('reason' in order) return order;
    if (order.paidAt || order.heldAt) {
      if (order.paymentId !== event.paymentId) return ignored('second_payment');
      if (order.paidAt || !order.holdId) return { status: 'applied' };
      // 前の回で品を渡してある。続きから頼む。
      const isCanceled = order.status !== 'checking';
      const outcome: Outcome = isCanceled
        ? ignored(order.refusedReason ?? 'released')
        : { status: 'applied' };
      return { ...outcome, holdId: order.holdId };
    }
    const { cardCountry: country, cardId, authentication = null, customer = null } = event;
    // 画面がすぐ閉じられて「済んだ」の印が届いていなくても、続きを見失わないようにする。
    const submittedAt = order.submittedAt ?? new Date();
    await tx
      .update(orders)
      .set({
        ...{ cardCountry: country, cardMark: cardMark(context, provider, cardId), submittedAt },
        authentication,
        newCustomer: order.cardUse === 'offer' ? customer : null,
      })
      .where(eq(orders.id, order.id));
    await forgetAgain(tx, order, { customer, provider });
    const marks = cardId === null ? null : cardMarks(context, provider, cardId);
    const refused = await whyNotCapture(tx, context, order, {
      ...{ country, marks, authentication },
    });
    if (refused === 'card_later') {
      await askWhichCards(tx, context);
      await tellUnread(tx);
    }
    if (refused) return { ...ignored(refused), refused };
    const room = await takeRoom(tx, context, order);
    for (const alert of room.alerts) await postAlert(alert, tx);
    const { alerts, refused: full } = room;
    if (full) return { ...ignored(full), refused: full, alerts };
    const holdId = await deliverHeld(tx, context, order, {
      ...{ provider, paymentId: event.paymentId, holdUntil: event.holdUntil ?? null },
    });
    // 中身を確かめるなら、品が使えると分かってから締める。
    if (context.checks) askFor('checks');
    else await closeHold(tx, holdId);
    return { status: 'applied', holdId, alerts };
  }

  /** 見分けられないカードがあって断ったことを、運営に知らせる。買う人が続けて来ても、1時間に1回まで。 */
  async function tellUnread(tx: Transaction): Promise<void> {
    const isTold = and(
      sql`${operatorAlerts.alert} ->> 'kind' = 'cards_unread'`,
      gt(operatorAlerts.createdAt, new Date(Date.now() - HOUR_MS)),
    );
    if ((await tx.$count(operatorAlerts, isTold)) > 0) return;
    const unread = await findUnread(tx, context);
    if (unread.count > 0) await postAlert({ kind: 'cards_unread', ...unread }, tx);
  }

  /** 通知の注文を押さえる。見つからないか、額などが違えば、人が見る。 */
  async function findPaid(
    tx: Transaction,
    provider: string,
    {
      type,
      orderId,
      amount,
      currency,
      paymentId,
    }: Pick<SettlementEvent, 'orderId' | 'amount' | 'currency' | 'paymentId'> & {
      type: PaymentEvent['type'];
    },
  ): Promise<Order | Undone> {
    const [order] = await tx
      .select()
      .from(orders)
      .where(eq(orders.id, asOrderId(orderId)))
      .for('update');
    if (!order) return needsReview('unknown_order');
    if (order.provider !== provider) return needsReview('provider_mismatch');
    /** 二重に払われた別の支払いではなく、この注文の支払いの返金か。 */
    const isOwn = type === 'payment.refunded' && order.paymentId === paymentId;
    // 一部だけの申し立てに負けたあとは、残りだけを返せる。
    const isRest =
      isOwn && order.returnedAmount !== null && amount === order.amount - order.returnedAmount;
    // 残りも返し終えたあとで、その返金の知らせがもう一度届くことがある。
    const isRestAgain =
      isOwn &&
      order.status === 'refunded' &&
      order.refundMethod === null &&
      order.returnedAmount === null &&
      amount === order.amount - (await lostOf(tx, provider, order));
    const isSame =
      (amount === order.amount || isRest || isRestAgain) && currency === order.currency;
    return isSame ? order : needsReview('amount_mismatch');
  }

  async function decide(
    tx: Transaction,
    provider: string,
    event: SettlementEvent,
  ): Promise<Outcome> {
    const members = await ordersOf(tx, provider, event.paymentId);
    if (members.length > 1 && event.type === 'payment.succeeded')
      return applySharedPayment(tx, provider, members, event);
    const order = await findPaid(tx, provider, event);
    if ('reason' in order) {
      const isHarmless = event.type === 'payment.failed' && order.reason === 'amount_mismatch';
      return isHarmless ? ignored('payment_failed') : order;
    }
    if (event.type === 'payment.failed') return ignored('payment_failed');
    return event.type === 'payment.succeeded'
      ? applyPayment(tx, provider, order, event)
      : applyRefund(tx, provider, order, event);
  }

  async function applyPayment(
    tx: Transaction,
    provider: string,
    order: Order,
    event: SettlementEvent,
  ): Promise<Outcome> {
    if (order.paidAt) {
      return order.paymentId === event.paymentId
        ? ignored('already_paid')
        : needsReview('second_payment');
    }

    // 枠を押さえてある間に、別の支払いが引き落とされた。
    if (order.heldAt && order.paymentId !== event.paymentId) return needsReview('second_payment');
    const paid = await settlePaid(tx, provider, order, event);
    if (order.holdId) await markCaptured(tx, order.holdId, event.amount);
    await applyDeferredRefund(tx, provider, paid);
    return { status: 'applied' };
  }

  /** お金を受け取った注文を、支払い済みにする。 */
  async function settlePaid(
    tx: Transaction,
    provider: string,
    order: Order,
    { id: eventId, paymentId }: SettlementEvent,
  ): Promise<Order> {
    const paid = await fulfill(tx, context, order, { provider, eventId, paymentId });
    await postOrder(tx, 'receipt', order.id);
    if (order.newCustomer) askFor('saved_cards');
    // 取り消したのに、もう引き落とされていた。期限が切れたはずの分は、人が見る。
    const cause = order.status === 'canceled' && REFUND_CAUSES[order.refusedReason ?? ''];
    if (order.heldAt && cause) await claimRefund(tx, paid, cause);
    return paid;
  }

  /** その支払いに付いた注文を、番号の順に押さえる。 */
  const ordersOf = (tx: Transaction, provider: string, paymentId: string) =>
    tx
      .select()
      .from(orders)
      .where(and(eq(orders.provider, provider), eq(orders.paymentId, paymentId)))
      .orderBy(asc(orders.id))
      .for('update');

  /** 1件の支払いで買った、何件かの注文。枠を締めたときに残っていた注文の合計と、1円も違わないときだけ受け取る。 */
  async function applySharedPayment(
    tx: Transaction,
    provider: string,
    members: Order[],
    event: SettlementEvent,
  ): Promise<Outcome> {
    const { orderId, amount, currency } = event;
    const holdId = members[0]?.holdId;
    if (!holdId || holdId !== orderId || members.some((one) => one.holdId !== holdId))
      return needsReview('unknown_order');
    const paid = members.filter(({ paidAt }) => paidAt);
    // 期限が切れたとみて取り消したあとで、引き落とされていたと分かることがある。
    const unpaid = [
      members.filter(({ status }) => status === 'checking'),
      members.filter(({ refusedReason }) => refusedReason === 'expired'),
      members,
    ];
    const sold = (paid.length > 0 ? [paid] : unpaid).find(
      (list) => list.length > 0 && amountOf(list) === amount,
    );
    if (!sold || sold.some((order) => order.currency !== currency))
      return needsReview('amount_mismatch');
    if (paid.length > 0) return ignored('already_paid');
    for (const order of sold) await settlePaid(tx, provider, order, event);
    await markCaptured(tx, holdId, amount);
    return { status: 'applied' };
  }

  async function applyRefund(
    tx: Transaction,
    provider: string,
    order: Order,
    event: Pick<SettlementEvent, 'id' | 'paymentId' | 'occurredAt'>,
  ): Promise<Outcome> {
    // 通知の順番は保証されない。支払いの通知が届いたときに、続けて処理する。
    if (!order.paidAt) return { status: 'deferred' };
    if (order.paymentId !== event.paymentId) {
      if (await hasFailed(tx, provider, event)) return ignored('refund_failed');
      return (await settleSecondPayment(tx, provider, order, event.paymentId))
        ? ignored('second_payment_refunded')
        : needsReview('unknown_payment');
    }
    const isOver = order.status === 'refunded';
    if (isOver && !order.refundMethod && order.returnedAmount === null)
      return ignored('already_refunded');
    if (await hasFailed(tx, provider, event)) return ignored('refund_failed');
    if (order.returnedAmount !== null) {
      // 一部だけの申し立てに負けたあとで、運営が残りも返した。
      const ref = { provider, eventId: event.id };
      const rest = await takeBack(tx, order, ref);
      if (order.refundCause === 'mistake') await restoreMistake(tx, order, ref, rest);
      else await chargeRefundFee(tx, context, order, ref);
      await postOrder(tx, 'refund', order.id, rest);
      return { status: 'applied' };
    }
    // ほかの方法で返したあとで、決済会社からの返金も済んだ。
    if (isOver) return needsReview('returned_twice');

    await reverse(tx, order, { provider, eventId: event.id });
    await chargeRefundFee(tx, context, order, { provider, eventId: event.id });
    await postOrder(tx, 'refund', order.id);
    return { status: 'applied' };
  }

  /** この返金は、もう失敗したと分かっているか。失敗の通知のほうが先に届くことがある。 */
  async function hasFailed(
    tx: Transaction,
    provider: string,
    { paymentId, occurredAt }: Pick<SettlementEvent, 'paymentId' | 'occurredAt'>,
  ): Promise<boolean> {
    if (!occurredAt) return false;
    const failures = await tx.$count(
      providerEvents,
      and(
        ...[eq(providerEvents.provider, provider), eq(providerEvents.paymentId, paymentId)],
        eq(providerEvents.type, 'payment.refund_failed'),
        or(
          eq(providerEvents.status, 'applied'),
          inArray(providerEvents.reason, ['second_refund_failed', 'refunded_otherwise']),
        ),
        gte(providerEvents.occurredAt, occurredAt),
      ),
    );
    return failures > 0;
  }

  /** 二重に払われた分だけを返した。台帳には載せていない支払いなので、確認待ちを片付けて終わる。 */
  async function settleSecondPayment(
    tx: Transaction,
    provider: string,
    order: Order,
    paymentId: string,
  ): Promise<boolean> {
    const settled = await tx
      .update(providerEvents)
      .set({ reviewedAt: new Date() })
      .where(
        and(
          ...[eq(providerEvents.provider, provider), eq(providerEvents.paymentId, paymentId)],
          ...[eq(providerEvents.orderId, order.id)],
          inArray(providerEvents.reason, ['second_payment', 'second_refund_failed']),
        ),
      )
      .returning();
    return settled.length > 0;
  }

  async function applyDeferredRefund(tx: Transaction, provider: string, order: Order) {
    const deferred = await tx
      .select()
      .from(providerEvents)
      .where(
        and(
          eq(providerEvents.provider, provider),
          eq(providerEvents.orderId, order.id),
          eq(providerEvents.status, 'deferred'),
        ),
      )
      .orderBy(asc(providerEvents.receivedAt), asc(providerEvents.eventId));
    let current = order;
    for (const { eventId, paymentId, occurredAt } of deferred) {
      const outcome = await applyRefund(tx, provider, current, {
        ...{ id: eventId, paymentId, occurredAt: occurredAt ?? undefined },
      });
      await record(tx, provider, eventId, outcome);
      if (outcome.status === 'applied') current = { ...current, status: 'refunded' };
    }
  }

  /** 通知を1つ処理する。届いたものも、こちらから取り直したものも、同じ道を通す。 */
  async function accept(provider: PaymentProvider, event: PaymentEvent): Promise<WebhookResult> {
    const { name } = provider;
    if (event.type === 'payment.authorized') return settleAuthorization(provider, event);
    return applyEvent(name, event, (tx) =>
      'orderId' in event ? decide(tx, name, event) : decideRisk(tx, name, event),
    );
  }

  /** 通知の故障を知らせる。続いている間は、数時間に1回にする。 */
  async function reportTrouble(
    kind: 'webhook_failed' | 'payout_webhook_failed' | 'recovery_failed',
    provider: string,
  ) {
    const alert: OperatorAlert = { kind, provider };
    // 知らせを書けなければ、回数にも数えない。
    const isNew = await db.transaction(async (tx) => {
      if (!(await takeLimit(tx, `alert:${kind}:${provider}`, QUIET))) return false;
      await postAlert(alert, tx);
      return true;
    });
    if (isNew) await alsoTell(alert);
  }

  return {
    ...recoveryService(context, { accept, postAlert, alsoTell, reportTrouble }),

    /** 決済会社からの通知を1つ片付ける。署名は確かめてあるものを渡す。 */
    applyPaymentEvent: (name: string, event: PaymentEvent): Promise<WebhookResult> => {
      const provider = providers.find((p) => p.name === name);
      if (!provider) throw notFound('決済手段');
      return accept(provider, event);
    },
    reportTrouble,
  };
}

const amountOf = (list: Order[]) => list.reduce((sum, { amount }) => sum + amount, 0);

/** 決済会社から来る番号は、UUID とは限らない。 */
const asOrderId = (id: string) => (UUID.test(id) ? id : '00000000-0000-0000-0000-000000000000');

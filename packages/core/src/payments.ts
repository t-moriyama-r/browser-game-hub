import { and, asc, eq } from 'drizzle-orm';
import { schema, type Transaction } from '@game-api/db';
import { InvalidSignatureError, type PaymentEvent, type WebhookInput } from '@game-api/payments';
import type { CoreContext } from './context.ts';
import { ServiceError, notFound } from './errors.ts';
import { fulfill, reverse, type Order } from './fulfillment.ts';

const { orders, providerEvents } = schema;

type Outcome =
  { status: 'applied' | 'deferred' } | { status: 'ignored' | 'needs_review'; reason: string };
export type WebhookResult = Outcome | { status: 'duplicate' };

const ignored = (reason: string): Outcome => ({ status: 'ignored', reason });
const needsReview = (reason: string): Outcome => ({ status: 'needs_review', reason });

export function paymentService(context: CoreContext) {
  const { db, providers } = context;

  /**
   * 通知の控え、注文の状態、権利、抽選、台帳を、1つのトランザクションで書く。
   * 途中で失敗すれば何も残らないので、決済会社が送り直した通知で最初からやり直せる。
   */
  function applyEvent(provider: string, event: PaymentEvent): Promise<WebhookResult> {
    return db.transaction(async (tx) => {
      const inserted = await tx
        .insert(providerEvents)
        .values({
          provider,
          eventId: event.id,
          type: event.type,
          orderId: event.orderId,
          paymentId: event.paymentId,
          amount: event.amount,
          currency: event.currency,
          status: 'applied',
        })
        .onConflictDoNothing()
        .returning();
      if (inserted.length === 0) return { status: 'duplicate' };

      const outcome = await decide(tx, provider, event);
      if (outcome.status !== 'applied') {
        await tx
          .update(providerEvents)
          .set({ status: outcome.status, reason: 'reason' in outcome ? outcome.reason : null })
          .where(and(eq(providerEvents.provider, provider), eq(providerEvents.eventId, event.id)));
      }
      return outcome;
    });
  }

  async function decide(tx: Transaction, provider: string, event: PaymentEvent): Promise<Outcome> {
    // 決済会社から来る番号は、UUID とは限らない。
    const [order] = await tx
      .select()
      .from(orders)
      .where(eq(orders.id, UUID.test(event.orderId) ? event.orderId : NIL_UUID))
      .for('update');
    if (!order) return needsReview('unknown_order');
    if (order.provider !== provider) return needsReview('provider_mismatch');
    if (event.type === 'payment.failed') return ignored('payment_failed');
    if (event.amount !== order.amount || event.currency !== order.currency) {
      return needsReview('amount_mismatch');
    }
    return event.type === 'payment.succeeded'
      ? applyPayment(tx, provider, order, event)
      : applyRefund(tx, provider, order, event);
  }

  async function applyPayment(
    tx: Transaction,
    provider: string,
    order: Order,
    event: PaymentEvent,
  ): Promise<Outcome> {
    if (order.status === 'paid' || order.status === 'refunded') {
      return order.paymentId === event.paymentId
        ? ignored('already_paid')
        : needsReview('second_payment');
    }

    const { id: eventId, paymentId } = event;
    const paid = await fulfill(tx, context, order, { provider, eventId, paymentId });
    await applyDeferredRefund(tx, provider, paid);
    return { status: 'applied' };
  }

  async function applyRefund(
    tx: Transaction,
    provider: string,
    order: Order,
    event: Pick<PaymentEvent, 'id' | 'paymentId'>,
  ): Promise<Outcome> {
    if (order.status === 'refunded') return ignored('already_refunded');
    // 通知の順番は保証されない。支払いの通知が届いたときに、続けて処理する。
    if (order.status !== 'paid') return { status: 'deferred' };
    if (order.paymentId !== event.paymentId) return needsReview('unknown_payment');

    await reverse(tx, context, order, { provider, eventId: event.id });
    return { status: 'applied' };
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
    for (const { eventId, paymentId } of deferred) {
      const outcome = await applyRefund(tx, provider, current, { id: eventId, paymentId });
      await tx
        .update(providerEvents)
        .set({ status: outcome.status, reason: 'reason' in outcome ? outcome.reason : null })
        .where(and(eq(providerEvents.provider, provider), eq(providerEvents.eventId, eventId)));
      if (outcome.status === 'applied') current = { ...current, status: 'refunded' };
    }
  }

  return {
    /** 決済会社からの通知を受ける。例外を投げたときは、決済会社に送り直してもらう。 */
    async handleWebhook(providerName: string, input: WebhookInput): Promise<WebhookResult> {
      const provider = providers.find((p) => p.name === providerName);
      if (!provider) throw notFound('決済手段');
      let event: PaymentEvent | null;
      try {
        event = await provider.parseEvent(input);
      } catch (error) {
        if (error instanceof InvalidSignatureError) {
          throw new ServiceError('invalid_signature', '通知の署名が正しくありません');
        }
        throw error;
      }
      return event ? applyEvent(provider.name, event) : ignored('unrelated');
    },
  };
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

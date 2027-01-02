import { and, eq, inArray, notExists, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { schema, type Transaction } from '@game-api/db';
import type { Order } from './fulfillment.ts';

const { providerEvents } = schema;

/** 決済会社から届いた知らせの控えと、それを片付けた結果。 */
export type Undone = { status: 'ignored' | 'needs_review'; reason: string };
export type Outcome = { status: 'applied' | 'deferred' } | Undone;

export const ignored = (reason: string): Undone => ({ status: 'ignored', reason });
export const needsReview = (reason: string): Undone => ({ status: 'needs_review', reason });

export const RESULT_TYPES = [...(['payment.dispute_won', 'payment.dispute_lost'] as const)];

/** この支払いの知らせ。 */
export const aboutPayment = (provider: string, paymentId: string) =>
  and(eq(providerEvents.provider, provider), eq(providerEvents.paymentId, paymentId));

export const recordOutcome = (
  tx: Transaction,
  provider: string,
  eventId: string,
  outcome: Outcome,
) =>
  tx
    .update(providerEvents)
    .set({ status: outcome.status, reason: 'reason' in outcome ? outcome.reason : null })
    .where(and(eq(providerEvents.provider, provider), eq(providerEvents.eventId, eventId)));

/** この支払いへの、結果がまだ届いていない申し立ての番号。番号のない通知なら null。 */
export async function openDisputes(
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
        aboutPayment(provider, paymentId),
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

/** この支払いへの申し立てに負けた知らせ。もう引いたかどうかや、届いた順によらず、全部。 */
export const lostEvents = (tx: Transaction, provider: string, paymentId: string) =>
  tx
    .select()
    .from(providerEvents)
    .where(and(aboutPayment(provider, paymentId), eq(providerEvents.type, 'payment.dispute_lost')));

/**
 * 申し立てに負けて買った人へ渡った額の合計。同じ申し立ては1回だけ数え、額が分からなければ全額とみる。
 * paid は、その支払いで受け取った額。
 */
export async function lostOf(
  tx: Transaction,
  provider: string,
  paid: Pick<Order, 'paymentId' | 'amount' | 'currency'>,
): Promise<number> {
  if (!paid.paymentId) return 0;
  const amounts = new Map<string | null, number>();
  for (const one of await lostEvents(tx, provider, paid.paymentId)) {
    const { disputeId, amount, currency } = one;
    // 通貨が違えば額を比べられないので、全額とみる。
    const isKnown = currency === paid.currency && amount !== null && amount > 0;
    amounts.set(disputeId, Math.max(amounts.get(disputeId) ?? 0, isKnown ? amount : paid.amount));
  }
  // 番号のない知らせは、番号のある分と同じ申し立てとみる。
  if (amounts.size > 1) amounts.delete(null);
  const total = [...amounts.values()].reduce((sum, amount) => sum + amount, 0);
  return Math.min(paid.amount, total);
}

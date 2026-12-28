import { and, eq, isNull } from 'drizzle-orm';
import { schema, type Transaction } from '@game-api/db';
import { checkAfterPurchase } from './check-queue.ts';
import { addLot, restore, revokeLot, spend } from './coins.ts';
import type { CoinSettings, CoreContext } from './context.ts';
import { one } from './errors.ts';
import { draw } from './gacha.ts';
import { accounts, post, type EventRef } from './ledger.ts';
import { ownsUnlock } from './unlocks.ts';

const { coinLots, itemGrants, orders, players, productVersions } = schema;

export type Order = typeof orders.$inferSelect;

/**
 * 支払いが済んだ注文を、品物に替える。都度払いの通知と、コインでの支払いの両方がここを通る。
 * 状態、コイン、権利、抽選、台帳を呼び出し側の1つのトランザクションで書くので、一部だけが残ることはない。
 * 注文の行は、呼び出し側がロックしておくこと。
 */
export async function fulfill(
  tx: Transaction,
  context: CoreContext,
  order: Order,
  payment: (EventRef & { paymentId: string }) | null,
): Promise<Order> {
  const canceled = order.status === 'canceled' ? ('paid_after_cancel' as const) : null;
  const paid = async (reviewReason: Order['reviewReason']) =>
    one(
      await tx
        .update(orders)
        .set({
          ...{ status: 'paid', paidAt: new Date(), paymentId: payment?.paymentId ?? null },
          reviewReason,
        })
        .where(eq(orders.id, order.id))
        .returning(),
    );
  const event = payment && { provider: payment.provider, eventId: payment.eventId };
  const transaction = { kind: 'sale' as const, order, event };
  // テスト購入の都度払いでは、受け取るお金がない。
  const received =
    order.payWith === 'direct'
      ? new Map(event ? [[accounts.provider(event.provider), order.amount]] : [])
      : null;

  if (order.kind === 'coins') {
    const settings = requireSettings(context);
    const updated = await paid(canceled);
    const amounts = await addLot(tx, settings, order);
    await post(tx, transaction, new Map([...(received ?? []), ...amounts]));
    return updated;
  }

  const { playerId, gameId, definition } = await productOf(tx, order);
  const from = received ?? (await spend(tx, requireSettings(context), order, gameId));
  // 受け取ったお金は必ず品物に替える。そのうえで、返金が要りそうなものに印を付ける。
  const owned = await ownsUnlock(tx, playerId, definition);
  const updated = await paid(canceled ?? (owned ? 'already_owned' : null));
  const granted =
    definition.kind === 'gacha'
      ? await draw(tx, order, definition.odds, context.random)
      : definition.grants;
  await tx.insert(itemGrants).values(
    granted.map(({ itemId, quantity }) => ({
      ...{ playerId, itemId, orderId: order.id, quantity, remaining: quantity },
    })),
  );
  await post(tx, transaction, new Map([...from, [accounts.game(gameId), -order.amount]]));
  await checkAfterPurchase(tx, context, updated);
  return updated;
}

/** 支払い済みの注文を取り消し、付けたものを戻す。注文の行は、呼び出し側がロックしておくこと。 */
export async function reverse(
  tx: Transaction,
  context: CoreContext,
  order: Order,
  event: EventRef | null,
): Promise<void> {
  const refunded = { status: 'refunded', refundedAt: new Date() } as const;
  const transaction = { kind: 'refund' as const, order, event };
  const returned =
    order.payWith === 'direct'
      ? new Map(event ? [[accounts.provider(event.provider), -order.amount]] : [])
      : null;

  if (order.kind === 'coins') {
    const { amounts, used } = await revokeLot(tx, order);
    const reviewReason = used ? 'refunded_coins_were_used' : order.reviewReason;
    await tx
      .update(orders)
      .set({ ...refunded, reviewReason })
      .where(eq(orders.id, order.id));
    await post(tx, transaction, new Map([...(returned ?? []), ...amounts]));
    return;
  }

  const { gameId } = await productOf(tx, order);
  await tx.update(orders).set(refunded).where(eq(orders.id, order.id));
  await tx
    .update(itemGrants)
    .set({ revokedAt: new Date() })
    .where(and(eq(itemGrants.orderId, order.id), isNull(itemGrants.revokedAt)));
  const amounts = returned
    ? new Map([...returned, [accounts.game(gameId), order.amount]])
    : await restore(tx, requireSettings(context), order, gameId);
  await post(tx, transaction, amounts);
}

/** 申し立ての結果が出るまで、付けた品と残りのコインを止める。お金の記録は、まだ動かさない。 */
export const hold = (tx: Transaction, order: Order) =>
  setSuspended(tx, order, { status: 'disputed', suspendedAt: new Date() });

/** 申し立てが退けられた。止めたものを、使った数も期限も元のまま戻す。 */
export const release = (tx: Transaction, order: Order) =>
  setSuspended(tx, order, { status: 'paid', suspendedAt: null });

async function setSuspended(
  tx: Transaction,
  order: Order,
  { status, suspendedAt }: { status: 'paid' | 'disputed'; suspendedAt: Date | null },
): Promise<void> {
  await tx.update(orders).set({ status }).where(eq(orders.id, order.id));
  await tx.update(itemGrants).set({ suspendedAt }).where(eq(itemGrants.orderId, order.id));
  await tx.update(coinLots).set({ suspendedAt }).where(eq(coinLots.orderId, order.id));
}

async function productOf(tx: Transaction, order: Order) {
  const [row] = await tx
    .select({
      playerId: players.id,
      gameId: players.gameId,
      definition: productVersions.definition,
    })
    .from(orders)
    .innerJoin(players, eq(players.id, orders.playerId))
    .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
    .where(eq(orders.id, order.id));
  if (!row) throw new Error(`order ${order.id} has no product`);
  return row;
}

function requireSettings({ coins }: CoreContext): CoinSettings {
  if (!coins) throw new Error('coins are not configured, but a coin order exists');
  return coins;
}

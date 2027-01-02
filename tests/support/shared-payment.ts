import { randomInt } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import type { OperatorAlert } from '@game-api/core';
import { schema } from '@game-api/db';
import type { CoreContext } from '../../packages/core/src/context.ts';
import { closeHold, deliverHeld, deliverInto } from '../../packages/core/src/card-holds.ts';
import { payoutRules, temporaryHarness } from './harness.ts';

const { cardHolds, orders } = schema;
const cost = { fixed: 0, percent: 0 };
export const terms = { JP: { minimum: 1, cost }, other: { minimum: 1, cost } };
const sellerRules = { monthlySalesSteps: [], stopSalesAfterReports: 2 };
export const FEB = new Date('2026-02-28T03:00:00Z');
export const JAN = new Date('2026-01-10T03:00:00Z');
export const products = {
  a: { name: '品A', price: 50 },
  b: { name: '品B', price: 100 },
  c: { name: '品C', price: 200 },
};

type Harness = Pick<Awaited<ReturnType<typeof temporaryHarness>>, 'core' | 'db' | 'order' | 'pay'>;
type Player = Parameters<Harness['order']>[0];

/**
 * 1件の支払いで、何品か買う。枠を1つ押さえて品を渡し、まとめて引き落とす。
 * 返すのは、買った順の注文の番号と、決済会社に渡した支払いの番号。支払いの番号は、最初の注文の番号と同じ。
 */
export async function buyTogether(t: Harness, player: Player, products: string[]) {
  const held = await holdTogether(t, player, products);
  await t.db.transaction((tx) => closeHold(tx, held.id));
  await t.pay(held.id, held.amount);
  return held;
}

/** 引き落とす前まで。 */
export async function holdTogether({ core, db, order }: Harness, player: Player, names: string[]) {
  const ids: string[] = [];
  for (const name of names) ids.push((await order(player, name)).id);
  const [id] = ids;
  if (!id) throw new Error('品がありません');
  await core.startCheckout(player.userId, id);
  const rows = await db.query.orders.findMany({ where: inArray(orders.id, ids) });
  const inOrder = ids.flatMap((one) => rows.find((row) => row.id === one) ?? []);
  const context = { db, random: randomInt, checks: null, holdRule: null } as unknown as CoreContext;
  const payment = { provider: 'fake', paymentId: `pay_${id}` };
  await db.transaction(async (tx) => {
    for (const [i, row] of inOrder.entries()) {
      if (i === 0) {
        const opener = { ...row, holdSize: inOrder.reduce((sum, { amount }) => sum + amount, 0) };
        await deliverHeld(tx, context, opener, { ...payment, holdUntil: null });
      }
      if (i > 0) await deliverInto(tx, context, row, { id, ...payment });
    }
  });
  return { id, ids, amount: inOrder.reduce((sum, { amount }) => sum + amount, 0) };
}

/** 50円、100円、200円の3品を売るゲームと、買う人。 */
export async function sharedShop(options: Parameters<typeof temporaryHarness>[0] = {}) {
  const alerts: OperatorAlert[] = [];
  const t = await temporaryHarness({
    ...{ sellerRules, payoutRules: { ...payoutRules, terms } },
    onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
    ...options,
  });
  const { developer, game } = await t.newGame({ products });
  const player = await t.newPlayer(game.id);
  const sales = async () => 0 - (await t.core.ledgerBalance(`game:${game.id}:unallocated`));
  const statuses = async (ids: string[]) => {
    const rows = await t.db.query.orders.findMany({ where: inArray(orders.id, ids) });
    return ids.map((id) => rows.find((row) => row.id === id)?.status);
  };
  const holdOf = (id: string) => t.db.query.cardHolds.findFirst({ where: eq(cardHolds.id, id) });
  /** 1月に払ったことにする。 */
  const makeOld = (ids: string[]) =>
    t.db.update(orders).set({ paidAt: JAN }).where(inArray(orders.id, ids));
  return { ...t, alerts, developer, game, player, sales, statuses, holdOf, makeOld };
}

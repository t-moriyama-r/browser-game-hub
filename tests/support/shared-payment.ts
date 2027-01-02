import { randomInt } from 'node:crypto';
import { inArray } from 'drizzle-orm';
import { schema } from '@game-api/db';
import type { CoreContext } from '../../packages/core/src/context.ts';
import { closeHold, deliverHeld, deliverInto } from '../../packages/core/src/card-holds.ts';
import type { temporaryHarness } from './harness.ts';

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
  const rows = await db.query.orders.findMany({ where: inArray(schema.orders.id, ids) });
  const inOrder = ids.flatMap((one) => rows.find((row) => row.id === one) ?? []);
  const context = { db, random: randomInt, checks: null } as unknown as CoreContext;
  const payment = { provider: 'fake', paymentId: `pay_${id}` };
  await db.transaction(async (tx) => {
    for (const [i, row] of inOrder.entries()) {
      if (i === 0) await deliverHeld(tx, context, row, { ...payment, holdUntil: null });
      else await deliverInto(tx, context, row, { id, ...payment });
    }
  });
  return { id, ids, amount: inOrder.reduce((sum, { amount }) => sum + amount, 0) };
}

/** 申し立てや異議が続く間は、使えなかった品の写真を消さずに置く。 */
import { and, eq, sql } from 'drizzle-orm';
import { schema } from '@game-api/db';
import { describe, expect, test } from 'vitest';
import { checkedGame } from './support/checked-game.ts';
import { by } from './support/harness.ts';
import { memoryPictures } from './support/picture-store.ts';

const DAY = 24 * 60 * 60_000;

/** 売ったあとで使えなくなり、写真が残っている商品。 */
async function setup() {
  const store = memoryPictures();
  const t = await checkedGame({ pictures: store.pictures, holds: store.holds });
  await t.passed();
  const { order } = await t.buyAs('stage2');
  t.seen.stage2 = false;
  await t.report();
  await t.core.runChecks();
  const productId = await t.productId('stage2');
  const keys = [...store.files.keys()].filter((key) => key.startsWith('kept/'));
  if (keys.length === 0) throw new Error('no pictures');
  const from = Date.now();
  /** 写真を撮ってから、この日数がたったときの見回り。 */
  const roundOn = (day: number, signal?: AbortSignal) =>
    t.core.holdPictures({ now: new Date(from + day * DAY), ...(signal && { signal }) });
  const dispute = (isOn: boolean) =>
    t.db
      .update(schema.orders)
      .set({ status: isOn ? 'disputed' : 'paid' })
      .where(eq(schema.orders.id, order.id));
  const object = (isOn: boolean) =>
    t.db
      .update(schema.productChecks)
      .set(
        isOn
          ? { reviewSince: new Date(), reviewCause: 'developer_objects' }
          : { reviewSince: null, reviewCause: null, reviewBy: null },
      )
      .where(eq(schema.productChecks.productId, productId));
  /** この商品の写真のうち、消さない印の付いた枚数。データベースは、ほかの試験と分け合っている。 */
  const held = () => keys.filter((key) => store.held.has(key)).length;
  const runs = eq(schema.checkRuns.productId, productId);
  const hasShots = sql`jsonb_array_length(${schema.checkRuns.shots}) > 0`;
  return { ...t, store, order, productId, runs, hasShots, keys, held, roundOn, dispute, object };
}

describe('申し立てや異議の間の写真', { timeout: 60_000 }, () => {
  test.each(['dispute', 'object'] as const)(
    'TC-235-01: 続いている間は消さず、終わって30日たったら期限で消えるように戻す（%s）',
    async (matter) => {
      const t = await setup();
      await t[matter](true);
      // 期限まで間がある分には、まだ触らない。
      await t.roundOn(100);
      expect(t.held()).toBe(0);
      await t.roundOn(171);
      expect(t.held()).toBe(t.keys.length);
      await t.roundOn(200);
      await t[matter](false);
      await t.roundOn(229);
      expect(t.held()).toBe(t.keys.length);
      await t.roundOn(231);
      expect(t.held()).toBe(0);
    },
  );

  test('TC-235-02: 期限の前に終わった分も、終わってから30日は残す', async () => {
    const t = await setup();
    await t.dispute(true);
    await t.roundOn(165);
    await t.dispute(false);
    await t.roundOn(172);
    expect(t.held()).toBe(t.keys.length);
    await t.roundOn(196);
    expect(t.held()).toBe(0);
  });

  test('TC-235-07: 消さずに置いている間は、180日を過ぎても運営が見られる', async () => {
    const t = await setup();
    const shown = async () => {
      const { runs } = await t.core.listCheckRuns(t.productId);
      return runs.flatMap(({ shots }) => shots).length;
    };
    await t.dispute(true);
    await t.roundOn(171);
    await t.db
      .update(schema.checkRuns)
      .set({ startedAt: new Date(Date.now() - 185 * DAY) })
      .where(t.runs);
    expect(await shown()).toBe(t.keys.length);
    await t.dispute(false);
    await t.roundOn(210);
    expect(await shown()).toBe(0);
  });

  test('TC-235-08: 1枚に印を付けられなくても、残りには付ける。付いた分は、終われば必ず外す', async () => {
    const t = await setup();
    await t.dispute(true);
    const [bad = ''] = t.keys;
    t.store.state.bad = bad;
    await expect(t.roundOn(171)).rejects.toThrow('写真の期限');
    expect(t.held()).toBe(t.keys.length - 1);
    await t.dispute(false);
    await expect(t.roundOn(202)).rejects.toThrow('写真の期限');
    expect(t.held()).toBe(0);
    t.store.state.bad = '';
    await t.roundOn(203);
    await t.dispute(true);
    await t.roundOn(204);
    expect(t.held()).toBe(0);
  });

  test('TC-235-11: 保存が途中で止まった回は、置き場所にない最後の1枚を待たずに残す', async () => {
    const t = await setup();
    const [run] = await t.db.select().from(schema.checkRuns).where(and(t.runs, t.hasShots));
    const [saved] = run?.shots ?? [];
    if (!run || !saved) throw new Error('no pictures');
    const missing = { ...saved, key: 'kept/missing.jpg' };
    await t.db
      .update(schema.checkRuns)
      .set({ pictures: 'failed', shots: [saved, missing] })
      .where(eq(schema.checkRuns.id, run.id));
    t.store.state.bad = missing.key;
    await t.dispute(true);
    await t.roundOn(171);
    expect(t.store.held.has(saved.key)).toBe(true);
    await t.dispute(false);
    t.store.state.bad = '';
    await t.roundOn(171.5);
    expect(t.store.held.has(missing.key)).toBe(true);
    // 知らせずに、何度か試す。
    t.store.state.bad = missing.key;
    await t.roundOn(202);
    expect([saved, missing].map(({ key }) => t.store.held.has(key))).toEqual([false, true]);
    t.store.state.bad = '';
    await t.roundOn(203);
    expect(t.store.held.has(missing.key)).toBe(false);
  });

  test('TC-235-13: 戻せない写真があっても、失敗を知らせ続けるのは3日まで', async () => {
    const t = await setup();
    await t.dispute(true);
    await t.roundOn(171);
    await t.dispute(false);
    t.store.state.bad = t.keys[0] ?? '';
    for (const day of [202, 203, 205]) await expect(t.roundOn(day)).rejects.toThrow('写真の期限');
    await expect(t.roundOn(206)).resolves.toBeUndefined();
  });

  test('TC-235-12: 止める合図のあとは、次の回に進まない', async () => {
    const t = await setup();
    await t.dispute(true);
    await t.roundOn(171, AbortSignal.abort());
    expect(t.held()).toBe(0);
  });

  test('TC-235-09: 返金したあとに届いた申し立てでも、運営が見終わるまで残す', async () => {
    const t = await setup();
    const paid = { provider: 'stripe', paymentId: `pi_${t.order.id}` };
    await t.db
      .update(schema.orders)
      .set({ ...paid, status: 'refunded', refundedAt: new Date() })
      .where(eq(schema.orders.id, t.order.id));
    const event = { ...paid, eventId: `evt_${t.order.id}`, type: 'payment.disputed' } as const;
    await t.db
      .insert(schema.providerEvents)
      .values({ ...event, status: 'needs_review', reason: 'disputed_after_refund' });
    await t.roundOn(171);
    expect(t.held()).toBe(t.keys.length);
    await t.db
      .update(schema.providerEvents)
      .set({ reviewedAt: new Date() })
      .where(eq(schema.providerEvents.eventId, event.eventId));
    await t.roundOn(202);
    expect(t.held()).toBe(0);
  });

  test('TC-267-28: 1件に負けたあとも、ほかの申し立てが続いていれば残し、片付いて30日たったら戻す', async () => {
    const t = await setup();
    const of = (name: string) => ({
      ...{ disputeId: `${name}_${t.order.id}`, amount: 50, currency: 'JPY' },
    });
    for (const name of ['a', 'b']) await t.risk('payment.disputed', t.order.id, of(name));
    await t.risk('payment.dispute_lost', t.order.id, of('b'));
    // 負けたほうの申し立ては、運営がもう見終わっている。
    const seen = await t.db.query.providerEvents.findFirst({
      where: and(
        eq(schema.providerEvents.disputeId, of('b').disputeId),
        eq(schema.providerEvents.status, 'needs_review'),
      ),
    });
    await t.core.markReviewed('fake', seen?.eventId ?? '', by('見た'));
    await t.roundOn(171);
    expect(t.held()).toBe(t.keys.length);
    await t.risk('payment.dispute_won', t.order.id, of('a'));
    await t.roundOn(202);
    expect(t.held()).toBe(0);
  });

  test('TC-235-03: 申し立ても異議もない商品の写真には、何もしない', async () => {
    // ほかの商品で続いていても、この商品には関係がない。
    await (await setup()).dispute(true);
    const t = await setup();
    for (const day of [1, 171, 179, 300]) {
      await t.roundOn(day);
      expect(t.held()).toBe(0);
    }
  });

  test('TC-235-04: 印を付けられなければ失敗として知らせ、次の見回りでやり直す', async () => {
    const t = await setup();
    await t.dispute(true);
    t.store.state.refuses = 1_000;
    await expect(t.roundOn(171)).rejects.toThrow('写真の期限');
    t.store.state.refuses = 0;
    await t.roundOn(172);
    expect(t.held()).toBe(t.keys.length);
    // 戻すときも同じ。戻せるまで、覚えておく。
    await t.dispute(false);
    t.store.state.refuses = 1_000;
    await expect(t.roundOn(203)).rejects.toThrow('写真の期限');
    t.store.state.refuses = 0;
    await t.roundOn(204);
    expect(t.held()).toBe(0);
  });

  test('TC-235-10: 期限を過ぎて消えた写真には、あとから申し立てが届いても触らない', async () => {
    const t = await setup();
    await t.dispute(true);
    await t.roundOn(181);
    expect(t.held()).toBe(0);
  });

  test('TC-235-05: 置き場所を決めていなければ、見回りは何もしない', async () => {
    const t = await checkedGame({});
    await expect(t.core.holdPictures()).resolves.toBeUndefined();
  });
});

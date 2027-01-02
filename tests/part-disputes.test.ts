/** 支払いの一部だけへの申し立てと、同じ支払いへの何件かの申し立て。お金の計算なので、1円まで確かめる。 */
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import type { HoldRule, OperatorAlert } from '@game-api/core';
import { schema } from '@game-api/db';
import { checkedGame } from './support/checked-game.ts';
import { by, payoutRules, temporaryHarness } from './support/harness.ts';
import { notify } from './support/notify.ts';

// 申し立ての数で販売が止まると、売上が全部待つので、ここでは止めない。
const sellerRules = { monthlySalesSteps: [], stopSalesAfterReports: 99 };
const cost = { fixed: 0, percent: 0 };
const terms = { JP: { minimum: 1, cost }, other: { minimum: 1, cost } };
const FEB = new Date('2026-02-28T03:00:00Z');
const MAR = new Date('2026-03-31T03:00:00Z');
const JAN = new Date('2026-01-10T03:00:00Z');
const yen = (amount: number, disputeId = 'dp_1') => ({ disputeId, amount, currency: 'JPY' });
const applied = { status: 'applied' };

async function shop(options: Parameters<typeof temporaryHarness>[0] = {}) {
  const alerts: OperatorAlert[] = [];
  const t = await temporaryHarness({
    sellerRules,
    payoutRules: { ...payoutRules, terms },
    onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
    ...options,
  });
  const { developer, game } = await t.newGame({ products: { p350: { name: '品', price: 350 } } });
  const { developerId } = developer;
  const buy = async () => {
    const player = await t.newPlayer(game.id);
    const { id } = await t.buy(player, 'p350');
    await t.db.update(schema.orders).set({ paidAt: JAN }).where(eq(schema.orders.id, id));
    const read = async () => {
      const order = await t.db.query.orders.findFirst({ where: eq(schema.orders.id, id) });
      const { p350 = 0 } = await t.quantities(player.id);
      return { status: order?.status, items: p350, sales: 0 - (await sales()) };
    };
    return { id, player, read };
  };
  const sales = () => t.core.ledgerBalance(`game:${game.id}:unallocated`);
  const settle = async (now: Date) =>
    (await t.core.settlePayouts(now)).filter((payout) => payout.developerId === developerId);
  const held = async () =>
    (await t.core.listTodos()).find((todo) => todo.kind === 'hold' && todo.id === game.id);
  const gaps = () => t.core.auditLedger();
  /** 申し立ての番号は、ほかのテストや注文と重ならないようにする。 */
  const risk: typeof t.risk = (type, id, more) =>
    t.risk(type, id, more?.disputeId ? { ...more, disputeId: `${more.disputeId}_${id}` } : more);
  /** 起きた時刻の付いた、返金の知らせ。 */
  const webhookRefund = (id: string, amount: number, occurredAt: Date) =>
    notify(t.core, 'fake', t.webhook('payment.refunded', id, amount, { occurredAt }));
  return {
    ...t,
    webhookRefund,
    risk,
    alerts,
    developer,
    developerId,
    game,
    buy,
    settle,
    held,
    gaps,
  };
}

describe('一部だけの申し立て', () => {
  test('TC-267-01: 負けると、申し立てられた額だけを売上から引き、品は止まったままになる', async () => {
    const t = await shop();
    const { id, read } = await t.buy();
    expect(await t.risk('payment.disputed', id, yen(50))).toEqual(applied);
    expect(await read()).toEqual({ status: 'disputed', items: 0, sales: 350 });
    expect(await t.settle(FEB)).toEqual([]);
    expect(await t.risk('payment.dispute_lost', id, yen(50))).toEqual(applied);
    expect(await read()).toEqual({ status: 'refunded', items: 0, sales: 300 });
    expect(await t.gaps()).toEqual([]);
    // 残りは、次の振込に1回だけ入る。
    expect(await t.settle(MAR)).toMatchObject([{ gross: 300, amount: 240 }]);
    expect(await t.settle(MAR)).toEqual([]);
    expect(await t.gaps()).toEqual([]);
  });

  test('TC-267-02: 勝つと、売上も品も元に戻る', async () => {
    const t = await shop();
    const { id, read } = await t.buy();
    await t.risk('payment.disputed', id, yen(50));
    await t.risk('payment.dispute_won', id, yen(50));
    expect(await read()).toEqual({ status: 'paid', items: 1, sales: 350 });
    expect(await t.gaps()).toEqual([]);
  });

  test.each([
    ['申し立てと同じ額', 350],
    ['売上より多い額', 900],
    ['0円', 0],
    ['負の額', -50],
  ])('TC-267-03: %sなら、全額を引く', async (_, amount) => {
    const t = await shop();
    const { id, read } = await t.buy();
    await t.risk('payment.dispute_lost', id, yen(amount));
    expect(await read()).toEqual({ status: 'refunded', items: 0, sales: 0 });
    expect(await t.gaps()).toEqual([]);
  });

  test.each([
    ['額が届かない', { disputeId: 'dp_1' }],
    ['通貨が届かない', { disputeId: 'dp_1', amount: 50 }],
    ['通貨が違う', { ...yen(50), currency: 'USD' }],
  ])('TC-267-04: %sときは、全額を引く', async (_, dispute) => {
    const t = await shop();
    const { id, read } = await t.buy();
    await t.risk('payment.dispute_lost', id, dispute);
    expect(await read()).toMatchObject({ status: 'refunded', sales: 0 });
  });

  test('TC-267-05: 順番が逆でも、2回ずつ届いても、支払いより先に届いても、引くのは1回だけ', async () => {
    const [opened, lost] = ['payment.disputed', 'payment.dispute_lost'] as const;
    for (const events of [
      [opened, lost],
      [lost, opened],
      [opened, opened, lost, lost],
      [lost, lost, opened, opened],
    ]) {
      const t = await shop();
      const { id, read } = await t.buy();
      for (const type of events) await t.risk(type, id, yen(50));
      expect([events, await read()]).toEqual([
        events,
        { status: 'refunded', items: 0, sales: 300 },
      ]);
      expect(await t.gaps()).toEqual([]);
    }
    const t = await shop();
    const player = await t.newPlayer(t.game.id);
    const { id } = await t.order(player, 'p350');
    await t.core.startCheckout(player.userId, id);
    for (const type of [opened, lost]) await t.risk(type, id, yen(50));
    await t.pay(id, 350);
    expect(await t.core.ledgerBalance(`game:${t.game.id}:unallocated`)).toBe(-300);
    expect(await t.gaps()).toEqual([]);
  });
});

describe('同じ支払いへの何件かの申し立て', () => {
  test('TC-267-06: 2件とも負けると、合わせた額を引く。引き落とした額は超えない', async () => {
    for (const [second, left] of [
      [100, 200],
      [300, 0],
      [340, 0],
    ] as const) {
      const t = await shop();
      const { id, read } = await t.buy();
      await t.risk('payment.disputed', id, yen(50));
      await t.risk('payment.disputed', id, yen(second, 'dp_2'));
      await t.risk('payment.dispute_lost', id, yen(50));
      expect(await read()).toEqual({ status: 'refunded', items: 0, sales: 300 });
      expect(await t.gaps()).toEqual([]);
      for (let i = 0; i < 2; i += 1) await t.risk('payment.dispute_lost', id, yen(second, 'dp_2'));
      expect(await read()).toEqual({ status: 'refunded', items: 0, sales: left });
      expect(await t.gaps()).toEqual([]);
    }
  });

  test('TC-267-07: 残りの申し立てが片付くまで、負けていない分も振り込まない', async () => {
    const t = await shop();
    const { id } = await t.buy();
    await t.risk('payment.disputed', id, yen(50));
    await t.risk('payment.disputed', id, yen(100, 'dp_2'));
    await t.risk('payment.dispute_lost', id, yen(50));
    expect(await t.settle(FEB)).toEqual([]);
    await t.risk('payment.dispute_won', id, yen(100, 'dp_2'));
    expect(await t.settle(FEB)).toMatchObject([{ gross: 300 }]);
  });

  test('TC-267-08: 1件に負けたあとで届いた別の申し立ても、期限と一緒に知らせ、負ければ引く', async () => {
    const t = await shop();
    const { id, read } = await t.buy();
    await t.risk('payment.disputed', id, yen(50));
    await t.risk('payment.dispute_lost', id, yen(50));
    t.alerts.length = 0;
    const respondBy = new Date('2031-03-04T23:30:00Z');
    expect(await t.risk('payment.disputed', id, { ...yen(100, 'dp_2'), respondBy })).toMatchObject({
      status: 'needs_review',
      reason: 'second_dispute',
    });
    expect(t.alerts).toContainEqual({
      ...{ kind: 'disputed', orderId: id, respondBy: respondBy.toISOString() },
    });
    expect(await t.settle(FEB)).toEqual([]);
    await t.risk('payment.dispute_lost', id, yen(100, 'dp_2'));
    expect(await read()).toMatchObject({ status: 'refunded', sales: 200 });
    expect(await t.settle(FEB)).toMatchObject([{ gross: 200 }]);
  });

  test('TC-267-09: 1件に勝ったあとで別の申し立てが届くと、もう一度品を止める', async () => {
    const t = await shop();
    const { id, read } = await t.buy();
    await t.risk('payment.disputed', id, yen(50));
    await t.risk('payment.dispute_won', id, yen(50));
    expect(await t.risk('payment.disputed', id, yen(100, 'dp_2'))).toEqual(applied);
    expect(await read()).toMatchObject({ status: 'disputed', items: 0 });
    // 片付いた1件目がもう一度届いても、変わらない。
    await t.risk('payment.disputed', id, yen(50));
    await t.risk('payment.dispute_won', id, yen(50));
    expect(await read()).toMatchObject({ status: 'disputed', items: 0 });
    await t.risk('payment.dispute_won', id, yen(100, 'dp_2'));
    expect(await read()).toEqual({ status: 'paid', items: 1, sales: 350 });
    expect(await t.risk('payment.disputed', id, yen(100, 'dp_2'))).toMatchObject({
      reason: 'already_released',
    });
  });

  test('TC-267-10: 振り込んだあとで負けた分は、次の振込から引く', async () => {
    const t = await shop();
    const { id } = await t.buy();
    await t.buy();
    expect(await t.settle(FEB)).toMatchObject([{ gross: 700 }]);
    await t.risk('payment.disputed', id, yen(50));
    await t.risk('payment.dispute_lost', id, yen(50));
    await t.buy();
    expect(await t.settle(MAR)).toMatchObject([{ gross: 300 }]);
    expect(await t.gaps()).toEqual([]);
  });
});

describe('残った売上', () => {
  test('TC-267-11: 販売を止めたゲームと、保留の分は、振り込んでよいと決めるまで待つ', async () => {
    const rule: HoldRule = { per: 'game', minutes: 10, sales: 1, amount: 1_000_000 };
    const t = await shop({ payoutHolds: [rule] });
    const { id } = await t.buy();
    await t.core.holdSales({ all: true });
    await t.risk('payment.dispute_lost', id, yen(50));
    expect(await t.settle(FEB)).toEqual([]);
    const held = await t.held();
    expect(held).toMatchObject({ id: t.game.id, amount: 300 });
    if (held?.kind !== 'hold') return;
    await t.core.settleHolds(
      t.game.id,
      { answer: 'release', until: new Date(held.seenUntil), stoppedAt: null },
      by('確かめた'),
    );
    expect(await t.settle(MAR)).toMatchObject([{ gross: 300 }]);

    const stopped = await shop();
    const other = await stopped.buy();
    await stopped.risk('payment.dispute_lost', other.id, yen(50));
    await stopped.core.stopSales(stopped.game.id, by('確かめる'));
    expect(await stopped.settle(FEB)).toEqual([]);
    await stopped.core.holdSales({ all: true });
    expect(await stopped.held()).toMatchObject({
      amount: 300,
    });
  });

  test('TC-267-12: 残りも決済会社の画面で返すと、売上は0になり、待っていた分も片付く', async () => {
    const t = await shop();
    const { id, read } = await t.buy();
    await t.risk('payment.dispute_lost', id, yen(50));
    expect(await t.refund(id, 300)).toEqual(applied);
    expect(await read()).toEqual({ status: 'refunded', items: 0, sales: 0 });
    expect(await t.gaps()).toEqual([]);
    expect(await t.settle(FEB)).toEqual([]);
    const other = await t.buy();
    await t.risk('payment.dispute_lost', other.id, yen(50));
    expect(await t.refund(other.id, 200)).toMatchObject({ status: 'needs_review' });
  });

  /** 「要対応」に出ている、残りの返金。 */
  const restOf = async (t: Pick<Awaited<ReturnType<typeof shop>>, 'core'>, id: string) =>
    (await t.core.listTodos()).find((todo) => todo.kind === 'refund' && todo.id === id);

  test('TC-267-14: 返金を頼んだあとで一部だけに負けたら、残りは振り込まず、返し終えるまで運営に出す', async () => {
    const t = await shop();
    const { id, read } = await t.buy();
    await t.core.requestRefund(id, by('頼まれた'));
    await t.risk('payment.disputed', id, yen(50));
    await t.risk('payment.dispute_lost', id, yen(50));
    expect(await t.settle(FEB)).toEqual([]);
    expect(await restOf(t, id)).toMatchObject({ state: 'rest', amount: 300 });
    await t.refund(id, 300);
    expect(await restOf(t, id)).toBeUndefined();
    expect(await read()).toMatchObject({ status: 'refunded', sales: 0 });
    expect(await t.gaps()).toEqual([]);
  });

  test('TC-267-15: 運営は、残りも返すと決められる。済んだら買った人に1回だけ知らせる', async () => {
    const t = await shop();
    const { id, player } = await t.buy();
    await t.risk('payment.dispute_lost', id, yen(50));
    const lostAt = (await t.db.query.orders.findFirst({ where: eq(schema.orders.id, id) }))
      ?.refundedAt;
    const letters = async () =>
      (await t.db.query.mails.findMany({ where: eq(schema.mails.userId, player.userId) }))
        .map(({ letter }) => letter.kind)
        .filter((kind) => kind.startsWith('refund'));
    for (let i = 0; i < 2; i += 1) await t.core.requestRefund(id, by('残りも返す'));
    expect(await restOf(t, id)).toMatchObject({ state: 'rest', amount: 300 });
    expect(await t.settle(FEB)).toEqual([]);
    expect(await letters()).toEqual([]);
    await t.refund(id, 300);
    await t.refund(id, 300);
    expect(await letters()).toEqual(['refund']);
    const mail = (
      await t.db.query.mails.findMany({ where: eq(schema.mails.userId, player.userId) })
    ).find(({ letter }) => letter.kind === 'refund');
    const at = mail?.letter.kind === 'refund' ? new Date(mail.letter.at) : new Date(0);
    expect(mail?.letter).toMatchObject({ amount: 300 });
    expect(at.getTime()).toBeGreaterThan(lostAt?.getTime() ?? Infinity);
    // 全部返し終えたら、もう頼めない。
    await expect(t.core.requestRefund(id, by())).rejects.toMatchObject({ code: 'conflict' });
  });

  test('TC-267-16: 保留の売上を返金すると決めると、残りの返金も運営に出す', async () => {
    const rule: HoldRule = { per: 'game', minutes: 10, sales: 1, amount: 1_000_000 };
    const t = await shop({ payoutHolds: [rule] });
    const { id } = await t.buy();
    await t.core.holdSales({ all: true });
    await t.risk('payment.dispute_lost', id, yen(50));
    await t.core.settleHolds(
      t.game.id,
      { answer: 'refund', until: new Date(), stoppedAt: null },
      by('返す'),
    );
    expect(await t.held()).toBeUndefined();
    expect(await restOf(t, id)).toMatchObject({ state: 'rest', amount: 300 });
  });

  test('TC-267-17: 「使えない」の答えが決まるまで待ち、動かないと決めたら残りも返す', async () => {
    const t = await checkedGame({}, { sellerRules, payoutRules: { ...payoutRules, terms } });
    await t.passed();
    const { order, player } = await t.buyAs();
    const { id } = order;
    await t.db.update(schema.orders).set({ paidAt: JAN }).where(eq(schema.orders.id, id));
    const products = await t.db.query.products.findMany({
      where: eq(schema.products.gameId, t.game.id),
    });
    const productId = products.find(({ key }) => key === 'stage2')?.id ?? '';
    await t.db.insert(schema.itemReports).values({
      ...{ orderId: id, productId, userId: player.userId },
      ...{ symptom: 'error', status: 'person' },
    });
    await t.risk('payment.dispute_lost', id, yen(50, `dp_1_${id}`));
    const settle = async () =>
      (await t.core.settlePayouts(FEB)).filter(
        ({ developerId }) => developerId === t.developer.developerId,
      );
    expect(await settle()).toEqual([]);
    const shown = (await t.core.listTodos()).find(
      (todo) => todo.kind === 'report' && todo.id === productId,
    );
    if (shown?.kind !== 'report') throw new Error('「使えない」が出ていない');
    expect(shown).toMatchObject({ amount: 250, seen: [id] });
    await t.core.settleReports(productId, { answer: 'courtesy', seen: shown.seen }, by('返す'));
    expect(await restOf(t, id)).toMatchObject({ state: 'rest', amount: 250 });
    expect(await settle()).toEqual([]);
  });

  test('TC-267-18: 動かないと決めたのが間違いなら、引いた分だけを開発者に戻す', async () => {
    const t = await shop();
    const { id, read } = await t.buy();
    await t.core.requestRefund(id, by(), 'broken');
    await t.risk('payment.dispute_lost', id, yen(50));
    const before = await t.core.ledgerBalance('service:mistakes');
    await t.core.restoreRefundedShare(id, by('動いていた'));
    expect(await read()).toMatchObject({ status: 'refunded', sales: 350 });
    expect((await t.core.ledgerBalance('service:mistakes')) - before).toBe(50);
    expect(await t.gaps()).toEqual([]);
    // あとから負けた分も、残りを返した分も、開発者からは引かない。
    await t.risk('payment.dispute_lost', id, yen(100, 'dp_2'));
    expect(await read()).toMatchObject({ sales: 350 });
    expect(await t.gaps()).toEqual([]);
    await t.refund(id, 200);
    expect(await read()).toMatchObject({ sales: 350 });
    expect(await t.gaps()).toEqual([]);
  });

  test('TC-267-19: 動かない品の残りを返したら、戻らない手数料は開発者が持つ', async () => {
    const t = await shop();
    const { id, read } = await t.buy();
    await t.core.requestRefund(id, by(), 'broken');
    await t.risk('payment.dispute_lost', id, yen(50));
    expect(await t.core.ledgerBalance(`game:${t.game.id}:refund-fees`)).toBe(0);
    await t.refund(id, 300);
    expect(await read()).toMatchObject({ sales: 0 });
    expect(await t.core.ledgerBalance(`game:${t.game.id}:refund-fees`)).toBe(13);
    expect(await t.gaps()).toEqual([]);
  });

  test('TC-267-21: もう振り込んだ注文の引く分は、販売の停止や、ほかの申し立て、残りの返金を待たない', async () => {
    const [stop, other, refund] = ['販売の停止', 'ほかの申し立て', '残りの返金'] as const;
    for (const cause of [stop, other, refund]) {
      const t = await shop();
      const { id } = await t.buy();
      expect(await t.settle(FEB)).toMatchObject([{ gross: 350 }]);
      if (cause === other) await t.risk('payment.disputed', id, yen(100, 'dp_2'));
      await t.risk('payment.dispute_lost', id, yen(50));
      if (cause === refund) await t.core.requestRefund(id, by('残りも返す'));
      if (cause === stop) await t.core.stopSales(t.game.id, by('確かめる'));
      if (cause === stop) await t.core.resumeSales(t.game.id, by('再開する'));
      await t.buy();
      if (cause === stop) {
        await t.core.stopSales(t.game.id, by('また確かめる'));
        await t.core.holdSales({ all: true });
        const held = await t.held();
        if (held?.kind !== 'hold') throw new Error('保留が出ていない');
        expect(held).toMatchObject({ amount: 350 });
        await t.core.settleHolds(
          t.game.id,
          {
            ...{ answer: 'release', until: new Date(held.seenUntil) },
            stoppedAt: held.stoppedAt === null ? null : new Date(held.stoppedAt),
          },
          by('確かめた'),
        );
      }
      expect([cause, await t.settle(MAR)]).toMatchObject([cause, [{ gross: 300 }]]);
      expect(await t.gaps()).toEqual([]);
    }
  });

  test('TC-267-22: 残りの返金が買った人に届かなければ、残りを売上に戻し、知らせて、決まるまで振り込まない', async () => {
    const [before, after] = [new Date('2031-01-01T00:00:00Z'), new Date('2031-01-02T00:00:00Z')];
    for (const isLate of [false, true]) {
      const t = await shop();
      const { id, read, player } = await t.buy();
      await t.risk('payment.dispute_lost', id, yen(50));
      await t.core.requestRefund(id, by('残りも返す'));
      const fail = () =>
        t.risk('payment.refund_failed', id, { amount: 300, occurredAt: isLate ? after : before });
      if (isLate) expect(await fail()).toEqual(applied);
      await t.webhookRefund(id, 300, before);
      if (!isLate)
        expect(
          await t.risk('payment.refund_failed', id, { amount: 300, occurredAt: after }),
        ).toEqual(applied);
      expect(await read()).toEqual({ status: 'refunded', items: 0, sales: 300 });
      expect(await t.gaps()).toEqual([]);
      expect(
        (await t.core.listTodos()).find((todo) => todo.kind === 'order' && todo.id === id),
      ).toMatchObject({
        ...{ reason: 'refund_failed', amount: 300 },
      });
      expect(await t.settle(FEB)).toEqual([]);
      const letters = (
        await t.db.query.mails.findMany({ where: eq(schema.mails.userId, player.userId) })
      ).flatMap(({ letter }) => (letter.kind === 'refund_failed' ? [letter] : []));
      expect(letters).toMatchObject(isLate ? [] : [{ amount: 300, isUsable: false }]);
      // もう一度頼める。
      await t.core.requestRefund(id, by('もう一度'));
      expect(await restOf(t, id)).toMatchObject({ state: 'rest', amount: 300 });
    }
  });

  test('TC-267-23: 全額の返金のあとで一部だけに負け、その返金が届かなければ、負けた分だけを引いた形に戻す', async () => {
    const t = await shop();
    const { id, read } = await t.buy();
    await t.refund(id, 350);
    await t.risk('payment.dispute_lost', id, yen(50));
    expect(await read()).toMatchObject({ sales: 0 });
    expect(await t.risk('payment.refund_failed', id, { amount: 350 })).toEqual(applied);
    expect(await read()).toEqual({ status: 'refunded', items: 0, sales: 300 });
    expect(await t.gaps()).toEqual([]);
  });

  test('TC-267-24: 続いている申し立ては、ほかの1件に先に負けても、期限と一緒に「要対応」に残す', async () => {
    const t = await shop();
    const { id } = await t.buy();
    const respondBy = new Date('2031-03-04T23:30:00Z');
    await t.risk('payment.disputed', id, { ...yen(50), respondBy });
    await t.risk('payment.disputed', id, { ...yen(100, 'dp_2'), respondBy });
    await t.risk('payment.dispute_lost', id, yen(100, 'dp_2'));
    const open = async () =>
      (await t.core.listTodos()).filter((todo) => todo.kind === 'dispute' && todo.orderId === id);
    expect(await open()).toMatchObject([{ amount: 50, respondBy: respondBy.toISOString() }]);
    // 残りを返すと決めてあっても、続いている間は返さないように書く。
    await t.core.requestRefund(id, by('残りも返す'));
    expect(await restOf(t, id)).toMatchObject({ state: 'dispute', amount: 250 });
    await t.risk('payment.dispute_won', id, yen(50));
    expect(await open()).toEqual([]);
    expect(await restOf(t, id)).toMatchObject({ state: 'rest', amount: 250 });
  });

  test('TC-267-25: 残りの返金の知らせが、負けた知らせより先に届いても、同じ結果になる', async () => {
    const t = await shop();
    const { id, read } = await t.buy();
    await t.risk('payment.disputed', id, yen(50));
    expect(await t.refund(id, 300)).toMatchObject({ status: 'needs_review' });
    await t.risk('payment.dispute_lost', id, yen(50));
    expect(await read()).toEqual({ status: 'refunded', items: 0, sales: 0 });
    expect(await t.gaps()).toEqual([]);
    expect(
      (await t.core.listTodos()).filter((todo) => 'orderId' in todo && todo.orderId === id),
    ).toEqual([]);
  });

  test('TC-267-26: 保留を見せたあとで一部だけに負けた分は、開き直すまで振り込むと決められない', async () => {
    const rule: HoldRule = { per: 'game', minutes: 10, sales: 1, amount: 1_000_000 };
    const t = await shop({ payoutHolds: [rule] });
    const { id } = await t.buy();
    await t.buy();
    await t.risk('payment.disputed', id, yen(50));
    await t.core.holdSales({ all: true });
    const seen = await t.held();
    if (seen?.kind !== 'hold') throw new Error('保留が出ていない');
    expect(seen).toMatchObject({ amount: 350 });
    await new Promise((done) => setTimeout(done, 5));
    await t.risk('payment.dispute_lost', id, yen(50));
    await t.core.settleHolds(
      t.game.id,
      { answer: 'release', until: new Date(seen.seenUntil), stoppedAt: null },
      by('確かめた'),
    );
    expect(await t.held()).toMatchObject({ amount: 300 });
    expect(await t.settle(FEB)).toMatchObject([{ gross: 350 }]);
  });

  test('TC-267-27: 集中して売れた分は、先に一部だけに負けていても保留にする', async () => {
    const rule: HoldRule = { per: 'game', minutes: 10, sales: 1, amount: 1_000_000 };
    const t = await shop({ payoutHolds: [rule] });
    const { id } = await t.buy();
    await t.risk('payment.dispute_lost', id, yen(50));
    expect(await t.settle(FEB)).toEqual([]);
    expect(await t.held()).toMatchObject({ amount: 300 });
    expect(t.alerts).toContainEqual({ kind: 'sales_held', gameId: t.game.id });
  });

  test('TC-267-29: 「使えない」を確かめている間に一部だけに負けたら、動いていても使い方は送らず、残りを振り込む', async () => {
    const t = await checkedGame({}, { sellerRules, payoutRules: { ...payoutRules, terms } });
    await t.passed();
    const [made] = await t.report(1);
    const { order, player } = made ?? {};
    if (!order || !player) throw new Error('知らせが届いていない');
    await t.db.update(schema.orders).set({ paidAt: JAN }).where(eq(schema.orders.id, order.id));
    await t.risk('payment.dispute_lost', order.id, yen(50, `dp_1_${order.id}`));
    const settle = async () =>
      (await t.core.settlePayouts(FEB)).filter(
        ({ developerId }) => developerId === t.developer.developerId,
      );
    expect(await settle()).toEqual([]);
    await t.core.runChecks();
    const letters = await t.db.query.mails.findMany({
      where: eq(schema.mails.userId, player.userId),
    });
    expect(letters.map(({ letter }) => letter.kind)).not.toContain('report_answered');
    expect(await settle()).toMatchObject([{ gross: 250 }]);
  });

  /** 1月の、その日に起きたこと。 */
  const on = (day: number) => new Date(Date.UTC(2031, 0, day));

  test('TC-267-30: 負ける前に残りの返金が失敗していたら、どの順で届いても残りは売上のままにし、決まるまで振り込まない', async () => {
    const fail = { amount: 300, occurredAt: on(2) };
    for (const order of ['返金、失敗、負け', '失敗、返金、負け', '失敗、負け、返金']) {
      const t = await shop();
      const { id, read, player } = await t.buy();
      await t.risk('payment.disputed', id, yen(50));
      const steps: Record<string, () => Promise<unknown>> = {
        返金: () => t.webhookRefund(id, 300, on(1)),
        失敗: () => t.risk('payment.refund_failed', id, fail),
        負け: () => t.risk('payment.dispute_lost', id, yen(50)),
      };
      for (const step of order.split('、')) await steps[step]?.();
      expect([order, await read()]).toEqual([order, { status: 'refunded', items: 0, sales: 300 }]);
      expect(await t.gaps()).toEqual([]);
      expect(await t.settle(FEB)).toEqual([]);
      const todos = (await t.core.listTodos()).filter((todo) =>
        todo.kind === 'order' ? todo.id === id : 'orderId' in todo && todo.orderId === id,
      );
      expect(todos).toMatchObject([{ kind: 'order', reason: 'refund_failed', amount: 300 }]);
      // 届いていない返金を、済んだとは知らせない。
      const letters = await t.db.query.mails.findMany({
        where: eq(schema.mails.userId, player.userId),
      });
      expect(letters.map(({ letter }) => letter.kind)).not.toContain('refund');
    }
  });

  test('TC-267-31: 失敗したあとで返し直していれば、負けた知らせが最後に届いても、返し終えた形になる', async () => {
    const t = await shop();
    const { id, read } = await t.buy();
    await t.risk('payment.disputed', id, yen(50));
    await t.webhookRefund(id, 300, on(1));
    await t.risk('payment.refund_failed', id, { amount: 300, occurredAt: on(2) });
    await t.webhookRefund(id, 300, on(3));
    await t.risk('payment.dispute_lost', id, yen(50));
    expect(await read()).toMatchObject({ status: 'refunded', sales: 0 });
    expect(await t.gaps()).toEqual([]);
    expect(
      (await t.core.listTodos()).filter((todo) => 'orderId' in todo && todo.orderId === id),
    ).toEqual([]);
  });

  test('TC-267-32: 返金の失敗で引き直した負けの分は、もう一度届いても、支払いより先に届いていても、2回は引かない', async () => {
    const lost = yen(50);
    const t = await shop();
    const { id, read } = await t.buy();
    await t.refund(id, 350);
    await t.risk('payment.dispute_lost', id, lost);
    await t.risk('payment.refund_failed', id, { amount: 350 });
    await t.risk('payment.dispute_lost', id, lost);
    expect(await t.risk('payment.disputed', id, lost)).toMatchObject({ status: 'ignored' });
    expect(await read()).toMatchObject({ status: 'refunded', sales: 300 });
    expect(await t.gaps()).toEqual([]);

    const early = await shop();
    const player = await early.newPlayer(early.game.id);
    const order = await early.order(player, 'p350');
    await early.core.startCheckout(player.userId, order.id);
    await early.webhookRefund(order.id, 350, on(1));
    await early.risk('payment.refund_failed', order.id, { amount: 350, occurredAt: on(2) });
    for (const name of ['dp_1', 'dp_2'])
      for (const type of ['payment.dispute_lost', 'payment.disputed'] as const)
        await early.risk(type, order.id, yen(50, name));
    await early.pay(order.id, 350);
    expect(await early.core.ledgerBalance(`game:${early.game.id}:unallocated`)).toBe(-250);
    expect(await early.gaps()).toEqual([]);
  });

  test('TC-267-33: 残りを返し終えたあとで、返し直した知らせと前の失敗が届いても、何も変わらない', async () => {
    const t = await shop();
    const { id, read } = await t.buy();
    await t.risk('payment.dispute_lost', id, yen(50));
    await t.webhookRefund(id, 300, on(1));
    expect(await t.webhookRefund(id, 300, on(3))).toMatchObject({ reason: 'already_refunded' });
    await t.risk('payment.refund_failed', id, { amount: 300, occurredAt: on(2) });
    expect(await read()).toMatchObject({ status: 'refunded', sales: 0 });
    expect(await t.gaps()).toEqual([]);
  });

  test('TC-267-34: 間違いだったと決めて戻した取り分は、残りを返すわけを変えても、台帳と合う', async () => {
    const t = await shop();
    const { id, read } = await t.buy();
    await t.core.requestRefund(id, by(), 'broken');
    await t.core.restoreRefundedShare(id, by('動いていた'));
    await t.risk('payment.dispute_lost', id, yen(50));
    await t.risk('payment.refund_failed', id, { amount: 300 });
    await t.core.requestRefund(id, by('やはり動かない'), 'broken');
    expect(await t.gaps()).toEqual([]);
    await t.refund(id, 300);
    expect(await read()).toMatchObject({ sales: 350 });
    expect(await t.gaps()).toEqual([]);
  });

  test('TC-267-35: 全額の返金が届かず、返し直した知らせのあとで失敗が届いても、返し終えた形になる', async () => {
    const t = await shop();
    const { id, read, player } = await t.buy();
    await t.webhookRefund(id, 350, on(1));
    await t.webhookRefund(id, 300, on(3));
    await t.risk('payment.dispute_lost', id, yen(50));
    await t.risk('payment.refund_failed', id, { amount: 350, occurredAt: on(2) });
    expect(await read()).toMatchObject({ status: 'refunded', sales: 0 });
    expect(await t.gaps()).toEqual([]);
    expect(
      (await t.core.listTodos()).filter((todo) => 'orderId' in todo && todo.orderId === id),
    ).toEqual([]);
    // 負けた人の購入は、どの順で届いても止める。
    expect(
      await t.db.query.users.findFirst({ where: eq(schema.users.id, player.userId) }),
    ).toMatchObject({ purchasesBlockedAt: expect.any(Date) as Date });
  });

  test('TC-267-36: 二重に払われた支払いの一部だけを返しても、元の支払いの残りを返したとは見ない', async () => {
    for (const isDone of [false, true]) {
      const t = await shop();
      const { id, read } = await t.buy();
      const second = { paymentId: `pay_second_${id}` };
      await notify(t.core, 'fake', t.webhook('payment.succeeded', id, 350, second));
      await t.risk('payment.dispute_lost', id, yen(50));
      if (isDone) await t.refund(id, 300);
      expect(
        await notify(t.core, 'fake', t.webhook('payment.refunded', id, 300, second)),
      ).toMatchObject({ reason: 'amount_mismatch' });
      expect(await read()).toMatchObject({ sales: isDone ? 0 : 300 });
    }
  });

  test('TC-267-37: 番号のない負けの知らせは、番号のある分と合わせて1件に数える', async () => {
    const t = await shop();
    const { id, read } = await t.buy();
    await t.risk('payment.dispute_lost', id, { amount: 50, currency: 'JPY' });
    await t.risk('payment.dispute_lost', id, yen(50));
    expect(await read()).toMatchObject({ sales: 300 });
  });

  test('TC-267-38: 残りまで返したあとで届いた別の申し立ても、期限と一緒に知らせる', async () => {
    const t = await shop();
    const { id } = await t.buy();
    await t.risk('payment.dispute_lost', id, yen(50));
    await t.refund(id, 300);
    const respondBy = new Date('2031-03-04T23:30:00Z');
    expect(await t.risk('payment.disputed', id, { ...yen(100, 'dp_2'), respondBy })).toMatchObject({
      status: 'needs_review',
      reason: 'disputed_after_refund',
    });
    expect(t.alerts).toContainEqual({
      ...{ kind: 'disputed', orderId: id, respondBy: respondBy.toISOString() },
    });
  });

  test('TC-267-13: 振込のプログラムは、会社の記録にある額のとおりに、残りだけを振り込む', async () => {
    const t = await shop();
    const { id } = await t.buy();
    await t.risk('payment.disputed', id, yen(50));
    await t.risk('payment.dispute_lost', id, yen(50));
    const [payout] = await t.settle(FEB);
    await t.approve(payout?.id ?? '');
    const rules = { ...payoutRules, terms };
    await t.payOut({ rules });
    const tomorrow = new Date(Date.now() + 24 * 60 * 60_000);
    expect(await t.payOut({ rules, now: () => tomorrow })).toMatchObject({
      ...{ stopped: [], held: [], sent: [payout?.id] },
    });
    expect(payout).toMatchObject({ gross: 300, amount: 240 });
  });
});

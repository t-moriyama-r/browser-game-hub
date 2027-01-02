/** 枠を押さえたときに品を渡し、あとから引き落とすか、放すかを決める。 */
import { eq, inArray } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { CoreOptions, OperatorAlert } from '@game-api/core';
import { schema } from '@game-api/db';
import { tellBuyers } from '../packages/core/src/tell-buyers.ts';
import { by, temporaryHarness } from './support/harness.ts';
import { dropOldHolds } from './support/old-sales.ts';
import { checkedGame } from './support/checked-game.ts';
import { complaint, refundRules } from './support/checks.ts';

const { cardHolds, games, itemReports, ledgerTransactions, orders, productVersions, stoppedCards } =
  schema;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

afterEach(() => void vi.useRealTimers());

/** 枠を締めていないところに戻す。 */
const reopen = (db: Awaited<ReturnType<typeof temporaryHarness>>['db'], id: string) =>
  db
    .update(cardHolds)
    .set({ status: 'open', amount: null, currency: null, closedAt: null })
    .where(eq(cardHolds.id, id));

async function shop(options: Partial<CoreOptions> = {}) {
  const alerts: OperatorAlert[] = [];
  const t = await temporaryHarness({
    onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
    ...options,
  });
  await dropOldHolds(t.db);
  await t.db.delete(schema.paymentSweeps);
  const { developer, game } = await t.newGame();
  const player = await t.newPlayer(game.id);
  const capture = t.provider.capture.bind(t.provider);
  const cut = () => void (t.provider.capture = () => Promise.reject(new Error('offline')));
  const mend = () => void (t.provider.capture = capture);
  const rowOf = async (id: string) => {
    const row = await t.db.query.orders.findFirst({ where: eq(orders.id, id) });
    if (!row) throw new Error('no order');
    return row;
  };
  const holdOf = async (id: string) => {
    const hold = await t.db.query.cardHolds.findFirst({ where: eq(cardHolds.id, id) });
    if (!hold) throw new Error('no hold');
    return hold;
  };
  const start = async (product = 'stage2', who = player) => {
    const order = await t.order(who, product);
    await t.core.startCheckout(who.userId, order.id);
    return order;
  };
  /** 枠を押さえたところで、引き落とすかどうかを決めないまま止める。 */
  const holdOpen = async (
    product = 'stage2',
    {
      who = player,
      card,
      holdUntil,
    }: { who?: typeof player; card?: string; holdUntil?: Date } = {},
  ) => {
    const order = await start(product, who);
    cut();
    await t.authorize(order.id, order.amount, 'JP', card, { holdUntil }).catch(() => undefined);
    mend();
    await reopen(t.db, order.id);
    return order;
  };
  const sales = (id: string) => t.db.$count(ledgerTransactions, eq(ledgerTransactions.orderId, id));
  const startedAt = Date.now();
  const at = (ms: number) => void vi.useFakeTimers({ toFake: ['Date'], now: startedAt + ms });
  const settle = () => t.core.settleCardHolds();
  const statusOf = async (id: string) =>
    (await t.core.getOrder(id, { playerId: player.id })).status;
  return {
    ...{
      ...t,
      alerts,
      developer,
      game,
      player,
      cut,
      mend,
      rowOf,
      holdOf,
      start,
      holdOpen,
      sales,
      at,
    },
    ...{ settle, statusOf },
  };
}

/** 中身の確認が動くゲームで、品を渡し、枠を締めずに止めた購入。 */
async function heldGame(rules: Parameters<typeof checkedGame>[0] = {}) {
  const s = await checkedGame(rules);
  await s.passed();
  const startedAt = Date.now();
  const at = (ms: number) => void vi.useFakeTimers({ toFake: ['Date'], now: startedAt + ms });
  const player = await s.newPlayer(s.game.id);
  const order = await s.order(player, 'stage2');
  await s.core.startCheckout(player.userId, order.id);
  const capture = s.provider.capture.bind(s.provider);
  s.provider.capture = () => Promise.reject(new Error('offline'));
  const more = { holdUntil: new Date(startedAt + 7 * DAY) };
  await s.authorize(order.id, order.amount, 'JP', undefined, more).catch(() => undefined);
  s.provider.capture = capture;
  await reopen(s.db, order.id);
  const rowOf = () => s.db.query.orders.findFirst({ where: eq(orders.id, order.id) });
  expect(await rowOf()).toMatchObject({ status: 'checking' });
  return { s, at, player, order, rowOf };
}

describe('枠を押さえてから、引き落とすまで', { timeout: 30_000 }, () => {
  test('TC-264-01: 枠を押さえたらすぐに品が使え、台帳と控えは、引き落とした知らせで1回だけ書く', async () => {
    const s = await shop();
    const order = await s.start('potions');
    await s.authorize(order.id, order.amount, 'JP');
    expect(await s.quantities(s.player.id)).toEqual({ potion: 5 });
    expect(await s.rowOf(order.id)).toMatchObject({ status: 'checking', paidAt: null });
    expect(await s.holdOf(order.id)).toMatchObject({ status: 'closing', amount: order.amount });
    expect(s.provider.captured).toEqual([`pay_${order.id}`]);
    expect(await s.sales(order.id)).toBe(0);
    await s.core.deliverMails();
    expect(s.sent).toEqual([]);
    // ゲームと買った人には、支払い済みと同じに見える。
    expect(await s.statusOf(order.id)).toBe('paid');

    await s.pay(order.id, order.amount);
    await s.pay(order.id, order.amount);
    expect(await s.quantities(s.player.id)).toEqual({ potion: 5 });
    expect((await s.rowOf(order.id)).status).toBe('paid');
    expect((await s.holdOf(order.id)).status).toBe('captured');
    expect(await s.sales(order.id)).toBe(1);
    await s.core.deliverMails();
    expect(s.sent).toHaveLength(1);
  });

  test('TC-264-02: ガチャも、枠を押さえたときに1回だけ引く', async () => {
    const s = await shop();
    const order = await s.start('gacha');
    await s.authorize(order.id, order.amount, 'JP');
    const first = await s.core.getOrder(order.id, { playerId: s.player.id });
    expect(first.received).toHaveLength(order.draws ?? 1);
    await s.pay(order.id, order.amount);
    expect(await s.core.getOrder(order.id, { playerId: s.player.id })).toEqual(first);
  });

  test('TC-264-03: 引き落としを頼む途中で止まっても、やり直して、1回だけ売れたことになる', async () => {
    const s = await shop();
    const order = await s.start();
    s.cut();
    await expect(s.authorize(order.id, order.amount, 'JP')).rejects.toThrow('offline');
    // 品はもう渡してある。通知が送り直されても、見回りでも、続きから進む。
    expect(await s.quantities(s.player.id)).toEqual({ stage2: 1 });
    s.mend();
    await s.settle();
    expect(s.provider.captured).toEqual([]);
    s.at(3 * MINUTE);
    await s.settle();
    await s.authorize(order.id, order.amount, 'JP');
    expect(new Set(s.provider.captured)).toEqual(new Set([`pay_${order.id}`]));
    expect(s.provider.released).toEqual([]);
    await s.pay(order.id, order.amount);
    expect(await s.quantities(s.player.id)).toEqual({ stage2: 1 });
    expect(await s.sales(order.id)).toBe(1);
  });

  test('TC-264-04: 引き落とす前に枠が切れたら、品を取り消し、台帳には何も書かない', async () => {
    const s = await shop();
    const order = await s.start();
    s.provider.capture = () => Promise.resolve(false);
    const result = await s.authorize(order.id, order.amount, 'JP');
    expect(result).toEqual({ status: 'ignored', reason: 'expired' });
    expect(await s.rowOf(order.id)).toMatchObject({ status: 'canceled', refusedReason: 'expired' });
    expect((await s.holdOf(order.id)).status).toBe('expired');
    expect(await s.quantities(s.player.id)).toEqual({});
    expect(await s.statusOf(order.id)).toBe('refunded');
    expect(await s.sales(order.id)).toBe(0);
    // 切れたはずの枠から引き落とされていたら、品を戻して売上を書き、運営が見る。
    await s.pay(order.id, order.amount);
    expect(await s.rowOf(order.id)).toMatchObject({
      ...{ status: 'paid', reviewReason: 'paid_after_cancel', refundRequestedAt: null },
    });
    expect(await s.holdOf(order.id)).toMatchObject({ status: 'captured', amount: order.amount });
    expect(await s.quantities(s.player.id)).toEqual({ stage2: 1 });
    expect(await s.sales(order.id)).toBe(1);
  });

  test('TC-264-05: 放すと決めたら、枠を放して品を取り消す。一度決めたら、引き落としには変わらない', async () => {
    const s = await shop();
    const order = await s.holdOpen();
    await s.core.requestRefund(order.id, by('間違えて買った'));
    // 品はすぐに消え、枠を放すのは見回りが頼む。
    expect(await s.quantities(s.player.id)).toEqual({});
    expect(await s.holdOf(order.id)).toMatchObject({ status: 'closing', amount: 0 });
    // 決めたあとに枠の知らせが送り直されても、引き落とさない。
    await s.authorize(order.id, order.amount, 'JP');
    s.at(2 * DAY);
    await s.settle();
    await s.settle();
    expect(s.provider.captured).toEqual([]);
    expect(new Set(s.provider.released)).toEqual(new Set([`pay_${order.id}`]));
    expect((await s.holdOf(order.id)).status).toBe('released');
    expect(await s.rowOf(order.id)).toMatchObject({
      ...{ status: 'canceled', refusedReason: 'by_operator', refundRequestedAt: null },
    });
    expect(await s.quantities(s.player.id)).toEqual({});
    expect(await s.sales(order.id)).toBe(0);
    // また買える。
    expect((await s.buy(s.player, 'stage2')).status).toBe('paid');
  });

  test('TC-264-06: 放すと決めたのに、もう引き落とされていたら、返金に回す', async () => {
    const s = await shop();
    const order = await s.holdOpen();
    await s.provider.capture(`pay_${order.id}`);
    await s.core.requestRefund(order.id, by('間違えて買った'));
    await s.settle();
    expect(s.provider.released).toEqual([]);
    expect((await s.rowOf(order.id)).status).toBe('canceled');
    await s.pay(order.id, order.amount);
    expect(await s.rowOf(order.id)).toMatchObject({ status: 'paid', refundCause: 'operator' });
    expect(await s.refundsAsked()).toEqual([{ orderId: order.id, amount: order.amount }]);
    // 運営の画面では、ふつうの返金と同じに進み具合が出る。もう一度押しても、依頼は1つのまま。
    expect((await s.core.findOrders(order.id))[0]?.refund).toBe('requested');
    const { refundRequestedAt } = await s.rowOf(order.id);
    await s.core.requestRefund(order.id, by('もう一度'));
    expect((await s.rowOf(order.id)).refundRequestedAt).toEqual(refundRequestedAt);
    await s.refund(order.id, order.amount);
    expect(await s.quantities(s.player.id)).toEqual({});
    await expect(s.core.auditLedger()).resolves.not.toThrow();
  });

  test('TC-264-07: 決められないまま24時間たてば引き落とす。枠の期限が近ければ、その1日前までに決める', async () => {
    const s = await shop();
    const long = await s.holdOpen('potions');
    const short = await s.holdOpen('potions', { holdUntil: new Date(Date.now() + 36 * HOUR) });
    await s.settle();
    s.at(11 * HOUR);
    await s.settle();
    expect(s.provider.captured).toEqual([]);
    s.at(12 * HOUR + MINUTE);
    await s.settle();
    expect(s.provider.captured).toEqual([`pay_${short.id}`]);
    expect(s.alerts.filter(({ kind }) => kind === 'payment_stuck')).toEqual([]);
    s.at(DAY + MINUTE);
    await s.settle();
    expect(s.provider.captured).toContain(`pay_${long.id}`);
  });

  test('TC-264-08: 期限を過ぎても引き落とせない購入は、1回だけ運営に知らせる', async () => {
    const s = await shop();
    const order = await s.holdOpen();
    s.cut();
    s.at(DAY + MINUTE);
    await expect(s.settle()).rejects.toThrow();
    expect(s.alerts).toEqual([]);
    s.at(DAY + 2 * HOUR);
    await expect(s.settle()).rejects.toThrow();
    await expect(s.settle()).rejects.toThrow();
    expect(s.alerts).toEqual([{ kind: 'payment_stuck', orderId: order.id }]);
    // 品を渡してあるので、「品が付かない」の知らせは出ない。
    s.mend();
    await s.core.recoverPayments();
    expect(s.alerts.filter(({ kind }) => kind === 'payment_stuck')).toHaveLength(1);
  });

  test('TC-264-32: 締められない枠が1つあっても、ほかの枠は締めて引き落とす', async () => {
    const s = await shop();
    const stuck = await s.holdOpen('potions');
    const [other, fine] = [await s.holdOpen('potions'), await s.holdOpen('potions')];
    // 2つの注文を1つの枠に入れ、合計が書けない大きさになるようにする。
    const huge = { amount: 2_000_000_000, holdId: stuck.id };
    const both = inArray(orders.id, [stuck.id, other.id]);
    await s.db.update(orders).set(huge).where(both);
    s.at(DAY + MINUTE);
    await expect(s.settle()).rejects.toThrow();
    expect((await s.holdOf(stuck.id)).status).toBe('open');
    expect(s.provider.captured).toEqual([`pay_${fine.id}`]);
    await s.db.update(orders).set({ amount: fine.amount }).where(both);
  });

  test('TC-264-09: 引き落とした知らせが届かなくても、取り直して台帳に1回だけ書く', async () => {
    const s = await shop();
    const order = await s.start();
    await s.authorize(order.id, order.amount, 'JP');
    s.provider.signedEvent({
      ...{ type: 'payment.succeeded', orderId: order.id, amount: order.amount },
    });
    s.at(20 * MINUTE);
    await s.core.recoverPayments();
    await s.core.recoverPayments();
    expect((await s.rowOf(order.id)).status).toBe('paid');
    expect(await s.sales(order.id)).toBe(1);
    expect(await s.quantities(s.player.id)).toEqual({ stage2: 1 });
  });
});

describe('決める前の購入に起きること', { timeout: 30_000 }, () => {
  test('TC-264-10: 確認中の購入も、会員、カード、開発者の上限に数える', async () => {
    const s = await shop({ monthlyLimit: 250 });
    await s.holdOpen('potions');
    await s.holdOpen('potions');
    await expect(s.order(s.player, 'potions')).rejects.toMatchObject({
      code: 'purchase_not_allowed',
    });
    const c = await shop({ cardRule: { monthlyLimit: 250, stopDays: 365, savedPerDay: null } });
    for (let i = 0; i < 2; i += 1) {
      await c.holdOpen('potions', { who: await c.newPlayer(c.game.id), card: 'same' });
    }
    const third = await c.start('potions', await c.newPlayer(c.game.id));
    expect(await c.authorize(third.id, third.amount, 'JP', 'same')).toEqual({
      ...{ status: 'ignored', reason: 'card_limit' },
    });
    const d = await shop();
    await d.core.setMonthlySalesLimit(d.developer.developerId, 250, by());
    await d.holdOpen('potions');
    await d.holdOpen('potions', { who: await d.newPlayer(d.game.id) });
    const last = await d.newPlayer(d.game.id);
    await expect(d.start('potions', last)).rejects.toThrow();
  });

  test('TC-264-11: 月末に枠を押さえ、翌月に引き落としても、押さえた月の分として数える', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-30T23:50:00+09:00') });
    const s = await shop({ monthlyLimit: 150 });
    const order = await s.holdOpen('potions');
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-07-01T00:10:00+09:00') });
    await s.pay(order.id, order.amount);
    expect((await s.rowOf(order.id)).status).toBe('paid');
    // 動かずに返した分も開発者の上限に数えるが、枠を押さえた月に入れる。
    await s.db.update(orders).set({ refundCause: 'broken' }).where(eq(orders.id, order.id));
    await s.refund(order.id, order.amount);
    await s.db
      .update(schema.developers)
      .set({ monthlySalesLimit: 150 })
      .where(eq(schema.developers.id, s.developer.developerId));
    expect((await s.buy(s.player, 'potions')).status).toBe('paid');
  });

  test('TC-264-12: 不正利用の警告か申し立てが届いたら、枠を放して品を取り消す。申し立てのカードは止める', async () => {
    const s = await shop();
    for (const type of ['payment.fraud_warning', 'payment.disputed'] as const) {
      const order = await s.holdOpen('potions', { who: await s.newPlayer(s.game.id) });
      await s.risk(type, order.id);
      await s.settle();
      expect(await s.rowOf(order.id)).toMatchObject({
        status: 'canceled',
        refusedReason: 'warned',
      });
      expect(s.provider.released).toContain(`pay_${order.id}`);
      expect(await s.db.$count(stoppedCards, eq(stoppedCards.orderId, order.id))).toBe(
        type === 'payment.disputed' ? 1 : 0,
      );
    }
    expect(await s.refundsAsked()).toEqual([]);
  });

  test('TC-264-13: 引き落としを頼んだあとに届いた申し立ては、引き落とした知らせのあとで扱う', async () => {
    const s = await shop();
    const order = await s.start();
    await s.authorize(order.id, order.amount, 'JP');
    await s.risk('payment.disputed', order.id, { disputeId: 'dp_1' });
    expect((await s.rowOf(order.id)).status).toBe('checking');
    await s.pay(order.id, order.amount);
    expect((await s.rowOf(order.id)).status).toBe('disputed');
    expect(await s.quantities(s.player.id)).toEqual({});
  });

  test('TC-264-14: 退会したら、決める前の枠を放す。引き落とすと決めた分は、そのまま引き落とす', async () => {
    const s = await shop();
    const open = await s.holdOpen('potions');
    const decided = await s.start('stage2');
    await s.authorize(decided.id, decided.amount, 'JP');
    await s.core.deleteMe(s.player.userId, () => Promise.resolve(null));
    await s.settle();
    expect(await s.rowOf(open.id)).toMatchObject({ status: 'canceled', refusedReason: 'left' });
    expect(s.provider.released).toEqual([`pay_${open.id}`]);
    await s.pay(decided.id, decided.amount);
    expect((await s.rowOf(decided.id)).status).toBe('paid');
  });

  test('TC-264-15: 確認中に「使えない」が届けば、答えが出るまで引き落とさない。枠の期限の1日前になったら放す', async () => {
    const { s, at, player, order, rowOf } = await heldGame();
    await s.core.reportOrder(player.userId, order.id, complaint);
    await s.db
      .update(itemReports)
      .set({ status: 'person', cause: 'not_sure' })
      .where(eq(itemReports.orderId, order.id));
    // 引き落とす前でも、運営の一覧に出る。
    expect(await s.core.listTodos()).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'report', seen: [order.id] })]),
    );
    for (const days of [1, 3, 5]) {
      at(days * DAY + HOUR);
      await s.core.settleCardHolds();
    }
    expect((await rowOf())?.status).toBe('checking');
    at(6 * DAY + MINUTE);
    await s.core.settleCardHolds();
    expect(await rowOf()).toMatchObject({ status: 'canceled', refusedReason: 'unusable' });
    // 答えを待っていた「使えない」も、ここで片付く。
    const report = await s.db.query.itemReports.findFirst({
      where: eq(itemReports.orderId, order.id),
    });
    expect(report?.status).toBe('refunded');
    expect(s.provider.captured).toEqual([]);
  });

  test('TC-264-30: 動かないと確かめた品は、引き落とす前なら、返金の上限を超える額でもすぐに取り消す', async () => {
    const { s, player, order, rowOf } = await heldGame({
      refunds: { ...refundRules, perOrder: 299 },
    });
    await s.core.reportOrder(player.userId, order.id, complaint);
    s.answers.stage2 = 'broken';
    s.seen.stage2 = false;
    await s.core.runChecks();
    expect(await rowOf()).toMatchObject({ status: 'canceled', refusedReason: 'unusable' });
    await s.core.settleCardHolds();
    expect(s.provider.released).toEqual([`pay_${order.id}`]);
    expect(await s.refundsAsked()).toEqual([]);
  });

  test('TC-264-31: 締める直前に「使えない」が届いても、枠の期限まで間があれば、答えを待つ', async () => {
    const { s, at, player, order, rowOf } = await heldGame();
    await s.core.reportOrder(player.userId, order.id, complaint);
    const report = eq(itemReports.orderId, order.id);
    await s.db.update(itemReports).set({ status: 'answered' }).where(report);
    at(DAY + HOUR);
    let settling = Promise.resolve();
    await s.db.transaction(async (tx) => {
      await tx.select().from(orders).where(eq(orders.id, order.id)).for('update');
      settling = s.core.settleCardHolds();
      await new Promise((resolve) => setTimeout(resolve, 200));
      await tx.update(itemReports).set({ status: 'person' }).where(report);
    });
    await settling;
    expect((await rowOf())?.status).toBe('checking');
    expect(s.provider.released).toEqual([]);
    expect(s.provider.captured).toEqual([]);
  });

  test('TC-264-16: 確認中の購入は、振り込まず、購入履歴には支払い済みと出す', async () => {
    const s = await shop();
    const order = await s.holdOpen('potions');
    const { orders: history } = await s.core.listHistory(s.player.userId);
    expect(history[0]).toMatchObject({ id: order.id, status: 'paid', refused: null });
    const [shown] = await s.core.findOrders(order.id);
    expect(shown).toMatchObject({ status: 'checking', refund: 'available' });
    await s.core.settlePayouts(new Date(Date.now() + 40 * DAY));
    expect(await s.core.listPayouts(s.developer.developerId)).toEqual([]);
  });

  test('TC-264-17: 引き落とした知らせより先に届いた不正利用の警告も、知らせのあとで返金する', async () => {
    const s = await shop();
    const order = await s.start();
    await s.authorize(order.id, order.amount, 'JP');
    await s.risk('payment.fraud_warning', order.id);
    expect((await s.rowOf(order.id)).status).toBe('checking');
    await s.pay(order.id, order.amount);
    expect(await s.refundsAsked()).toEqual([{ orderId: order.id, amount: order.amount }]);
    expect((await s.rowOf(order.id)).refundCause).toBe('warning');
  });

  test('TC-264-18: 引き落とすと決めたあとの返金の知らせには、買った日時を書く', async () => {
    const s = await shop();
    const order = await s.start();
    await s.authorize(order.id, order.amount, 'JP');
    await s.core.requestRefund(order.id, by('間違えて買った'));
    await s.core.deliverMails();
    expect(s.sent.length).toBeGreaterThan(0);
    for (const { text } of s.sent) expect(text).not.toContain('Invalid');
  });

  test('TC-264-20: 同じ枠の知らせを2つ同時に処理し、片方が断っても、品だけが残ることはない', async () => {
    const s = await shop();
    const order = await s.start();
    const stop = (salesStoppedAt: Date | null) =>
      s.db
        .update(games)
        .set({ salesStoppedAt, salesStoppedBy: salesStoppedAt && 'operator' })
        .where(eq(games.id, s.game.id));
    await stop(new Date());
    const release = s.provider.cancelAuthorization.bind(s.provider);
    // 断ったほうが枠を放す直前に、もう片方が品を渡す。
    s.provider.cancelAuthorization = async (paymentId) => {
      s.provider.cancelAuthorization = release;
      await stop(null);
      s.cut();
      await s.authorize(order.id, order.amount, 'JP').catch(() => undefined);
      expect(await s.quantities(s.player.id)).toEqual({ stage2: 1 });
      return release(paymentId);
    };
    await s.authorize(order.id, order.amount, 'JP');
    s.provider.capture = () => Promise.resolve(false);
    s.at(3 * MINUTE);
    await s.settle();
    expect((await s.rowOf(order.id)).status).toBe('canceled');
    expect(await s.quantities(s.player.id)).toEqual({});
    expect(await s.sales(order.id)).toBe(0);
  });

  test('TC-264-33: 取り消した購入の知らせが送り直されても、同じ枠の残りの品はそのまま使える', async () => {
    const s = await shop();
    const [canceled, rest] = [await s.holdOpen('potions'), await s.holdOpen('stage2')];
    await s.db.update(orders).set({ holdId: canceled.id }).where(eq(orders.id, rest.id));
    await s.core.requestRefund(canceled.id, by('間違えて買った'));
    expect(await s.authorize(canceled.id, canceled.amount, 'JP')).toEqual({
      ...{ status: 'ignored', reason: 'by_operator' },
    });
    expect(s.provider.released).toEqual([]);
    expect((await s.holdOf(canceled.id)).status).toBe('open');
    expect(await s.quantities(s.player.id)).toEqual({ stage2: 1 });
  });

  test('TC-264-21: 取り消した購入には、もう一度返金を頼めず、代金をいただかないことを1通だけ知らせる', async () => {
    const s = await shop();
    const order = await s.holdOpen();
    await s.core.requestRefund(order.id, by('間違えて買った'));
    await expect(s.core.requestRefund(order.id, by('もう一度'))).rejects.toMatchObject({
      code: 'conflict',
    });
    expect((await s.rowOf(order.id)).refundRequestedAt).toBeNull();
    await s.settle();
    await s.core.deliverMails();
    const told = s.sent.filter(({ text }) => text.includes(order.id));
    expect(told.map(({ subject }) => subject)).toEqual(['【テスト】代金はいただきません']);
    expect(told[0]?.text).toContain('次の購入を取り消しました');
    expect((await s.rowOf(order.id)).status).toBe('canceled');
  });

  test('TC-264-22: 見回りの途中で品を渡せた購入は、「品が付かない」と知らせない', async () => {
    const s = await shop();
    const order = await s.start();
    const before = new Date(Date.now() - 2 * HOUR);
    await s.db
      .update(orders)
      .set({ submittedAt: before, paymentSeenAt: before })
      .where(eq(orders.id, order.id));
    let isAsked = false;
    s.provider.checkoutState = async () => {
      isAsked = true;
      await s.authorize(order.id, order.amount, 'JP');
      return 'paid';
    };
    await s.core.recoverPayments();
    expect(isAsked).toBe(true);
    expect(s.alerts).toEqual([]);
    expect(await s.rowOf(order.id)).toMatchObject({ status: 'checking', paymentCheckedAt: null });
  });

  test('TC-264-23: 確認中の購入をした人にも、品が使えないかもしれないと知らせる', async () => {
    const s = await shop();
    const since = new Date(Date.now() - MINUTE);
    const order = await s.holdOpen();
    const version = await s.db.query.productVersions.findFirst({
      where: eq(productVersions.id, (await s.rowOf(order.id)).productVersionId),
    });
    // 枠を放すと決めた人には送らない。
    const released = await s.holdOpen('stage2', { who: await s.newPlayer(s.game.id) });
    await s.core.requestRefund(released.id, by('間違えて買った'));
    await s.db.transaction((tx) => tellBuyers(tx, s.game.id, version?.productId ?? '', since));
    await s.core.deliverMails();
    const told = s.sent.filter(({ subject }) => subject.includes('使えないかもしれません'));
    expect(told).toHaveLength(1);
  });

  test('TC-264-24: もう引き落とされていた購入への申し立ては、放すと決める前に届いても、あとに届いても、見落とさない', async () => {
    const s = await shop();
    const early = await s.holdOpen('potions');
    await s.provider.capture(`pay_${early.id}`);
    await s.risk('payment.disputed', early.id, { disputeId: 'dp_1' });
    expect((await s.rowOf(early.id)).status).toBe('canceled');
    await s.settle();
    await s.pay(early.id, early.amount);
    expect((await s.rowOf(early.id)).status).toBe('disputed');

    const who = await s.newPlayer(s.game.id);
    const late = await s.holdOpen('potions', { who });
    await s.provider.capture(`pay_${late.id}`);
    await s.core.requestRefund(late.id, by('間違えて買った'));
    await s.settle();
    await s.risk('payment.disputed', late.id, { disputeId: 'dp_2' });
    await s.risk('payment.dispute_lost', late.id, { disputeId: 'dp_2' });
    await s.pay(late.id, late.amount);
    // 申し立てでお金が戻った注文は返金済みになり、返金をもう一度は頼まない。
    expect((await s.rowOf(late.id)).status).toBe('refunded');
    expect(await s.quantities(who.id)).toEqual({});
    await expect(s.core.auditLedger()).resolves.not.toThrow();
  });

  test('TC-264-25: 枠を放した購入への「使えない」には、「動いています」と答えない', async () => {
    const s = await checkedGame();
    await s.passed();
    const capture = s.provider.capture.bind(s.provider);
    s.provider.capture = () => Promise.reject(new Error('offline'));
    const made = [];
    for (const status of ['checking', 'person'] as const) {
      const player = await s.newPlayer(s.game.id);
      const order = await s.order(player, 'stage2');
      await s.core.startCheckout(player.userId, order.id);
      await s.authorize(order.id, order.amount, 'JP').catch(() => undefined);
      await reopen(s.db, order.id);
      await s.core.reportOrder(player.userId, order.id, complaint);
      const verdict = status === 'checking' ? 'works' : 'unsure';
      await s.db
        .update(itemReports)
        .set({ status, verdict })
        .where(eq(itemReports.orderId, order.id));
      await s.core.requestRefund(order.id, by('間違えて買った'));
      made.push({ player, order });
    }
    s.provider.capture = capture;
    await s.core.runChecks();
    await s.core.settleCardHolds();
    for (const { order, player } of made) {
      // 購入履歴では、返金と同じに見える。
      const { orders: history } = await s.core.listHistory(player.userId);
      expect(history[0]).toMatchObject({ status: 'refunded', report: null });
      const report = await s.db.query.itemReports.findFirst({
        where: eq(itemReports.orderId, order.id),
      });
      expect(report?.status).toBe('refunded');
    }
    await s.core.deliverMails();
    expect(s.sent.filter(({ subject }) => subject.includes('動'))).toEqual([]);

    // 答えたあとで、もう一度「まだ使えない」が届いていた分も、次に運営が答えるときに片付く。
    const again = made[0]?.order.id ?? '';
    await s.db
      .update(itemReports)
      .set({ status: 'person', settledAt: null })
      .where(eq(itemReports.orderId, again));
    const [other] = await s.report();
    await s.db
      .update(itemReports)
      .set({ status: 'person', cause: 'not_sure' })
      .where(eq(itemReports.orderId, other?.order.id ?? ''));
    const seen = [other?.order.id ?? ''];
    await s.core.settleReports(await s.productId('stage2'), { answer: 'works', seen }, by());
    const report = await s.db.query.itemReports.findFirst({
      where: eq(itemReports.orderId, again),
    });
    expect(report?.status).toBe('refunded');
  });
});

/** 確かめが要る売上の、振込の保留。条件の境目と、決めたあとに1回だけ振り込むことを確かめる。 */
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { and, eq, inArray } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import type { TodoView } from '@game-api/contracts';
import type { HoldRule, OperatorAlert } from '@game-api/core';
import { schema } from '@game-api/db';
import { by, payoutRules, temporaryHarness } from './support/harness.ts';

const { auditLogs, orders } = schema;
const cost = { fixed: 0, percent: 0 };
const terms = { JP: { minimum: 1, cost }, other: { minimum: 1, cost } };
const perGame: HoldRule = { per: 'game', minutes: 10, sales: 3, amount: 1_000_000 };
const perMember: HoldRule = { per: 'member', minutes: 10, sales: 3, amount: 1_000_000 };
const at = (time: string, date = '2026-01-10') => new Date(`${date}T${time}+09:00`);
const FEB = at('12:00:00', '2026-02-28');
const MAR = at('12:00:00', '2026-03-31');
const products = Object.fromEntries(
  [1_000, 700, 300].map((price) => [`p${price}`, { name: `${price}円`, price }]),
);

async function shop(payoutHolds: HoldRule[] = [perGame], options = {}) {
  const alerts: OperatorAlert[] = [];
  const t = await temporaryHarness({
    ...{ payoutHolds, payoutRules: { ...payoutRules, terms } },
    onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
    ...options,
  });
  const { developer, game } = await t.newGame({ products });
  const { developerId } = developer;
  const sell = async (
    paidAt: Date,
    {
      price = 1_000,
      gameId = game.id,
      userId,
    }: { price?: number; gameId?: string; userId?: string } = {},
  ) => {
    const { id } = await t.buy(await t.newPlayer(gameId, userId), `p${price}`);
    await t.db.update(orders).set({ paidAt }).where(eq(orders.id, id));
    return id;
  };
  const settle = async (now: Date) =>
    (await t.core.settlePayouts(now)).filter((payout) => payout.developerId === developerId);
  const shown = async (gameId = game.id) =>
    (await t.core.listTodos()).find(
      (todo): todo is Extract<TodoView, { kind: 'hold' }> =>
        todo.kind === 'hold' && todo.id === gameId,
    );
  /** 渡した画面で見えていたとおりに決める。なければ、いま開いた画面で決める。 */
  const decide = async (
    answer: 'release' | 'refund',
    seen?: { seenUntil: string; stoppedAt: string | null },
  ) => {
    const { seenUntil, stoppedAt } = seen ?? (await shown()) ?? { seenUntil: 0, stoppedAt: null };
    await t.core.settleHolds(
      game.id,
      {
        ...{ answer, until: new Date(seenUntil) },
        stoppedAt: stoppedAt === null ? null : new Date(stoppedAt),
      },
      by('確かめた'),
    );
  };
  const heldOf = async (...ids: string[]) =>
    new Set(
      (await t.db.query.orders.findMany({ where: inArray(orders.id, ids) }))
        .filter(({ payoutHold }) => payoutHold !== null)
        .map(({ id }) => ids.indexOf(id)),
    );
  return { ...t, alerts, developer, developerId, game, sell, settle, shown, decide, heldOf };
}

describe('集中して売れた分', () => {
  test('TC-53-01: 保留の分は締めの振込に入らず、解くと次の振込に1回だけ入る', async () => {
    const t = await shop();
    for (const time of ['12:00:00', '12:04:00', '12:09:00']) await t.sell(at(time));
    await t.sell(at('15:00:00'), { price: 300 });
    expect(await t.settle(FEB)).toMatchObject([{ gross: 300 }]);
    expect(await t.shown()).toMatchObject({
      ...{ reasons: [{ reason: 'many_sales', count: 3 }], people: 3, amount: 3_000 },
      gameName: t.game.name,
    });
    expect(t.alerts).toEqual([{ kind: 'sales_held', gameId: t.game.id }]);
    expect(await t.core.viewSales(t.developerId)).toMatchObject({ unpaid: 2_400, held: 2_400 });
    // 何度見直しても、新しくは増えず、知らせも1回だけ。
    await Promise.all([t.core.holdSales({ all: true }), t.core.holdSales({ all: true })]);
    expect(t.alerts).toHaveLength(1);

    await t.decide('release');
    expect(await t.shown()).toBeUndefined();
    const [first, second] = await Promise.all([t.settle(MAR), t.settle(MAR)]);
    expect([...first, ...second]).toMatchObject([{ gross: 3_000, amount: 2_400 }]);
    expect(await t.settle(MAR)).toEqual([]);
    expect(await t.core.viewSales(t.developerId)).toMatchObject({ unpaid: 0, held: 0 });
    expect(await t.core.auditLedger()).toEqual([]);
    const log = await t.db.query.auditLogs.findFirst({
      where: and(eq(auditLogs.gameId, t.game.id), eq(auditLogs.action, 'game.payout_released')),
    });
    expect(log?.detail).toEqual({ count: 3, amount: 3_000, reason: '確かめた' });
  });

  test.each([
    ['ちょうど10分の間に3件', perGame, ['12:00:00', '12:05:00', '12:10:00'], [0, 1, 2]],
    ['10分と1秒の間に3件', perGame, ['12:00:00', '12:05:00', '12:10:01'], []],
    ['10分に2件ずつ', perGame, ['12:00:00', '12:09:00', '12:18:00', '12:27:00'], []],
    [
      '前後の離れた分は入れない',
      perGame,
      ['11:49:59', '12:00:00', '12:05:00', '12:10:00', '12:20:01'],
      [1, 2, 3],
    ],
    [
      '続く間は、すべて入れる',
      perGame,
      ['12:00:00', '12:05:00', '12:10:00', '12:15:00', '12:20:00'],
      [0, 1, 2, 3, 4],
    ],
    [
      '件数が少なくても、額に届く',
      { ...perGame, sales: 100, amount: 2_000 },
      ['12:00:00', '12:01:00'],
      [0, 1],
    ],
    ['額に1円届かない', { ...perGame, sales: 100, amount: 2_001 }, ['12:00:00', '12:01:00'], []],
  ] as const)('TC-53-02: %s', async (_, rule, times, held) => {
    const t = await shop([rule]);
    const ids: string[] = [];
    for (const time of times) ids.push(await t.sell(at(time)));
    await t.core.holdSales({ all: true });
    expect(await t.heldOf(...ids)).toEqual(new Set(held));
  });

  test('TC-53-03: ほかのゲームとテスト購入は数えず、返金した分は数えても待たせない。1人の分は、人ごとに数える', async () => {
    const t = await shop([perGame]);
    const { game: other } = await t.newGame({ products });
    const two = [await t.sell(at('12:00:00')), await t.sell(at('12:01:00'))];
    await t.sell(at('12:02:00'), { gameId: other.id });
    const practice = await t.sell(at('12:02:00'));
    const real = await t.db.query.orders.findFirst({ where: eq(orders.id, practice) });
    const isTest = { isTest: true, provider: null, providerReference: null, paymentId: null };
    await t.db.update(orders).set(isTest).where(eq(orders.id, practice));
    await t.core.holdSales({ all: true });
    expect(await t.heldOf(...two, practice)).toEqual(new Set());
    if (real) await t.db.update(orders).set(real).where(eq(orders.id, practice));

    await t.refund(practice, 1_000);
    await t.core.holdSales({ all: true });
    expect(await t.heldOf(...two, practice)).toEqual(new Set([0, 1]));

    const m = await shop([perMember]);
    const buyer = await m.newUser();
    const own: string[] = [];
    for (const [time, price] of [
      ['12:00:00', 1_000],
      ['12:01:00', 700],
      ['12:02:00', 300],
    ] as const) {
      own.push(await m.sell(at(time), { userId: buyer, price }));
      own.push(await m.sell(at(time)));
    }
    await m.core.holdSales({ all: true });
    expect(await m.heldOf(...own)).toEqual(new Set([0, 2, 4]));
    expect(await m.shown()).toMatchObject({
      reasons: [{ reason: 'one_member', count: 3 }],
      people: 1,
    });
  });

  test('TC-53-04: ふだんの見直しでは、直近に売れた分だけを見る。日をまたいでも見落とさない', async () => {
    const t = await shop();
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    const edge = 2 * 24 * 60;
    // 1件目は、見直す日数の境目より少し前。
    const recent = [edge + 6, edge + 3, edge - 3].map(ago);
    const old = [20_000, 20_001, 20_002].map(ago);
    const ids: string[] = [];
    for (const time of [...recent, ...old]) ids.push(await t.sell(time));
    expect(await t.core.holdSales()).toBe(3);
    expect(await t.heldOf(...ids)).toEqual(new Set([0, 1, 2]));
  });

  test('TC-53-12: 振込に入れたあとで条件に届いたら、まだ入れていない分だけを待たせる', async () => {
    const t = await shop();
    const ids = [await t.sell(at('12:00:00')), await t.sell(at('12:01:00'))];
    expect(await t.settle(FEB)).toMatchObject([{ gross: 2_000 }]);
    ids.push(await t.sell(at('12:02:00')));
    await t.core.holdSales({ all: true });
    expect(await t.heldOf(...ids)).toEqual(new Set([2]));
  });
});

describe('販売を止めたゲームの売上', () => {
  test('TC-53-05: 止めている間は振り込まず、再開すると次に入る。止めたままでも、決めれば振り込める', async () => {
    const t = await shop([]);
    await t.sell(at('12:00:00'));
    await t.core.stopSales(t.game.id, by('確かめる'));
    expect(await t.settle(FEB)).toEqual([]);
    expect(await t.shown()).toMatchObject({ reasons: [{ reason: 'stopped', count: 1 }] });
    // 止めたことは、もう知らせてある。
    expect(t.alerts.filter(({ kind }) => kind === 'sales_held')).toEqual([]);
    await t.core.resumeSales(t.game.id, by('問題なし'));
    expect(await t.shown()).toBeUndefined();

    // 解いたあとでもう一度止めたら、決め直す。
    await t.core.stopSales(t.game.id, by('また確かめる'));
    await t.core.holdSales();
    await t.decide('release');
    await t.core.resumeSales(t.game.id, by('問題なし'));
    await t.core.stopSales(t.game.id, by('三たび'));
    // 見直しが動く前でも、開発者の画面には出ている。
    expect(await t.core.viewSales(t.developerId)).toMatchObject({ held: 800 });
    expect(await t.settle(FEB)).toEqual([]);
    expect(await t.shown()).toBeDefined();
    await t.decide('release');
    expect(await t.settle(FEB)).toMatchObject([{ gross: 1_000 }]);
  });

  test('TC-53-06: 再開しても、集中して売れた分は残る。振込の下書きのあとで止めたら、画面で分かる', async () => {
    const t = await shop();
    for (const time of ['12:00:00', '12:01:00', '12:02:00']) await t.sell(at(time));
    await t.sell(at('18:00:00'), { price: 300 });
    await t.core.stopSales(t.game.id, by());
    await t.core.holdSales();
    expect(await t.shown()).toMatchObject({ reasons: [{ reason: 'stopped', count: 4 }] });
    await t.core.holdSales({ all: true });
    await t.core.resumeSales(t.game.id, by());
    expect(await t.shown()).toMatchObject({ reasons: [{ reason: 'many_sales', count: 3 }] });
    const [payout] = await t.settle(FEB);
    expect(payout).toMatchObject({ gross: 300 });
    const listed = async () =>
      (await t.core.listAllPayouts()).find(({ id }) => id === payout?.id)?.hasStopped;
    expect(await listed()).toBe(false);
    await t.core.stopSales(t.game.id, by());
    expect(await listed()).toBe(true);
    // もう振込に入れた分は、保留にはしない。
    await t.core.holdSales({ all: true });
    expect(await t.shown()).toMatchObject({ reasons: [{ reason: 'many_sales', count: 3 }] });
  });

  test('TC-53-07: 振り込んだあとの返金は、止めたゲームの分でも次の振込から引く', async () => {
    const t = await shop([]);
    const { game: other } = await t.newGame({ products });
    await t.db
      .update(schema.games)
      .set({ developerId: t.developerId })
      .where(eq(schema.games.id, other.id));
    const paid = await t.sell(at('12:00:00'));
    expect(await t.settle(FEB)).toMatchObject([{ gross: 1_000 }]);
    await t.core.stopSales(t.game.id, by());
    await t.refund(paid, 1_000);
    const next = at('12:00:00', '2026-02-10');
    await t.sell(next, { gameId: other.id });
    await t.sell(next, { gameId: other.id, price: 700 });
    expect(await t.settle(MAR)).toMatchObject([{ gross: 700 }]);
  });
});

describe('保留の決め方', () => {
  test('TC-53-08: 返金すると、見た分だけが返り、頼めなかった分は保留のまま残る', async () => {
    const t = await shop();
    const ids: string[] = [];
    for (const time of ['12:00:00', '12:01:00', '12:02:00']) ids.push(await t.sell(at(time)));
    await t.core.holdSales({ all: true });
    const seen = await t.shown();
    const late = await t.sell(at('12:03:00'));
    await t.core.holdSales({ all: true });
    const refund = t.provider.refund.bind(t.provider);
    t.provider.refund = (request) =>
      request.orderId === ids[0] ? Promise.reject(new Error('down')) : refund(request);
    await expect(t.decide('refund', seen)).rejects.toThrow('2件は返金を依頼しましたが、1件は');
    t.provider.refund = refund;
    expect(t.provider.refundRequests.map(({ orderId }) => orderId)).toEqual(ids.slice(1));
    expect(await t.shown()).toMatchObject({ amount: 2_000 });
    expect(await t.heldOf(...ids, late)).toEqual(new Set([0, 1, 2, 3]));
    const log = await t.db.query.auditLogs.findFirst({
      where: and(eq(auditLogs.gameId, t.game.id), eq(auditLogs.action, 'game.held_sales_refunded')),
    });
    expect(log?.detail).toEqual({ count: 2, amount: 2_000, failed: 1, reason: '確かめた' });
    for (const id of ids.slice(1)) await t.refund(id, 1_000);
    expect(await t.settle(FEB)).toEqual([]);
    await t.decide('release');
    expect(await t.settle(FEB)).toMatchObject([{ gross: 2_000 }]);
    expect(await t.core.auditLedger()).toEqual([]);
  });

  test('TC-53-09: 2人が同時に別の答えを出しても、返した分は振り込まず、振り込む分は返さない', async () => {
    const t = await shop();
    const ids: string[] = [];
    for (const time of ['12:00:00', '12:01:00', '12:02:00']) ids.push(await t.sell(at(time)));
    await t.core.holdSales({ all: true });
    const seen = await t.shown();
    // 1件目の返金を頼んでいる間に、もう1人が「振り込んでよい」と決める。
    const refund = t.provider.refund.bind(t.provider);
    t.provider.refund = async (request) => {
      t.provider.refund = refund;
      await t.decide('release', seen);
      return refund(request);
    };
    await t.decide('refund', seen);
    const asked = t.provider.refundRequests.map(({ orderId }) => orderId);
    const released = (await t.db.query.orders.findMany({ where: inArray(orders.id, ids) })).filter(
      ({ payoutReleasedAt }) => payoutReleasedAt !== null,
    );
    expect(asked).toEqual([ids[0]]);
    expect(released.map(({ id }) => id).toSorted()).toEqual(ids.slice(1).toSorted());
    for (const id of asked) await t.refund(id, 1_000);
    const paid = (await t.settle(FEB)).reduce((sum, { gross }) => sum + gross, 0);
    expect(paid).toBe(1_000 * released.length);
    await expect(t.decide('release', seen)).rejects.toMatchObject({ code: 'conflict' });
    await expect(t.decide('refund', seen)).rejects.toMatchObject({ code: 'conflict' });
    await expect(
      t.core.settleHolds(
        randomUUID(),
        { answer: 'release', until: new Date(), stoppedAt: null },
        by(),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  test('TC-53-10: 保留が残っている間は、売り始めの上限を外さず、販売をやめた人への最後の振込も待つ', async () => {
    const t = await shop([perGame], {
      sellerRules: { newDeveloperMonthlySales: 1_000_000, stopSalesAfterReports: 2 },
    });
    for (const time of ['12:00:00', '12:01:00', '12:02:00']) await t.sell(at(time));
    await t.sell(at('15:00:00'));
    const send = async (now: Date) => {
      const [payout] = await t.settle(now);
      await t.core.approvePayout(payout?.id ?? '', by());
      await t.payoutEvent({ id: randomUUID(), type: 'payout.paid', payoutId: payout?.id ?? '' });
    };
    const limit = async () => (await t.core.viewSeller(t.developerId)).monthlySalesLimit;
    await send(FEB);
    expect(await limit()).toBe(1_000_000);
    await t.decide('release');
    await send(MAR);
    expect(await limit()).toBeNull();

    const c = await shop([perGame], {
      payoutRules: {
        ...payoutRules,
        terms: { ...terms, JP: { minimum: 5_000, cost } },
      },
    });
    for (const time of ['12:00:00', '12:01:00', '12:02:00']) await c.sell(at(time));
    await c.sell(at('15:00:00'), { price: 300 });
    await c.core.setClosed(c.developer, true);
    expect(await c.settle(FEB)).toEqual([]);
    await c.decide('release');
    expect(await c.settle(FEB)).toMatchObject([{ gross: 3_300 }]);
  });

  test('TC-53-13: 見たあとで販売を止めたら、前の画面からは決められず、止めた分として決め直す', async () => {
    const t = await shop();
    const ids: string[] = [];
    for (const time of ['12:00:00', '12:01:00', '12:02:00']) ids.push(await t.sell(at(time)));
    await t.core.holdSales({ all: true });
    const seen = await t.shown();
    await t.core.stopSales(t.game.id, by());
    await expect(t.decide('release', seen)).rejects.toMatchObject({ code: 'conflict' });
    expect(await t.shown()).toMatchObject({ stoppedAt: expect.any(String) as string });

    // 決めている最中に止めたときも決め直しになるように、押した時刻ではなく、見た時刻で残す。
    await t.core.resumeSales(t.game.id, by());
    const again = await t.shown();
    await t.decide('release');
    const releasedAt = async () =>
      (await t.db.query.orders.findFirst({ where: eq(orders.id, String(ids[0])) }))
        ?.payoutReleasedAt;
    expect((await releasedAt())?.toISOString()).toBe(again?.seenUntil);
    await t.core.stopSales(t.game.id, by());
    expect(await t.settle(FEB)).toEqual([]);
    expect(await t.shown()).toMatchObject({ reasons: [{ reason: 'stopped', count: 3 }] });
    // 先の時刻を送っても、いまより先にはならない。
    const { stoppedAt = null } = (await t.shown()) ?? {};
    await t.decide('release', { seenUntil: '2099-01-01T00:00:00.000Z', stoppedAt });
    expect((await releasedAt())?.getTime()).toBeLessThanOrEqual(Date.now());
    expect(await t.settle(FEB)).toMatchObject([{ gross: 3_000 }]);
  });

  test('TC-53-14: 振り込んだあとの返金が届かずに戻った売上も、止めている間は「要対応」に出る', async () => {
    const t = await shop([]);
    const id = await t.sell(at('12:00:00'));
    expect(await t.settle(FEB)).toMatchObject([{ gross: 1_000 }]);
    await t.core.requestRefund(id, by());
    await t.refund(id, 1_000);
    await t.sell(at('12:00:00', '2026-02-10'));
    await t.sell(at('12:00:00', '2026-02-11'), { price: 300 });
    expect(await t.settle(MAR)).toMatchObject([{ gross: 300 }]);
    await t.risk('payment.refund_failed', id, { amount: 1_000 });
    await t.core.markOrderReviewed(id, by());
    await t.core.stopSales(t.game.id, by());
    await t.core.holdSales({ all: true });
    expect(await t.shown()).toMatchObject({ reasons: [{ reason: 'stopped', count: 1 }] });
    await t.decide('release');
    expect(await t.settle(MAR)).toMatchObject([{ gross: 1_000 }]);
  });

  test('TC-53-15: 運営が1件ずつ開発者に戻した取り分は待たず、保留から返金した分は開発者に残さない', async () => {
    const t = await shop([]);
    const ids = [await t.sell(at('12:00:00')), await t.sell(at('13:00:00'))] as const;
    await t.core.stopSales(t.game.id, by());
    await t.core.holdSales();
    for (const id of ids) {
      await t.core.requestRefund(id, by(), 'broken');
      await t.refund(id, 1_000);
      await t.core.restoreRefundedShare(id, by());
    }
    // 2件目は返金が届かず、また保留に戻る。
    await t.risk('payment.refund_failed', ids[1], { amount: 1_000 });
    await t.core.markOrderReviewed(ids[1], by());
    expect(await t.shown()).toMatchObject({ reasons: [{ reason: 'stopped', count: 1 }] });
    await t.decide('refund');
    await t.refund(ids[1], 1_000);
    expect(await t.settle(FEB)).toMatchObject([{ gross: 1_000 }]);
  });

  test('TC-53-16: 申し立てに勝って戻った分も待たせる。戻る前に開いた画面からは決められない', async () => {
    const t = await shop();
    const ids: string[] = [];
    for (const time of ['12:00:00', '12:01:00', '12:02:00']) ids.push(await t.sell(at(time)));
    for (const id of ids) await t.risk('payment.disputed', id);
    await t.core.holdSales({ all: true });
    // まだ決められないので、知らせも出さない。
    expect(await t.shown()).toBeUndefined();
    expect(t.alerts.filter(({ kind }) => kind === 'sales_held')).toEqual([]);

    await t.risk('payment.dispute_won', String(ids[0]));
    const seen = await t.shown();
    expect(seen).toMatchObject({ reasons: [{ reason: 'many_sales', count: 1 }] });
    await delay(5);
    await t.risk('payment.dispute_won', String(ids[1]));
    await t.decide('release', seen);
    expect(await t.shown()).toMatchObject({ reasons: [{ reason: 'many_sales', count: 1 }] });
  });

  test('TC-53-17: 集中して売れたあとで止めたゲームも、開き直して決めれば振り込む', async () => {
    const t = await shop();
    for (const time of ['12:00:00', '12:01:00', '12:02:00']) await t.sell(at(time));
    await t.core.holdSales({ all: true });
    await delay(5);
    await t.core.stopSales(t.game.id, by());
    await t.decide('release');
    expect(await t.settle(FEB)).toMatchObject([{ gross: 3_000 }]);
  });

  test('TC-53-18: 振り込んだあとの返金が、次の精算の前に届かずに戻ったら、待たせる額はない', async () => {
    const t = await shop([]);
    const id = await t.sell(at('12:00:00'));
    expect(await t.settle(FEB)).toMatchObject([{ gross: 1_000 }]);
    await t.core.requestRefund(id, by());
    await t.refund(id, 1_000);
    await t.risk('payment.refund_failed', id, { amount: 1_000 });
    await t.core.markOrderReviewed(id, by());
    await t.core.stopSales(t.game.id, by());
    await t.core.holdSales({ all: true });
    expect(await t.shown()).toBeUndefined();
  });

  test('TC-53-19: 返金を待っている間に開いた画面からは、返金できずに戻った分を決められない', async () => {
    const t = await shop();
    const ids: string[] = [];
    for (const time of ['12:00:00', '12:01:00', '12:02:00']) ids.push(await t.sell(at(time)));
    const [failed, refused] = [String(ids[0]), String(ids[1])];
    await t.core.holdSales({ all: true });
    await delay(5);
    // 1件目は、頼んだあとで届かなかった。2件目は、画面を開いている間に、頼むこと自体に失敗する。
    await t.core.requestRefund(failed, by());
    const refund = t.provider.refund.bind(t.provider);
    let seen: Awaited<ReturnType<typeof t.shown>>;
    t.provider.refund = async () => {
      t.provider.refund = refund;
      seen = await t.shown();
      throw new Error('決済会社につながらない');
    };
    await expect(t.core.requestRefund(refused, by())).rejects.toThrow();
    await t.risk('payment.refund_failed', failed, { amount: 1_000 });
    expect(seen).toMatchObject({ reasons: [{ count: 1 }] });
    await t.decide('release', seen);
    expect(await t.shown()).toMatchObject({ reasons: [{ reason: 'many_sales', count: 2 }] });
  });
});

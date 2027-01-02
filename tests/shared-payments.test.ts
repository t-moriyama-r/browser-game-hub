/** 1件の支払いで何品か買ったときの、引き落とし、台帳、振込。お金の計算なので、1円まで確かめる。 */
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { closeHold, dropHeld } from '../packages/core/src/card-holds.ts';
import type { LossRule, OperatorAlert } from '@game-api/core';
import { schema } from '@game-api/db';
import { payoutRules, temporaryHarness } from './support/harness.ts';
import { forgetSales } from './support/old-sales.ts';
import { buyTogether, holdTogether } from './support/shared-payment.ts';

const { cardHolds, games, orders } = schema;
const cost = { fixed: 0, percent: 0 };
const terms = { JP: { minimum: 1, cost }, other: { minimum: 1, cost } };
const sellerRules = { monthlySalesSteps: [], stopSalesAfterReports: 2 };
const FEB = new Date('2026-02-28T03:00:00Z');
const JAN = new Date('2026-01-10T03:00:00Z');
const TOMORROW = () => new Date(Date.now() + 24 * 60 * 60_000);
const applied = { status: 'applied' };
const products = {
  a: { name: '品A', price: 50 },
  b: { name: '品B', price: 100 },
  c: { name: '品C', price: 200 },
};

async function shop(options: Parameters<typeof temporaryHarness>[0] = {}) {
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

describe('引き落とし', () => {
  test('TC-268-01: 3品の合計を1回だけ引き落とし、品ごとに支払い済みになる', async () => {
    const t = await shop();
    const { id, ids } = await buyTogether(t, t.player, ['a', 'b', 'c']);
    expect(await t.statuses(ids)).toEqual(['paid', 'paid', 'paid']);
    expect(await t.quantities(t.player.id)).toEqual({ a: 1, b: 1, c: 1 });
    expect(await t.sales()).toBe(350);
    expect(await t.holdOf(id)).toMatchObject({ status: 'captured', amount: 350 });
    expect(await t.core.auditLedger()).toEqual([]);
    // 同じ知らせがもう一度届いても、増えない。
    expect(await t.pay(id, 350)).toMatchObject({ reason: 'already_paid' });
    expect(await t.sales()).toBe(350);
  });

  test('TC-268-02: 引き落とす前に取り消した品を除いた額だけを、決済会社に頼む', async () => {
    const t = await shop();
    const { id, ids } = await holdTogether(t, t.player, ['a', 'b', 'c']);
    await t.db.transaction(async (tx) => {
      const [first] = await tx.select().from(orders).where(eq(orders.id, id)).for('update');
      if (first) await dropHeld(tx, first, 'unusable');
      await closeHold(tx, id);
      await tx.update(cardHolds).set({ closedAt: JAN }).where(eq(cardHolds.id, id));
    });
    await t.core.settleCardHolds();
    expect(t.provider.capturedAmounts.get(`pay_${id}`)).toBe(300);
    expect(await t.pay(id, 300)).toEqual(applied);
    expect(await t.statuses(ids)).toEqual(['canceled', 'paid', 'paid']);
    expect(await t.quantities(t.player.id)).toEqual({ b: 1, c: 1 });
    expect([await t.sales(), await t.core.auditLedger()]).toEqual([300, []]);
  });

  test('TC-268-03: 額か番号が合わない知らせでは、どの品も売上にせず、人が見る', async () => {
    const t = await shop();
    const { id, ids } = await holdTogether(t, t.player, ['a', 'b', 'c']);
    await t.db.transaction((tx) => closeHold(tx, id));
    for (const [amount, extra] of [
      [349, {}],
      [300, {}],
      [500, {}],
      [350, { currency: 'USD' }],
    ] as const)
      expect(await t.pay(id, amount, extra)).toMatchObject({ reason: 'amount_mismatch' });
    const other = { paymentId: `pay_${id}` };
    expect(await t.pay(ids[1] ?? '', 350, other)).toMatchObject({ reason: 'unknown_order' });
    expect(await t.statuses(ids)).toEqual(['checking', 'checking', 'checking']);
    expect([await t.sales(), await t.core.auditLedger()]).toEqual([0, []]);
  });

  test('TC-268-04: 期限が切れたとみて取り消したあとで引き落とされていれば、品を戻し、人が見る', async () => {
    const t = await shop();
    const { id, ids } = await holdTogether(t, t.player, ['a', 'b']);
    await t.db.transaction((tx) => closeHold(tx, id));
    await t.db.update(cardHolds).set({ closedAt: JAN }).where(eq(cardHolds.id, id));
    t.provider.capture = () => Promise.resolve(false);
    await t.core.settleCardHolds();
    expect(await t.statuses(ids)).toEqual(['canceled', 'canceled']);
    expect(await t.pay(id, 150)).toEqual(applied);
    expect(await t.statuses(ids)).toEqual(['paid', 'paid']);
    expect(await t.quantities(t.player.id)).toEqual({ a: 1, b: 1 });
    expect([await t.sales(), await t.core.auditLedger()]).toEqual([150, []]);
    const todos = (await t.core.listTodos()).filter(({ kind }) => kind === 'order');
    expect(todos.map(({ id: todo }) => todo).sort()).toEqual(ids.toSorted());
  });
});

describe('振込', () => {
  /** 1月に2件の支払いで5品を売り、2月の振込を承認した所まで。 */
  async function approved() {
    const t = await shop();
    const first = await buyTogether(t, t.player, ['a', 'b', 'c']);
    const second = await buyTogether(t, await t.newPlayer(t.game.id), ['b', 'c']);
    await t.makeOld([...first.ids, ...second.ids]);
    const [payout] = await t.core.settlePayouts(FEB);
    if (!payout) throw new Error('振込がありません');
    await t.approve(payout.id);
    return { ...t, first, second, payout };
  }

  test('TC-268-05: 品ごとの売上を支払いごとに合わせて、決済会社の記録と照らし、承認のとおりに送る', async () => {
    const t = await approved();
    expect(t.payout).toMatchObject({ gross: 650, amount: 520 });
    const rules = { ...payoutRules, terms };
    expect(await t.payOut({ rules })).toMatchObject({ stopped: [], sent: [] });
    // 初めての口座なので、1日待つ。承認した件数と額が、数え直した分と違えば、送らずに止まる。
    expect(await t.payOut({ rules, now: TOMORROW })).toMatchObject({ sent: [t.payout.id] });
    expect(t.payoutSender.transfers).toMatchObject([{ payoutId: t.payout.id, amount: 520 }]);
  });

  test('TC-268-11: 一部の品の振込を待たせても、残りを先に振り込み、待たせた分は次の振込に1回だけ入る', async () => {
    const t = await shop();
    const { id, ids } = await buyTogether(t, t.player, ['a', 'b', 'c']);
    await t.makeOld(ids);
    const hold = (payoutHeldAt: Date | null) =>
      t.db
        .update(orders)
        .set({ payoutHold: payoutHeldAt && 'many_sales', payoutHeldAt })
        .where(eq(orders.id, ids[2] ?? ''));
    await hold(new Date());
    const rules = { ...payoutRules, terms };
    const send = async (gross: number) => {
      const payout = (await t.core.settlePayouts(FEB)).find((one) => one.gross === gross);
      if (!payout) throw new Error('振込がありません');
      await t.approve(payout.id);
      for (const more of [{}, { now: TOMORROW }])
        expect((await t.payOut({ rules, ...more })).stopped).toEqual([]);
      const sent = t.payoutSender.transfers.filter(({ payoutId }) => payoutId === payout.id);
      expect(sent).toMatchObject([{ amount: payout.amount }]);
      await t.payoutEvent({ id: randomUUID(), type: 'payout.paid', payoutId: payout.id });
      const { rows } = await t.readWork();
      return rows.map(({ order, amount }) => [order, amount]);
    };
    // 1品でも残っていれば、もう振り込んだ品の行も渡して、支払い全体で照らす。
    expect((await send(150)).toSorted((a, b) => Number(a[1]) - Number(b[1]))).toEqual([
      [id, 50],
      [id, 100],
      [id, 200],
    ]);
    await hold(null);
    expect(await send(200)).toEqual([]);
    expect(await t.core.auditLedger()).toEqual([]);
  });

  test.each([1, -1])(
    'TC-268-06: 1品の売上が決済会社の記録と%i円違えば、全部の振込を止める',
    async (more) => {
      const t = await approved();
      const readWork = async () => {
        const work = await t.readWork();
        const row = work.rows.find(({ kind }) => kind === 'sale');
        if (row) row.amount += more;
        return work;
      };
      expect((await t.payOut({ readWork })).stopped).toEqual([
        expect.stringContaining('会社の記録と合わない売上') as string,
      ]);
      expect(t.payoutSender.transfers).toEqual([]);
    },
  );

  test('TC-268-07: 売上の開発者を書き換えると、全部の振込を止める', async () => {
    const t = await approved();
    const { developer } = await t.newGame({ products });
    await t.ownerDb
      .update(games)
      .set({ developerId: developer.developerId })
      .where(eq(games.id, t.game.id));
    expect((await t.payOut()).stopped.length).toBeGreaterThan(0);
    expect(t.payoutSender.transfers).toEqual([]);
  });
});

describe('1件の支払いとして数えるもの', () => {
  test('TC-268-08: 申し立てで失うおそれのある額は、支払いごとに数え、振込のプログラムの計算と同じになる', async () => {
    const most = { total: 1_000_000, newcomers: 1_000_000, newcomersPerDay: 1_000_000 };
    const rule = { days: 120, disputeFee: 1_500, feeAfterRefund: false };
    const lossRule: LossRule = {
      ...{ ...rule, ...most, knownAfterDays: 14, stopNewcomersAfter: 99, stopAllAfter: 99 },
    };
    const t = await shop({ lossRule });
    await forgetSales(t.db);
    await buyTogether(t, t.player, ['a', 'b', 'c']);
    // 350円の支払いが1件なので、1,500円と、350円の83.6%。
    const view = await t.core.viewLosses();
    expect([view?.total.sum, view?.newcomers.sum, view?.today.sum]).toEqual([1_793, 1_793, 1_793]);
    expect((await t.payOut({ openLoss: { ...rule, limit: 1_793 } })).stopped).toEqual([]);
    expect((await t.payOut({ openLoss: { ...rule, limit: 1_792 } })).stopped).toHaveLength(1);
  });

  test('TC-268-09: 何品か買った支払いへの警告は1件と数え、ゲームの販売を止める件数にしない', async () => {
    const t = await shop();
    const { id } = await buyTogether(t, t.player, ['a', 'b', 'c']);
    await t.risk('payment.fraud_warning', id);
    expect(t.alerts.filter(({ kind }) => kind === 'sales_stopped')).toEqual([]);
    const other = await buyTogether(t, await t.newPlayer(t.game.id), ['a', 'b']);
    await t.risk('payment.fraud_warning', other.id);
    expect(t.alerts.filter(({ kind }) => kind === 'sales_stopped')).toHaveLength(1);
  });
});

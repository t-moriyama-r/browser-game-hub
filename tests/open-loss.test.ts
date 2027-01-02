/** 申し立てで失うおそれのある額の合計を、振込のプログラムが決済会社の記録から確かめる。 */
import { randomUUID } from 'node:crypto';
import { isNotNull, isNull } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import type { LossRule } from '@game-api/core';
import { schema } from '@game-api/db';
import type { OpenLoss } from '@game-api/payouts';
import { temporaryHarness } from './support/harness.ts';
import { DAY, payoutWorld } from './support/payout-world.ts';

const { orders, providerEvents } = schema;
const TODAY = new Date('2027-02-28T03:12:00Z');
/** 5,000円の支払いは、1,500円と、5,000円の83.6%。返したあとは、3.6%だけ。 */
const [PAID, RETURNED] = [5_680, 180];
const rule = { days: 120, disputeFee: 1_500, feeAfterRefund: false };
const ago = (days: number) => new Date(TODAY.getTime() - days * DAY);

function world() {
  const w = payoutWorld(TODAY);
  const pay = (days = 1) => {
    const order = w.newId();
    w.company.pay(order, { paidAt: ago(days) });
    w.work.rows.push(w.row(order, 'sale', 5_000, null));
    return order;
  };
  /** この上限で、止まるか。 */
  const isStopped = async (limit: number, more: Partial<OpenLoss> = {}) =>
    (await w.run({ openLoss: { ...rule, limit, ...more } })).stopped.length > 0;
  /** 止まらずに済む、いちばん小さい上限。控えを使い回すので、先に止まらないほうを見る。 */
  const expectSum = async (sum: number, more: Partial<OpenLoss> = {}) => {
    expect(await isStopped(sum, more)).toBe(false);
    expect(await isStopped(sum - 1, more)).toBe(true);
  };
  return { ...w, pay, isStopped, expectSum };
}

test('TC-263-01: 合計が上限を超えていれば、すべての振込を止めて知らせる。停止の記録を消しても、下がるまで止まる', async () => {
  const w = world();
  const [first] = [w.pay(), w.pay()];
  const openLoss = { ...rule, limit: PAID * 2 };
  expect(await w.run({ openLoss })).toMatchObject({ stopped: [] });
  const added = w.pay();
  const stopped = ['申し立てで失うおそれのある額が、上限を超えている: 17040円（上限 11360円）'];
  expect(await w.run({ openLoss })).toMatchObject({ stopped, sent: [] });
  expect(w.mails.at(-1)).toMatchObject({
    subject: '【至急】すべての振込を止めました',
    text: expect.stringContaining('17040円') as string,
  });
  const clear = () => w.store.put(['state', 'stop', null]);
  await clear();
  expect(await w.run({ openLoss })).toMatchObject({ stopped });
  // 止まっている間も、運営が承認した返金は進み、合計が下がる。
  w.work.refunds = [w.ask(added, false)];
  w.signRefunds([{ order: added, refunded: 0, amount: 5_000, loss: 0 }]);
  expect((await w.run({ openLoss })).refunded).toEqual([added]);
  w.work.refunds = [];
  await clear();
  expect(await w.isStopped(PAID * 2 + RETURNED - 1)).toBe(true);
  await clear();
  expect(await w.isStopped(PAID * 2 + RETURNED)).toBe(false);
  expect(w.company.of(first ?? '').refunded).toBe(0);
});

test('TC-263-02: 引き落としから決めた日数のあいだだけ数える。月をまたいでも落とさない', async () => {
  const w = world();
  for (const days of [0, 31, 62, 93, 119]) w.pay(days);
  w.pay(121);
  await w.expectSum(PAID * 5);
});

test.each([
  { feeAfterRefund: false, more: 0 },
  { feeAfterRefund: true, more: 1_500 * 2 },
])(
  'TC-263-03: 返した分は手数料だけを数え、申し立てで引かれた分は減らさない。失敗して戻った返金でも止めない(%o)',
  async ({ feeAfterRefund, more }) => {
    const w = world();
    const [partly, all, failed, lost] = [w.pay(), w.pay(), w.pay(), w.pay()];
    w.company.change(partly, { refunded: 2_000 });
    w.company.change(all, { refunded: 5_000 });
    w.company.change(failed, { refunded: 5_000 });
    w.company.change(failed, { refunded: 0 });
    w.company.change(lost, { dispute: 'lost' });
    // 残りの3,000円の80%と、5,000円の3.6%と、1,500円。
    await w.expectSum(4_080 + RETURNED * 2 + PAID + more, { feeAfterRefund });
  },
);

test.each([
  { before: 0, lag: 0, sum: 4_080 },
  { before: 0, lag: DAY, sum: 4_080 },
  { before: 2_000, lag: DAY, sum: 3_280 },
])(
  'TC-263-05: 返金を頼んだあとで落ちても、会社の記録に出るのが遅れても、返した分は1回だけ引く(%o)',
  async ({ before, lag, sum }) => {
    const w = world();
    const order = w.pay(3);
    const ask = (total: number) => (w.work.refunds = [w.ask(order, true, total)]);
    if (before > 0) {
      ask(before);
      await w.run();
      w.nextDay();
      w.nextDay();
      await w.run();
    }
    ask(before > 0 ? 3_000 : 2_000);
    const refund = w.company.refund.bind(w.company);
    vi.spyOn(w.company, 'refund').mockImplementationOnce(async (payment) => {
      await refund(payment);
      throw new Error('crash');
    });
    await expect(w.run()).rejects.toThrow('crash');
    w.company.lag = lag;
    const stopped = [expect.stringContaining(`${sum}円（`) as string];
    expect(await w.run({ openLoss: { ...rule, limit: sum - 1 } })).toMatchObject({ stopped });
  },
);

test('TC-263-04: サーバーが数えた合計と、同じ額になる。サーバーの上限だけを上げて売っても、止まる', async () => {
  const total = { total: 1_000_000, newcomers: 1_000_000, newcomersPerDay: 1_000_000 };
  const lossRule: LossRule = {
    ...{ ...rule, ...total, knownAfterDays: 14 },
    ...{ stopNewcomersAfter: 99, stopAllAfter: 99 },
  };
  const t = await temporaryHarness({ lossRule });
  // データベースはほかのテストと同じなので、前の分は数えられないほど昔にする。
  const old = new Date('2020-01-01T00:00:00Z');
  await t.db.update(orders).set({ paidAt: old }).where(isNotNull(orders.paidAt));
  await t.db.update(orders).set({ cardMark: null }).where(isNull(orders.paidAt));
  await t.db.update(providerEvents).set({ receivedAt: old });
  const { game } = await t.newGame();
  const sold: string[] = [];
  for (const product of ['potions', 'stage2', 'potions']) {
    const player = await t.newPlayer(game.id);
    const { id, amount } = await t.order(player, product);
    await t.core.startCheckout(player.userId, id);
    await t.authorize(id, amount, 'JP', `card-${randomUUID()}`);
    await t.pay(id, amount);
    sold.push(id);
  }
  await t.refund(sold[0] ?? '', 100);
  const sum = (await t.core.viewLosses())?.total.sum ?? 0;
  // 返した100円の4円、300円の1,751円、100円の1,584円。
  expect(sum).toBe(4 + 1_751 + 1_584);
  expect((await t.payOut({ openLoss: { ...rule, limit: sum } })).stopped).toEqual([]);
  expect((await t.payOut({ openLoss: { ...rule, limit: sum - 1 } })).stopped).toHaveLength(1);
});

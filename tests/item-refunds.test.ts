/** 1件の支払いで何品か買ったときの、品ごとの返金と申し立て。お金の計算なので、1円まで確かめる。 */
import { eq, inArray } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { schema } from '@game-api/db';
import { by, payoutRules } from './support/harness.ts';
import { notify } from './support/notify.ts';
import { buyTogether, FEB, JAN, sharedShop, terms } from './support/shared-payment.ts';

const { itemReports, orders, payouts } = schema;
const applied = { status: 'applied' };
const DAY = 24 * 60 * 60_000;
const MAR = new Date('2026-03-31T03:00:00Z');
const on = (minute: number) => new Date(Date.UTC(2031, 2, 1, 0, minute));
const rules = { ...payoutRules, terms };
const yen = (amount: number, disputeId = 'dp_1') => ({ disputeId, amount, currency: 'JPY' });

/** 50円、100円、200円の3品を、1件の支払いで買った所から始める。 */
async function bought(options: Parameters<typeof sharedShop>[0] = {}) {
  const t = await sharedShop(options);
  const { id, ids } = await buyTogether(t, t.player, ['a', 'b', 'c']);
  const [a = '', b = '', c = ''] = ids;
  const ask = async (...list: string[]) => {
    for (const one of list) await t.core.requestRefund(one, by());
  };
  /** 決済会社の知らせ。額は、その時までに返した合計。 */
  const returned = (total: number, minute = total) =>
    t.refund(id, total, { occurredAt: on(minute) });
  const failed = (amount: number, minute: number) =>
    t.risk('payment.refund_failed', id, { amount, occurredAt: on(minute) });
  const dispute = (type: Parameters<typeof t.risk>[0], amount: number, no = 'dp_1') =>
    t.risk(type, id, yen(amount, `${no}_${id}`));
  /** 決済会社では起きたが、まだ届いていない知らせ。呼ぶと届く。 */
  const later = (
    type: Parameters<typeof t.risk>[0],
    more: NonNullable<Parameters<typeof t.risk>[2]>,
  ) => {
    const { headers, body } = t.provider.signedRiskEvent(type, id, more);
    return () => notify(t.core, 'fake', { headers: new Headers(headers), rawBody: body });
  };
  const read = async () => ({
    statuses: await t.statuses(ids),
    items: await t.quantities(t.player.id),
    sales: await t.sales(),
    gaps: await t.core.auditLedger(),
  });
  const rows = () =>
    t.db.query.orders.findMany({ where: inArray(orders.id, ids), orderBy: orders.amount });
  const payOut = (more: Parameters<typeof t.payOut>[0] = {}) => t.payOut({ rules, ...more });
  const asked = () => t.payoutSender.refundRequests.filter(({ orderId }) => orderId === id);
  const todos = async () =>
    (await t.core.listTodos()).filter(
      (todo) => ids.includes(todo.id) || ('orderId' in todo && ids.includes(todo.orderId ?? '')),
    );
  return {
    ...{
      ...t,
      id,
      ids,
      a,
      b,
      c,
      ask,
      returned,
      failed,
      dispute,
      later,
      read,
      rows,
      payOut,
      asked,
      todos,
    },
  };
}

const ALL = { a: 1, b: 1, c: 1 };
const PAID = ['paid', 'paid', 'paid'];

describe('品ごとの返金', () => {
  test('TC-269-01: 1品だけを返すと、その額だけが戻り、ほかの品は使える。依頼が2回届いても、1回だけ返す', async () => {
    const t = await bought();
    await t.ask(t.b);
    await t.payOut();
    expect(t.asked()).toEqual([{ orderId: t.id, amount: 100 }]);
    expect(await t.read()).toMatchObject({ statuses: PAID, sales: 350 });
    for (const result of [applied, { reason: 'already_refunded' }])
      expect(await t.returned(100)).toMatchObject(result);
    const after = { statuses: ['paid', 'refunded', 'paid'], items: { a: 1, c: 1 }, sales: 250 };
    expect(await t.read()).toEqual({ ...after, gaps: [] });
    // 知らせの届く前に読んだ依頼を、もう一度渡しても、合計は変わらない。
    const again = await t.readWork();
    const items = [{ order: t.b, amount: 100 }];
    const request = {
      ...{ order: t.id, requestedAt: new Date(), total: 100, items, isAutomatic: false },
    };
    await t.payOut({ readWork: () => Promise.resolve({ ...again, refunds: [request] }) });
    expect(t.asked()).toHaveLength(1);
    const letters = await t.db.query.mails.findMany({
      where: eq(schema.mails.userId, t.player.userId),
    });
    expect(
      letters.filter(({ letter }) => letter.kind === 'refund').map(({ letter }) => letter),
    ).toMatchObject([{ amount: 100 }]);
  });

  test('TC-269-02: 続けて返すと、前に返した分との合計を頼む。知らせを待っている分も、合計に入れる', async () => {
    const t = await bought();
    await t.ask(t.a, t.b);
    await t.payOut();
    await t.ask(t.c);
    expect((await t.readWork()).refunds).toMatchObject([{ order: t.id, total: 350 }]);
    await t.returned(150);
    expect(await t.read()).toMatchObject({ items: { c: 1 }, sales: 200, gaps: [] });
    expect((await t.readWork()).refunds).toMatchObject([{ order: t.id, total: 350 }]);
    await t.payOut();
    expect(t.asked().map(({ amount }) => amount)).toEqual([150, 200]);
    await t.returned(350);
    expect(await t.read()).toEqual({
      ...{ statuses: ['refunded', 'refunded', 'refunded'], items: {}, sales: 0, gaps: [] },
    });
    expect((await t.readWork()).refunds).toEqual([]);
  });

  test('TC-269-03: 知らせの順番が逆でも、支払いより先に届いても、同じ結果になる', async () => {
    const t = await bought();
    await t.ask(t.a);
    await t.ask(t.b);
    await t.returned(150);
    expect(await t.returned(50)).toMatchObject({ reason: 'already_refunded' });
    expect(await t.read()).toMatchObject({ items: { c: 1 }, sales: 200, gaps: [] });

    const u = await sharedShop();
    const { id } = await buyTogether(
      {
        ...u,
        pay: async (order, amount) => {
          await u.refund(order, amount, { occurredAt: on(1) });
          return u.pay(order, amount);
        },
      },
      u.player,
      ['a', 'b'],
    );
    expect(await u.quantities(u.player.id)).toEqual({});
    expect([await u.sales(), await u.core.auditLedger()]).toEqual([0, []]);
    expect(await u.pay(id, 150)).toMatchObject({ reason: 'already_paid' });
  });

  test('TC-269-04: 頼んでいない額が返ると、どの品か分からないので人が見る。残りの全部なら、全部を返したことにする', async () => {
    const t = await bought();
    for (const amount of [30, 100, 300])
      expect(await t.returned(amount)).toMatchObject({ reason: 'amount_mismatch' });
    expect(await t.read()).toMatchObject({ statuses: PAID, sales: 350, gaps: [] });
    expect(await t.returned(350)).toEqual(applied);
    expect(await t.read()).toMatchObject({ items: {}, sales: 0, gaps: [] });
    // 合計が合ったので、前の確認待ちも片付く。
    expect(await t.todos()).toEqual([]);
  });

  test('TC-269-05: 決済会社に断られると、頼んだ品の全部を、人が決め直す', async () => {
    const t = await bought();
    await t.ask(t.a, t.b);
    t.payoutSender.refusing.add(t.id);
    await t.payOut();
    expect(await t.rows()).toMatchObject([
      { reviewReason: 'refund_refused', refundRequestedAt: null },
      { reviewReason: 'refund_refused', refundRequestedAt: null },
      { reviewReason: null },
    ]);
  });

  test('TC-269-06: 承認は支払いごとに1つで、品の名前を並べて出す。承認すると、次の回に合わせて返す', async () => {
    const t = await bought();
    await t.ask(t.a, t.b);
    const limits = { refundsPerDay: 100, unsignedLoss: 1_000_000, loss: 1_000_000 };
    await t.payOut({ limits });
    const [waiting, ...others] = await t.core.listWaitingRefunds();
    expect(others).toEqual([]);
    expect(waiting).toMatchObject({ order: t.id, name: '品A、品B', amount: 150, refunded: 0 });
    const todo = (await t.core.listTodos()).find(({ kind }) => kind === 'refund_approval');
    expect(todo).toMatchObject({ count: 1, amount: 150 });
    const { amount, refunded, loss } = waiting ?? { amount: 0, refunded: 0, loss: 0 };
    await expect(
      t.approveRefunds([{ order: t.id, amount: amount - 1, refunded, loss }]),
    ).rejects.toThrow();
    await t.approveRefunds([{ order: t.id, amount, refunded, loss }]);
    expect((await t.rows()).map(({ refundWait }) => refundWait)).toEqual([null, null, null]);
    await t.payOut({ limits });
    expect(t.asked()).toEqual([{ orderId: t.id, amount: 150 }]);
  });

  test('TC-269-07: 動かなかった品の手数料は、支払いの手数料を超えて引かない。振込も止まらない', async () => {
    const t = await bought();
    await t.makeOld(t.ids);
    for (const one of t.ids) await t.core.requestRefund(one, by(), 'broken');
    await t.payOut();
    await t.returned(350);
    // 品ごとに切り上げると2円、4円、8円になるが、決済会社に払ったのは13円。
    expect(await t.core.ledgerBalance(`game:${t.game.id}:refund-fees`)).toBe(13);
    const next = await buyTogether(t, await t.newPlayer(t.game.id), ['a', 'b', 'c']);
    await t.makeOld(next.ids);
    const [payout] = await t.core.settlePayouts(FEB);
    expect(payout).toMatchObject({ gross: 350, refundFees: 13, amount: 267 });
    await t.approve(payout?.id ?? '');
    for (const now of [Date.now(), Date.now() + DAY])
      expect((await t.payOut({ now: () => new Date(now) })).stopped).toEqual([]);
    expect(t.payoutSender.transfers).toMatchObject([{ amount: 267 }]);
    expect(await t.core.auditLedger()).toEqual([]);
  });

  test('TC-269-08: ほかの方法で返した品があっても、残りの品は決済会社から返せる。二重に返れば人が見る', async () => {
    const t = await bought();
    await t.ask(t.a);
    t.payoutSender.refusing.add(t.id);
    await t.payOut();
    await t.core.recordOtherRefund(t.a, 'bank_transfer', by());
    t.payoutSender.refusing.clear();
    await t.ask(t.b);
    await t.payOut();
    expect(t.asked()).toEqual([{ orderId: t.id, amount: 100 }]);
    expect(await t.returned(100)).toEqual(applied);
    expect(await t.read()).toMatchObject({ items: { c: 1 }, sales: 200, gaps: [] });
    expect(await t.returned(350)).toMatchObject({ reason: 'returned_twice' });
  });

  test('TC-269-09: 返金と売上が2つの振込に分かれても、互いを待たずに、どちらも送れる', async () => {
    for (let i = 0; i < 4; i += 1) {
      const t = await bought();
      const single = await t.newPlayer(t.game.id);
      const { id: other } = await t.buy(single, 'c');
      await t.makeOld([...t.ids, other]);
      const back = async (one: string) => {
        await t.ask(one);
        await t.payOut();
      };
      await back(t.a);
      await t.returned(50);
      const wait = eq(orders.id, t.b);
      const hold = { payoutHold: 'many_sales', payoutHeldAt: new Date() } as const;
      await t.db.update(orders).set(hold).where(wait);
      const early = await t.core.settlePayouts(FEB);
      await t.db.update(orders).set({ payoutHold: null, payoutHeldAt: null }).where(wait);
      await back(other);
      await t.refund(other, 200, { occurredAt: on(1) });
      const rest = await buyTogether(t, await t.newPlayer(t.game.id), ['a', 'b', 'c']);
      await t.makeOld(rest.ids);
      const late = await t.core.settlePayouts(MAR);
      expect([...early, ...late]).toMatchObject([{ gross: 400 }, { gross: 250 }]);
      for (const { id, amount } of [...early, ...late]) {
        await t.approve(id);
        for (const now of [Date.now(), Date.now() + DAY])
          expect((await t.payOut({ now: () => new Date(now) })).stopped).toEqual([]);
        expect(t.payoutSender.transfers.at(-1)).toMatchObject({ payoutId: id, amount });
      }
      const left = await t.db.$count(payouts, eq(payouts.status, 'failed'));
      expect(left).toBe(0);
    }
  });

  test('TC-269-23: 返すと決めた品のうち、1品分だけが返ると、その品だけを返したことにする', async () => {
    const t = await bought();
    await t.ask(t.a);
    await t.ask(t.b);
    expect(await t.returned(100)).toEqual(applied);
    expect(await t.read()).toMatchObject({ items: { a: 1, c: 1 }, sales: 250, gaps: [] });
    expect((await t.readWork()).refunds).toMatchObject([{ total: 150 }]);
  });

  test('TC-269-27: 読んだ依頼に入っていない品には、先に決めてあっても、頼んだ印を付けない', async () => {
    const t = await bought();
    await t.ask(t.a);
    const work = await t.readWork();
    await t.ask(t.b);
    await t.db.update(orders).set({ refundRequestedAt: JAN }).where(eq(orders.id, t.b));
    await t.payOut({ readWork: () => Promise.resolve(work) });
    expect(t.asked().map(({ amount }) => amount)).toEqual([50]);
    expect(await t.rows()).toMatchObject([
      { refundSentAt: expect.any(Date) as Date },
      { refundSentAt: null },
      {},
    ]);
  });

  test('TC-269-34: 決済会社の画面で先に返したときは、あとから同じ額になるように品を選ぶと、その時点で片付く', async () => {
    const t = await bought();
    expect(await t.returned(150)).toMatchObject({ reason: 'amount_mismatch' });
    await t.ask(t.a);
    expect(await t.read()).toMatchObject({ statuses: PAID, sales: 350 });
    await t.ask(t.b);
    expect(await t.read()).toEqual({
      ...{ statuses: ['refunded', 'refunded', 'paid'], items: { c: 1 }, sales: 200, gaps: [] },
    });
    expect(await t.todos()).toEqual([]);
    await t.payOut();
    expect(t.asked()).toEqual([]);
  });
});

describe('届かなかった返金', () => {
  test('TC-269-10: 届かなかった分の品だけが元に戻り、もう一度返せる', async () => {
    const t = await bought();
    await t.ask(t.a);
    await t.payOut();
    await t.returned(50);
    await t.ask(t.b);
    await t.payOut();
    await t.returned(150);
    expect(await t.failed(100, 200)).toEqual(applied);
    expect(await t.read()).toEqual({
      ...{ statuses: ['refunded', 'paid', 'paid'], items: { b: 1, c: 1 }, sales: 300, gaps: [] },
    });
    expect(await t.todos()).toMatchObject([{ kind: 'order', id: t.b, reason: 'refund_failed' }]);
    await t.ask(t.b);
    expect((await t.readWork()).refunds).toMatchObject([{ total: 150 }]);
    await t.returned(150, 300);
    expect(await t.read()).toMatchObject({ items: { c: 1 }, sales: 200, gaps: [] });
  });

  test('TC-269-11: 一緒に頼んだ返金が届かなければ、その品を全部戻す', async () => {
    const t = await bought();
    await t.ask(t.a, t.b);
    await t.payOut();
    await t.returned(150);
    await t.failed(150, 200);
    expect(await t.read()).toEqual({ statuses: PAID, items: ALL, sales: 350, gaps: [] });
  });

  test('TC-269-12: 済んだ知らせより先に失敗が届いても、済んだことにしない', async () => {
    const t = await bought();
    await t.ask(t.b);
    await t.payOut();
    expect(await t.failed(100, 200)).toEqual(applied);
    expect(await t.rows()).toMatchObject([{}, { reviewReason: 'refund_failed' }, {}]);
    expect(await t.returned(100)).toMatchObject({ status: 'ignored' });
    expect(await t.read()).toEqual({ statuses: PAID, items: ALL, sales: 350, gaps: [] });
  });

  test('TC-269-13: 失敗のあとで別の品を返した知らせが、失敗より先に届いても、返した品を取り違えたままにしない', async () => {
    const t = await bought();
    await t.ask(t.a);
    await t.payOut();
    await t.returned(50, 1);
    await t.ask(t.b);
    await t.payOut();
    // 50円は届かず、そのあとで100円を返したので、合計は100円。
    expect(await t.returned(100, 3)).toMatchObject({ reason: 'amount_mismatch' });
    expect(await t.failed(50, 2)).toEqual(applied);
    expect(await t.read()).toEqual({
      ...{ statuses: ['paid', 'refunded', 'paid'], items: { a: 1, c: 1 }, sales: 250, gaps: [] },
    });
    expect((await t.todos()).map(({ id }) => id)).toEqual([t.a]);
  });

  test('TC-269-14: 「使えない」から始まった返金が届かなければ、その知らせに戻す', async () => {
    const t = await bought();
    const own = eq(orders.id, t.a);
    const order = await t.db.query.orders.findFirst({ where: own });
    const sold = await t.db.query.productVersions.findFirst({
      where: eq(schema.productVersions.id, order?.productVersionId ?? ''),
    });
    await t.db.insert(itemReports).values({
      ...{ orderId: t.a, productId: sold?.productId ?? '', userId: t.player.userId },
      ...{ symptom: 'missing', status: 'refunded', settledAt: new Date() },
    });
    await t.ask(t.a);
    await t.returned(50);
    await t.failed(50, 200);
    const after = await t.db.query.itemReports.findFirst({ where: eq(itemReports.orderId, t.a) });
    expect(after).toMatchObject({ status: 'person', cause: 'refund_returned' });
    expect(await t.rows()).toMatchObject([{ reviewReason: null }, {}, {}]);
  });

  test('TC-269-24: 返し直したあとで前の失敗が届いても、同じ値段のほかの品と取り違えない', async () => {
    const t = await sharedShop();
    const { game } = await t.newGame({
      products: { x: { name: '品X', price: 100 }, y: { name: '品Y', price: 100 } },
    });
    const player = await t.newPlayer(game.id);
    const { id, ids } = await buyTogether(t, player, ['x', 'y']);
    const [x = '', y = ''] = ids;
    await t.core.requestRefund(x, by());
    expect(await t.refund(id, 100, { occurredAt: on(3) })).toEqual(applied);
    await t.core.requestRefund(y, by());
    const early = { amount: 100, occurredAt: on(2) };
    expect(await t.risk('payment.refund_failed', id, early)).toMatchObject({
      reason: 'refunded_again',
    });
    expect(await t.statuses(ids)).toEqual(['refunded', 'paid']);
    expect((await t.readWork()).refunds).toMatchObject([{ order: id, total: 200 }]);
  });

  test('TC-269-25: 申し立ての途中で返金が届かなければ、その品も、結果が出るまで止める', async () => {
    const t = await bought();
    await t.ask(t.b);
    await t.returned(100);
    await t.dispute('payment.disputed', 250);
    await t.failed(100, 200);
    expect(await t.read()).toEqual({
      ...{ statuses: ['disputed', 'disputed', 'disputed'], items: {}, sales: 350, gaps: [] },
    });
    await t.dispute('payment.dispute_won', 250);
    expect(await t.read()).toMatchObject({ statuses: PAID, items: ALL });
  });

  test('TC-269-28: 前の返金が届かなかった知らせを待っている間も、決めた品の額だけを頼む', async () => {
    const t = await bought();
    await t.ask(t.b);
    await t.payOut();
    await t.returned(100, 1);
    const fail = t.later('payment.refund_failed', { amount: 100, occurredAt: on(2) });
    await t.ask(t.a);
    await t.payOut();
    expect(t.asked().map(({ amount }) => amount)).toEqual([100, 50]);
    await t.returned(50, 3);
    await fail();
    expect(await t.read()).toEqual({
      ...{ statuses: ['refunded', 'paid', 'paid'], items: { b: 1, c: 1 }, sales: 300, gaps: [] },
    });
    expect((await t.todos()).map(({ id }) => id)).toEqual([t.b]);
  });

  test('TC-269-29: 届かなかった額と、残りの品の額が同じでも、決めていない品を返したことにしない', async () => {
    const t = await bought();
    await t.ask(t.a, t.b);
    await t.returned(150);
    await t.core.requestRefund(t.c, by());
    await t.returned(350, 200);
    await t.failed(200, 201);
    // 前に届かなかった分を、決済会社の画面で返し直した。
    await t.returned(350, 203);
    expect(await t.failed(200, 202)).toMatchObject({ status: 'ignored' });
    expect(await t.read()).toMatchObject({ items: {}, sales: 0, gaps: [] });

    const u = await sharedShop();
    const { game } = await u.newGame({
      products: { x: { name: '品X', price: 50 }, y: { name: '品Y', price: 50 } },
    });
    const { id, ids } = await buyTogether(u, await u.newPlayer(game.id), ['x', 'y']);
    await u.core.requestRefund(ids[0] ?? '', by());
    await u.refund(id, 50, { occurredAt: on(1) });
    // 返し直した知らせだけが、先に届く。
    await u.refund(id, 50, { occurredAt: on(3) });
    const early = { amount: 50, occurredAt: on(2) };
    expect(await u.risk('payment.refund_failed', id, early)).toMatchObject({ status: 'ignored' });
    expect(await u.statuses(ids)).toEqual(['refunded', 'paid']);
  });

  test('TC-269-30: ほかの方法で返した品と同じ値段でも、頼んだ品の失敗として扱う', async () => {
    const t = await sharedShop();
    const { game } = await t.newGame({
      products: { x: { name: '品X', price: 100 }, y: { name: '品Y', price: 100 } },
    });
    const { id, ids } = await buyTogether(t, await t.newPlayer(game.id), ['x', 'y']);
    const [x = '', y = ''] = ids;
    await t.core.requestRefund(x, by());
    t.payoutSender.refusing.add(id);
    await t.payOut({ rules });
    await t.core.recordOtherRefund(x, 'bank_transfer', by());
    t.payoutSender.refusing.clear();
    await t.core.requestRefund(y, by());
    await t.payOut({ rules });
    const failed = { amount: 100, occurredAt: on(2) };
    expect(await t.risk('payment.refund_failed', id, failed)).toEqual(applied);
    const row = await t.db.query.orders.findFirst({ where: eq(orders.id, y) });
    expect(row).toMatchObject({ reviewReason: 'refund_failed', refundRequestedAt: null });
  });

  test('TC-269-31: 手数料は返す順番によらず品ごとに決まり、別々の振込に分かれても、どちらも送れる', async () => {
    const t = await bought();
    const sendNow = async (id: string, at = Date.now()) => {
      await t.approve(id);
      for (const now of [at, at + DAY])
        expect((await t.payOut({ now: () => new Date(now) })).stopped).toEqual([]);
      expect(t.payoutSender.transfers.at(-1)).toMatchObject({ payoutId: id });
    };
    const more = async () => {
      const { ids } = await buyTogether(t, await t.newPlayer(t.game.id), ['a', 'b', 'c']);
      await t.makeOld(ids);
    };
    await t.makeOld(t.ids);
    await t.core.requestRefund(t.a, by(), 'broken');
    await t.payOut();
    await t.returned(50, 1);
    const [first] = await t.core.settlePayouts(FEB);
    await sendNow(first?.id ?? '');
    await t.failed(50, 2);
    for (const one of [t.b, t.c]) await t.core.requestRefund(one, by(), 'broken');
    await t.payOut();
    await t.returned(300, 3);
    await more();
    await more();
    const [second] = await t.core.settlePayouts(MAR);
    await sendNow(second?.id ?? '', Date.now() + 2 * DAY);
    await t.core.markOrderReviewed(t.a, by());
    await more();
    const [third] = await t.core.settlePayouts(new Date('2026-04-30T03:00:00Z'));
    await sendNow(third?.id ?? '', Date.now() + 4 * DAY);
    expect(await t.core.auditLedger()).toEqual([]);
  });

  test.each([
    ['失敗だけ', false],
    ['済んだ知らせと失敗', true],
  ])(
    'TC-269-35: 頼み直したあとで、前の%sが遅れて届いても、いまの依頼の結果を待ち続ける',
    async (_, isReturned) => {
      const t = await bought();
      await t.ask(t.b);
      const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
      const late = { refundRequestedAt: ago(60), refundSentAt: ago(60) };
      await t.db.update(orders).set(late).where(eq(orders.id, t.b));
      await t.ask(t.b);
      if (isReturned) await t.refund(t.id, 100, { occurredAt: ago(50) });
      const early = { amount: 100, occurredAt: ago(40) };
      expect(await t.risk('payment.refund_failed', t.id, early)).toEqual(applied);
      const [found] = await t.core.findOrders(t.b);
      expect(found).toMatchObject({ refund: 'requested', canRefundOtherwise: false });
      await expect(t.core.recordOtherRefund(t.b, 'bank_transfer', by())).rejects.toThrow();
      expect(await t.returned(100)).toEqual(applied);
      expect(await t.read()).toEqual({
        ...{ statuses: ['paid', 'refunded', 'paid'], items: { a: 1, c: 1 }, sales: 250, gaps: [] },
      });
    },
  );

  test('TC-269-36: 同じ品の失敗と返し直しが続き、前の品の失敗が最後に届いても、台帳が合う', async () => {
    const t = await sharedShop();
    const price = (name: string, yen: number) => ({ name, price: yen });
    const { game } = await t.newGame({
      products: { x: price('品X', 50), y: price('品Y', 50), z: price('品Z', 70) },
    });
    const player = await t.newPlayer(game.id);
    const { id, ids } = await buyTogether(t, player, ['x', 'y', 'z']);
    const [x = '', y = ''] = ids;
    const fail = (minute: number) =>
      t.risk('payment.refund_failed', id, { amount: 50, occurredAt: on(minute) });
    await t.core.requestRefund(x, by());
    await t.refund(id, 50, { occurredAt: on(1) });
    await t.core.requestRefund(y, by());
    await t.refund(id, 100, { occurredAt: on(4) });
    expect(await fail(5)).toEqual(applied);
    await t.core.requestRefund(y, by());
    expect(['applied', 'ignored', 'needs_review']).toContain((await fail(2)).status);
    await t.refund(id, 50, { occurredAt: on(7) });
    expect(await t.core.auditLedger()).toEqual([]);
    const kept = 0 - (await t.core.ledgerBalance(`game:${game.id}:unallocated`));
    expect(kept).toBe(120);
    expect(await t.statuses(ids)).toEqual(['paid', 'refunded', 'paid']);
  });

  test('TC-269-37: 片付いていない失敗が残っている間は、ほかの品の失敗が片付いても「要対応」に出し続ける', async () => {
    const t = await bought();
    await t.ask(t.a);
    await t.returned(50, 1);
    await t.ask(t.b);
    await t.returned(80, 2);
    await t.returned(150, 3);
    expect(await t.failed(30, 4)).toMatchObject({ reason: 'refund_failed_partly' });
    expect(await t.failed(50, 5)).toMatchObject({ reason: 'refund_failed_partly' });
    expect(await t.read()).toMatchObject({ items: { a: 1, c: 1 }, sales: 250, gaps: [] });
    const left = async () => (await t.todos()).filter(({ kind }) => kind === 'payment');
    expect(await left()).toHaveLength(2);
    // 足りない30円を返すと、合計が合うので片付く。
    expect(await t.returned(100, 6)).toMatchObject({ reason: 'already_refunded' });
    expect(await left()).toEqual([]);
  });

  test('TC-269-38: 2品の失敗が遅れて届いても、返し直した品を返したことにし、決めていない品には触らない', async () => {
    const t = await sharedShop();
    const price = (name: string, yen: number) => ({ name, price: yen });
    const { game } = await t.newGame({
      products: { x: price('品X', 70), y: price('品Y', 100), z: price('品Z', 70) },
    });
    const { id, ids } = await buyTogether(t, await t.newPlayer(game.id), ['x', 'y', 'z']);
    const [, y = '', z = ''] = ids;
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    for (const one of [y, z]) await t.core.requestRefund(one, by());
    const late = { refundRequestedAt: ago(60), refundSentAt: ago(60) };
    await t.db
      .update(orders)
      .set(late)
      .where(inArray(orders.id, [y, z]));
    await t.core.requestRefund(z, by());
    await t.refund(id, 170, { occurredAt: ago(50) });
    await t.refund(id, 70, { occurredAt: on(1) });
    const early = { amount: 170, occurredAt: ago(40) };
    expect(await t.risk('payment.refund_failed', id, early)).toMatchObject({ status: 'applied' });
    expect(await t.statuses(ids)).toEqual(['paid', 'paid', 'refunded']);
    const todos = (await t.core.listTodos()).filter((todo) => ids.includes(todo.id));
    expect(todos).toMatchObject([{ id: y, reason: 'refund_failed' }]);
    expect(await t.core.auditLedger()).toEqual([]);
    expect(0 - (await t.core.ledgerBalance(`game:${game.id}:unallocated`))).toBe(170);
  });

  test('TC-269-39: 返し直しまで済んだあとで前の失敗が届いても、買った人にも運営にも、届かなかったとは知らせない', async () => {
    const t = await bought();
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    await t.ask(t.b);
    const late = { refundRequestedAt: ago(60), refundSentAt: ago(60) };
    await t.db.update(orders).set(late).where(eq(orders.id, t.b));
    await t.ask(t.b);
    await t.refund(t.id, 100, { occurredAt: ago(55) });
    await t.refund(t.id, 100, { occurredAt: on(1) });
    const letters = () => t.db.$count(schema.mails, eq(schema.mails.userId, t.player.userId));
    const before = { letters: await letters(), alerts: t.alerts.length };
    const early = { amount: 100, occurredAt: ago(50) };
    expect(await t.risk('payment.refund_failed', t.id, early)).toMatchObject({
      reason: 'refunded_again',
    });
    expect({ letters: await letters(), alerts: t.alerts.length }).toEqual(before);
    expect(await t.read()).toMatchObject({ items: { a: 1, c: 1 }, sales: 250, gaps: [] });
  });

  test('TC-269-40: どの品の分か分からない返金が残っている間は、それより前の失敗も人が見る', async () => {
    const t = await bought();
    expect(await t.returned(30, 5)).toMatchObject({ reason: 'amount_mismatch' });
    expect(await t.failed(80, 3)).toMatchObject({ reason: 'refund_failed_partly' });
    expect(await t.read()).toMatchObject({ statuses: PAID, items: ALL, sales: 350 });
  });
});

describe('申し立て', () => {
  test('TC-269-15: 一部だけの申し立てでも、品は全部止める。負けた額だけを売上から引く', async () => {
    const t = await bought();
    await t.dispute('payment.disputed', 70);
    expect(await t.read()).toMatchObject({
      ...{ statuses: ['disputed', 'disputed', 'disputed'], items: {}, sales: 350 },
    });
    expect(t.alerts.filter(({ kind }) => kind === 'disputed')).toHaveLength(1);
    expect((await t.todos()).filter(({ kind }) => kind === 'dispute')).toHaveLength(1);
    await t.dispute('payment.dispute_lost', 70);
    const lost = {
      statuses: ['refunded', 'refunded', 'refunded'],
      items: {},
      sales: 280,
      gaps: [],
    };
    expect(await t.read()).toEqual(lost);
    // 同じ知らせがもう一度届いても、引くのは1回だけ。
    await t.dispute('payment.dispute_lost', 70);
    expect(await t.read()).toEqual(lost);
    expect(
      await t.db.query.users.findFirst({ where: eq(schema.users.id, t.player.userId) }),
    ).toMatchObject({ purchasesBlockedAt: expect.any(Date) as Date });
    // 残った売上は、次の振込に1回だけ入る。
    await t.makeOld(t.ids);
    expect(await t.core.settlePayouts(FEB)).toMatchObject([{ gross: 280 }]);
  });

  test('TC-269-16: 勝つと、返金してあった品のほかは元に戻る', async () => {
    const t = await bought();
    await t.ask(t.b);
    await t.returned(100);
    await t.dispute('payment.disputed', 250);
    expect(await t.read()).toMatchObject({ items: {}, sales: 250 });
    await t.dispute('payment.dispute_won', 250);
    expect(await t.read()).toEqual({
      ...{ statuses: ['paid', 'refunded', 'paid'], items: { a: 1, c: 1 }, sales: 250, gaps: [] },
    });
  });

  test('TC-269-17: 何件か負けても、引くのは引き落とした額まで。返した分を二重には引かない', async () => {
    const t = await bought();
    await t.ask(t.c);
    await t.returned(200);
    await t.dispute('payment.dispute_lost', 60);
    expect(await t.read()).toMatchObject({ items: {}, sales: 90, gaps: [] });
    await t.dispute('payment.dispute_lost', 500, 'dp_2');
    expect(await t.read()).toMatchObject({ sales: 0, gaps: [] });
    expect(await t.dispute('payment.dispute_lost', 10, 'dp_3')).toMatchObject({
      reason: 'already_refunded',
    });
  });

  test('TC-269-18: 負けたあとの残りは、1品ずつでも全部でも返せる。届かなければ、負けた分だけを引いたままにする', async () => {
    const t = await bought();
    await t.dispute('payment.dispute_lost', 70);
    // 番号の順に引くので、どの品の残りかは決まっていない。
    const rests = (await t.rows()).map(
      ({ amount, returnedAmount }) => amount - (returnedAmount ?? amount),
    );
    expect(rests.reduce((total, one) => total + one, 0)).toBe(280);
    expect(await t.returned(280)).toEqual(applied);
    expect(await t.read()).toMatchObject({ items: {}, sales: 0, gaps: [] });
    await t.failed(280, 400);
    expect(await t.read()).toMatchObject({ items: {}, sales: 280, gaps: [] });
    await t.returned(280, 500);
    expect(await t.read()).toMatchObject({ items: {}, sales: 0, gaps: [] });
  });

  test('TC-269-19: 残りの返金の知らせが、負けた知らせより先に届いても、合計が合う', async () => {
    const t = await bought();
    await t.dispute('payment.disputed', 70);
    expect(await t.returned(280)).toMatchObject({ reason: 'amount_mismatch' });
    await t.dispute('payment.dispute_lost', 70);
    expect(await t.read()).toMatchObject({ items: {}, sales: 0, gaps: [] });
    expect((await t.todos()).filter(({ kind }) => kind === 'payment')).toEqual([]);
  });

  test('TC-269-20: 動かないと決めたのが間違いだった品は、負けても返しても、開発者の取り分を残す', async () => {
    const t = await bought();
    await t.core.requestRefund(t.b, by(), 'broken');
    await t.returned(100);
    await t.core.restoreRefundedShare(t.b, by());
    expect(await t.read()).toMatchObject({ sales: 350, gaps: [] });
    await t.failed(100, 200);
    expect(await t.read()).toMatchObject({ sales: 350, items: ALL, gaps: [] });
    await t.dispute('payment.dispute_lost', 350);
    expect(await t.read()).toMatchObject({ sales: 100, items: {}, gaps: [] });
  });

  test('TC-269-21: 不正利用の警告が届くと、残っている品を全部返す。合計が自動の上限を超えれば、人が見る', async () => {
    const t = await bought({ autoRefundMax: 250 });
    expect(await t.risk('payment.fraud_warning', t.id)).toMatchObject({ reason: 'fraud_warning' });
    await t.ask(t.b);
    await t.returned(100);
    expect(await t.risk('payment.fraud_warning', t.id)).toEqual(applied);
    expect((await t.readWork()).refunds).toMatchObject([{ total: 350, isAutomatic: true }]);
    await t.returned(350);
    expect(await t.read()).toMatchObject({ items: {}, sales: 0, gaps: [] });
  });

  test('TC-269-26: 「要対応」の申し立ては1件にまとめ、返し終えた品ではなく、結果を待っている品を出す', async () => {
    const t = await bought();
    const [first = ''] = t.ids.toSorted();
    await t.ask(first);
    const [{ amount } = { amount: 0 }] = (await t.rows()).filter(({ id }) => id === first);
    await t.returned(amount);
    await t.dispute('payment.disputed', 10);
    const found = (await t.todos()).filter(({ kind }) => kind === 'dispute');
    expect(found).toHaveLength(1);
    expect(found).not.toMatchObject([{ orderId: first }]);
  });

  test.each([
    ['全部', [0, 1, 2], 350],
    ['1品', [1], 100],
  ])(
    'TC-269-32: %sを返したあとで申し立てに負け、その返金も届かなければ、負けた額を引き、品は止めたままにする',
    async (_, picked, amount) => {
      const t = await bought();
      await t.ask(...picked.map((i) => t.ids[i] ?? ''));
      await t.payOut();
      await t.returned(amount);
      await t.dispute('payment.disputed', 350);
      await t.dispute('payment.dispute_lost', 350);
      await t.failed(amount, 400);
      expect(await t.read()).toEqual({
        ...{ statuses: ['refunded', 'refunded', 'refunded'], items: {}, sales: 0, gaps: [] },
      });
      // もう全額が買った人に戻っているので、返すものはない。
      expect((await t.todos()).filter(({ kind }) => kind === 'order')).toEqual([]);
      await expect(t.core.recordOtherRefund(t.b, 'bank_transfer', by())).rejects.toThrow();
      const where = eq(schema.users.id, t.player.userId);
      const user = await t.db.query.users.findFirst({ where });
      expect(user?.purchasesBlockedAt).toBeInstanceOf(Date);
    },
  );

  test('TC-269-33: 返したあとで一部だけ負け、その返金が届かなければ、負けた額を除いた残りだけを返せる', async () => {
    const t = await bought();
    await t.ask(t.a, t.b, t.c);
    await t.payOut();
    await t.returned(350);
    await t.dispute('payment.dispute_lost', 70);
    await t.failed(350, 400);
    expect(await t.read()).toMatchObject({ items: {}, sales: 280, gaps: [] });
    await t.returned(280, 500);
    expect(await t.read()).toMatchObject({ items: {}, sales: 0, gaps: [] });
    expect((await t.todos()).filter(({ kind }) => kind === 'order')).toEqual([]);
  });
});

import { randomUUID } from 'node:crypto';
import { and, eq, ne, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import type { OperatorAlert } from '@game-api/core';
import { schema } from '@game-api/db';
import { FakePaymentProvider } from '@game-api/payments';
import { by, temporaryHarness, useHarness } from './support/harness.ts';
import { notify } from './support/notify.ts';

const h = await useHarness();
const applied = { status: 'applied' };

async function bought(product = 'stage2', options = {}) {
  const { game } = await h.newGame();
  const player = await h.newPlayer(game.id);
  const order = await h.buy(player, product, options);
  const status = async () =>
    (await h.db.query.orders.findFirst({ where: eq(schema.orders.id, order.id) }))?.status;
  const sales = () => h.core.ledgerBalance(`game:${game.id}:unallocated`);
  return { game, player, order, status, sales };
}
const canBuy = (player: Parameters<typeof h.order>[0]) =>
  h.order(player, 'gacha').then(
    () => true,
    () => false,
  );

describe('カード会社への申し立て', () => {
  test('TC-DSP-01: 届くと品と購入が止まり、勝つと元に戻る', async () => {
    const { player, order, status, sales } = await bought();
    expect(await h.risk('payment.disputed', order.id)).toEqual(applied);
    expect(await status()).toBe('disputed');
    expect(await h.quantities(player.id)).toEqual({});
    expect(await canBuy(player)).toBe(false);
    // 結果が出るまで、お金の記録は動かさない。
    expect(await sales()).toBe(-300);

    expect(await h.risk('payment.dispute_won', order.id)).toEqual(applied);
    expect(await status()).toBe('paid');
    expect(await h.quantities(player.id)).toEqual({ stage2: 1 });
    expect(await canBuy(player)).toBe(true);
    expect(await sales()).toBe(-300);
  });

  test('TC-DSP-02: 負けると返金と同じ扱いになり、購入は止まったまま', async () => {
    const { player, order, status, sales } = await bought();
    await h.risk('payment.disputed', order.id);
    expect(await h.risk('payment.dispute_lost', order.id)).toEqual(applied);
    expect(await status()).toBe('refunded');
    expect(await h.quantities(player.id)).toEqual({});
    expect(await sales()).toBe(0);
    expect(await canBuy(player)).toBe(false);
  });

  test.each([
    ['disputed', 'dispute_won', 'paid', 1, -300],
    ['disputed', 'dispute_lost', 'refunded', 0, 0],
  ] as const)(
    'TC-DSP-03: %s と %s は、順番が逆でも、2回ずつ届いても、結果が同じ',
    async (opened, closed, status, count, sales) => {
      const orders = [
        [opened, closed],
        [closed, opened],
        [opened, opened, closed, closed],
        [closed, closed, opened, opened],
        [closed, opened, closed, opened],
      ];
      for (const events of orders) {
        const b = await bought();
        for (const type of events) await h.risk(`payment.${type}`, b.order.id);
        const { stage2 = 0 } = await h.quantities(b.player.id);
        expect([events, await b.status(), stage2, await b.sales()]).toEqual([
          events,
          ...[status, count, sales],
        ]);
      }
    },
  );

  /** 知らせを集める。後から来た人のテストと混ざらないように、自分の注文の分だけを見る。 */
  async function watched() {
    const alerts: OperatorAlert[] = [];
    const t = await temporaryHarness({
      onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
    });
    const { game } = await t.newGame();
    const buy = async () => (await t.buy(await t.newPlayer(game.id), 'stage2')).id;
    const about = (id: string) =>
      alerts.filter((alert) => 'orderId' in alert && alert.orderId === id);
    const todo = async (id: string) =>
      (await t.core.listTodos()).find((one) => 'orderId' in one && one.orderId === id);
    return { ...t, alerts, buy, about, todo };
  }
  const respondBy = new Date('2031-03-04T23:30:00Z');
  const until = respondBy.toISOString();

  test('TC-39-01: 1件目から期限と一緒に知らせ、要対応の上に出す。重ねて届いても1回だけ', async () => {
    const t = await watched();
    const [plain, id] = [await t.buy(), await t.buy()];
    await t.risk('payment.disputed', plain);
    await t.risk('payment.disputed', id, { respondBy });
    await t.risk('payment.disputed', id, { respondBy });
    expect(t.about(id)).toEqual([{ kind: 'disputed', orderId: id, respondBy: until }]);
    expect(t.about(plain)).toEqual([{ kind: 'disputed', orderId: plain, respondBy: null }]);
    expect(await t.todo(id)).toMatchObject({ kind: 'dispute', respondBy: until, until });
    const ours = (await t.core.listTodos()).flatMap((one) =>
      'orderId' in one && [plain, id].includes(one.orderId ?? '') ? [one.orderId] : [],
    );
    expect(ours).toEqual([id, plain]);
  });

  test.each(['dispute_won', 'dispute_lost'] as const)(
    'TC-39-02: 結果(%s)が先に届いた申し立ては、もう反論できないので知らせない',
    async (closed) => {
      const t = await watched();
      const id = await t.buy();
      await t.risk(`payment.${closed}`, id);
      await t.risk('payment.disputed', id, { respondBy });
      expect(t.about(id)).toEqual([]);
      expect(await t.todo(id)).toBeUndefined();
    },
  );

  test('TC-39-03: 2件目、返金のあと、知らない支払いへの申し立ても、期限と一緒に知らせる', async () => {
    const t = await watched();
    const [twice, refunded] = [await t.buy(), await t.buy()];
    await t.risk('payment.disputed', twice);
    await t.risk('payment.dispute_won', twice);
    await t.refund(refunded, 300);
    t.alerts.length = 0;
    for (const id of [twice, refunded]) {
      await t.risk('payment.disputed', id, { respondBy });
      expect(t.about(id)).toEqual([{ kind: 'disputed', orderId: id, respondBy: until }]);
      expect(await t.todo(id)).toMatchObject({ kind: 'payment', respondBy: until, until });
    }
    await t.risk('payment.disputed', randomUUID(), { respondBy });
    expect(t.alerts.at(-1)).toEqual({ kind: 'disputed', orderId: null, respondBy: until });
  });

  test('TC-39-08: 前の1件が片付く前に別の申し立てが来たら、それも期限と一緒に知らせる', async () => {
    const t = await watched();
    const id = await t.buy();
    const second = new Date('2031-03-01T00:00:00Z');
    await t.risk('payment.disputed', id, { disputeId: 'dp_1', respondBy });
    await t.risk('payment.disputed', id, { disputeId: 'dp_1', respondBy });
    expect(t.about(id)).toHaveLength(1);
    expect(await t.risk('payment.disputed', id, { disputeId: 'dp_2', respondBy: second })).toEqual({
      status: 'needs_review',
      reason: 'second_dispute',
    });
    expect(t.about(id)[1]).toMatchObject({ kind: 'disputed', respondBy: second.toISOString() });
    const deadlines = (await t.core.listTodos()).flatMap((one) =>
      'respondBy' in one && one.orderId === id ? [one.until] : [],
    );
    expect(deadlines).toEqual([second.toISOString(), until]);
  });

  test('TC-39-09: 返金のあとの申し立ても、結果が出たら、期限を出さない', async () => {
    const t = await watched();
    const [before, after] = [await t.buy(), await t.buy()];
    for (const id of [before, after]) await t.refund(id, 300);
    const dispute = { disputeId: `dp_${before}`, respondBy };
    await t.risk('payment.dispute_lost', before, dispute);
    await t.risk('payment.disputed', before, dispute);
    // 反論はできないが、返金と二重に引かれているので、人が見る。
    expect(t.about(before)).toMatchObject([{ kind: 'payment_review' }]);
    await t.risk('payment.disputed', after, { ...dispute, disputeId: `dp_${after}` });
    await t.risk('payment.dispute_lost', after, { disputeId: `dp_${after}` });
    for (const id of [before, after]) {
      expect(await t.todo(id)).toMatchObject({
        ...{ kind: 'payment', isDecided: true, respondBy: null, until: null },
      });
    }
  });

  test.each([
    [['disputed'], 'disputed', 0, 1],
    [['disputed', 'dispute_won'], 'paid', 1, 0],
    [['dispute_won', 'disputed'], 'paid', 1, 0],
    [['disputed', 'dispute_lost'], 'refunded', 0, 0],
    [['dispute_lost', 'disputed'], 'refunded', 0, 0],
  ] as const)(
    'TC-39-10: %j が支払いの通知より先に届いても、後から届いたときと同じになる',
    async (events, status, count, open) => {
      const t = await watched();
      const { game } = await t.newGame();
      const player = await t.newPlayer(game.id);
      const { id } = await t.order(player, 'stage2');
      await t.core.startCheckout(player.userId, id);
      for (const type of events) {
        await t.risk(`payment.${type}`, id, { disputeId: `dp_${id}`, respondBy });
      }
      expect(await t.pay(id, 300)).toEqual(applied);
      const order = await t.db.query.orders.findFirst({ where: eq(schema.orders.id, id) });
      const { stage2 = 0 } = await t.quantities(player.id);
      expect([order?.status, stage2, t.about(id).length]).toEqual([status, count, open]);
      expect(await t.core.ledgerBalance(`game:${game.id}:unallocated`)).toBe(
        status === 'refunded' ? 0 : -300,
      );
      expect((await t.todo(id))?.kind).toBe(open ? 'dispute' : undefined);
    },
  );

  test('TC-39-12: 申し立てと支払いの通知が同時に届いても、品は止まる', async () => {
    const t = await watched();
    const { game } = await t.newGame();
    const late = (ms: number) => new Promise((done) => setTimeout(done, ms));
    // ずれによって起きたり起きなかったりするので、少しずつずらして何度も送る。
    const ids: string[] = [];
    for (let i = 0; i < 48; i += 1) {
      const player = await t.newPlayer(game.id);
      const { id } = await t.order(player, 'stage2');
      await t.core.startCheckout(player.userId, id);
      ids.push(id);
    }
    const results: (string | undefined)[] = [];
    for (const [i, id] of ids.entries()) {
      await Promise.all([
        t.pay(id, 300),
        late(i % 12).then(() => t.risk('payment.disputed', id, { disputeId: `dp_${id}` })),
      ]);
      const order = await t.db.query.orders.findFirst({ where: eq(schema.orders.id, id) });
      results.push(order?.status);
    }
    expect(results).toEqual(Array(48).fill('disputed'));
  });

  test('TC-39-13: 2件の申し立てが続いているあいだは、どちらが先に勝っても、残りが片付くまで品を止める', async () => {
    for (const [first, second] of [
      ['a', 'b'],
      ['b', 'a'],
    ]) {
      const { order, status, player } = await bought();
      const of = (name = '') => ({ disputeId: `dp_${name}_${order.id}` });
      await h.risk('payment.disputed', order.id, of('a'));
      await h.risk('payment.disputed', order.id, of('b'));
      await h.risk('payment.dispute_won', order.id, of(first));
      expect(await status()).toBe('disputed');
      await h.risk('payment.dispute_won', order.id, of(second));
      expect(await status()).toBe('paid');
      expect(await h.quantities(player.id)).toEqual({ stage2: 1 });
    }
    // 別の申し立ての勝ちだけが先に届いていても、この申し立てで品は止まる。
    const early = await bought();
    await h.risk('payment.dispute_won', early.order.id, { disputeId: `dp_x_${early.order.id}` });
    await h.risk('payment.disputed', early.order.id, { disputeId: `dp_y_${early.order.id}` });
    expect(await early.status()).toBe('disputed');

    // 片付いた申し立ての通知が重ねて届いても、2回目の申し立てとは見ない。
    const { order, status } = await bought();
    const same = { disputeId: `dp_${order.id}` };
    await h.risk('payment.disputed', order.id, same);
    await h.risk('payment.dispute_won', order.id, same);
    expect(await h.risk('payment.disputed', order.id, same)).toEqual({
      ...{ status: 'ignored', reason: 'already_released' },
    });
    expect(await status()).toBe('paid');
  });

  test('TC-39-14: 先に届いた申し立てを運営が確かめていても、支払いが届くともう一度出す。警告はやり直さない', async () => {
    const t = await watched();
    const { game } = await t.newGame();
    const start = async () => {
      const player = await t.newPlayer(game.id);
      const { id } = await t.order(player, 'stage2');
      await t.core.startCheckout(player.userId, id);
      return id;
    };
    const [disputed, warned, other] = [await start(), await start(), await start()];
    const eventOf = (id: string) =>
      t.db.query.providerEvents.findFirst({
        where: and(
          eq(schema.providerEvents.paymentId, `pay_${id}`),
          ne(schema.providerEvents.type, 'payment.succeeded'),
        ),
      });
    await t.risk('payment.disputed', disputed, { disputeId: `dp_${disputed}` });
    await t.core.markReviewed('fake', (await eventOf(disputed))?.eventId ?? '', by());
    await t.pay(disputed, 300);
    expect(await t.todo(disputed)).toMatchObject({ kind: 'dispute' });

    await t.risk('payment.fraud_warning', warned);
    await t.pay(warned, 300);
    expect(await eventOf(warned)).toMatchObject({ reason: 'unknown_payment' });

    // やり直した分も、販売を止めるかどうかの数に入る。
    await t.risk('payment.disputed', other, { disputeId: `dp_${other}` });
    await t.pay(other, 300);
    expect(t.alerts).toContainEqual(expect.objectContaining({ kind: 'sales_stopped' }));
  });

  test('TC-39-16: 少額の警告が支払いの通知と重なっても、返金を頼むか、送り直してもらう', async () => {
    const provider = new FakePaymentProvider({ secret: 'test-secret' });
    const t = await temporaryHarness({ providers: [provider], autoRefundMax: 300 });
    const { game } = await t.newGame();
    const start = async () => {
      const player = await t.newPlayer(game.id);
      const { id } = await t.order(player, 'stage2');
      await t.core.startCheckout(player.userId, id);
      return id;
    };
    const waiting = async (count: number) => {
      const find = () =>
        t.db.execute(sql`select 1 from pg_locks where locktype = 'advisory' and not granted
          and database = (select oid from pg_database where datname = current_database())`);
      await expect.poll(async () => (await find()).rows.length).toBe(count);
    };
    // 支払いの順番待ちに並べてから一度に動かし、どちらが先に処理されるかを決める。
    const inOrder = async (id: string, sends: (() => Promise<unknown>)[]) => {
      const sent: Promise<PromiseSettledResult<unknown>[]>[] = [];
      await t.db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(7304, hashtext(${`pay_${id}`}))`);
        for (const [i, send] of sends.entries()) {
          sent.push(Promise.allSettled([send()]));
          await waiting(i + 1);
        }
      });
      return (await Promise.all(sent)).flat().map(({ status }) => status);
    };
    const sendsOf = (id: string) => ({
      pay: () => t.pay(id, 300),
      warn: () => t.risk('payment.fraud_warning', id),
    });
    const [early, late] = [await start(), await start()];
    const paidFirst = sendsOf(early);
    expect(await inOrder(early, [paidFirst.pay, paidFirst.warn])).toEqual(
      Array(2).fill('fulfilled'),
    );
    expect(provider.refundRequests).toHaveLength(1);

    // 警告が先に見たときは注文がまだ分からない。通知を失敗にし、送り直しで返金を頼む。
    const warnedFirst = sendsOf(late);
    expect(await inOrder(late, [warnedFirst.warn, warnedFirst.pay])).toEqual([
      ...['rejected', 'fulfilled'],
    ]);
    expect(provider.refundRequests).toHaveLength(1);
    await warnedFirst.warn();
    expect(provider.refundRequests).toHaveLength(2);
  });

  test('TC-DSP-04: 同じ番号の通知がもう一度届いても、何も変わらない', async () => {
    const { order, status } = await bought();
    const { headers, body } = h.provider.signedRiskEvent('payment.disputed', order.id);
    const send = () => notify(h.core, 'fake', { headers: new Headers(headers), rawBody: body });
    expect(await send()).toEqual(applied);
    await h.risk('payment.dispute_won', order.id);
    expect(await send()).toEqual({ status: 'duplicate' });
    expect(await status()).toBe('paid');
  });

  test('TC-DSP-06: 申し立て中に返金が済んだら、返金で終わる', async () => {
    const { player, order, status, sales } = await bought();
    await h.risk('payment.disputed', order.id);
    expect(await h.refund(order.id, 300)).toEqual(applied);
    expect(await status()).toBe('refunded');
    expect(await h.quantities(player.id)).toEqual({});
    expect(await sales()).toBe(0);
    expect(await h.risk('payment.dispute_lost', order.id)).toMatchObject({ status: 'ignored' });
    expect(await sales()).toBe(0);
  });

  test('TC-DSP-07: 返金の後の申し立て、2件目の申し立て、知らない支払いは、人の確認へ回す', async () => {
    const refunded = await bought();
    await h.refund(refunded.order.id, 300);
    const review = (reason: string) => ({ status: 'needs_review', reason });
    expect(await h.risk('payment.disputed', refunded.order.id)).toEqual(
      review('disputed_after_refund'),
    );
    const twice = await bought();
    await h.risk('payment.disputed', twice.order.id);
    await h.risk('payment.dispute_won', twice.order.id);
    expect(await h.risk('payment.disputed', twice.order.id)).toEqual(review('second_dispute'));
    expect(await h.risk('payment.disputed', randomUUID())).toEqual(review('unknown_payment'));
  });

  test('TC-DSP-08: 申し立て中の支払いの通知が重ねて届いても、品は戻らない', async () => {
    const { player, order } = await bought();
    await h.risk('payment.disputed', order.id);
    expect(await h.pay(order.id, 300)).toMatchObject({ reason: 'already_paid' });
    expect(await h.quantities(player.id)).toEqual({});
  });
});

describe('不正利用の警告', () => {
  test('TC-FRD-01: 少額なら自動で返金を頼み、それより高ければ人が決める', async () => {
    const f = await temporaryHarness({ autoRefundMax: 300 });
    const { game } = await f.newGame();
    const player = await f.newPlayer(game.id);
    const cheap = await f.buy(player, 'stage2');
    expect(await f.risk('payment.fraud_warning', cheap.id)).toEqual(applied);
    expect(f.provider.refundRequests).toEqual([
      { orderId: cheap.id, paymentId: `pay_${cheap.id}`, amount: 300, currency: 'JPY' },
    ]);
    // 返金が済んだ知らせが届くまでは、品はそのまま。
    expect(await f.quantities(player.id)).toEqual({ stage2: 1 });

    const strict = await temporaryHarness({ autoRefundMax: 299 });
    const other = await strict.newPlayer((await strict.newGame()).game.id);
    const { id } = await strict.buy(other, 'stage2');
    expect(await strict.risk('payment.fraud_warning', id)).toEqual({
      ...{ status: 'needs_review', reason: 'fraud_warning' },
    });
    expect(strict.provider.refundRequests).toEqual([]);
  });

  test('TC-FRD-02: 返金に失敗したら通知も失敗し、送り直しで返金される', async () => {
    let fail = true;
    class Flaky extends FakePaymentProvider {
      override refund(...args: Parameters<FakePaymentProvider['refund']>) {
        return fail ? Promise.reject(new Error('stripe is down')) : super.refund(...args);
      }
    }
    const provider = new Flaky({ secret: 'test-secret' });
    const f = await temporaryHarness({ providers: [provider] });
    const player = await f.newPlayer((await f.newGame()).game.id);
    const order = await f.buy(player, 'stage2');
    const { headers, body } = provider.signedRiskEvent('payment.fraud_warning', order.id);
    const send = () => notify(f.core, 'fake', { headers: new Headers(headers), rawBody: body });
    await expect(send()).rejects.toThrow('stripe is down');
    fail = false;
    expect(await send()).toEqual(applied);
    expect(provider.refundRequests).toHaveLength(1);
  });

  test('TC-FRD-03: 返金や申し立てが済んだ支払いへの警告では、何もしない', async () => {
    const { order } = await bought();
    await h.refund(order.id, 300);
    const count = h.provider.refundRequests.length;
    expect(await h.risk('payment.fraud_warning', order.id)).toMatchObject({ status: 'ignored' });
    expect(h.provider.refundRequests).toHaveLength(count);
  });
});

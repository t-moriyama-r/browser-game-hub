import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { schema } from '@game-api/db';
import { FakePaymentProvider } from '@game-api/payments';
import { temporaryHarness, useHarness } from './support/harness.ts';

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

  test('TC-DSP-04: 同じ番号の通知がもう一度届いても、何も変わらない', async () => {
    const { order, status } = await bought();
    const { headers, body } = h.provider.signedRiskEvent('payment.disputed', order.id);
    const send = () =>
      h.core.handleWebhook('fake', { headers: new Headers(headers), rawBody: body });
    expect(await send()).toEqual(applied);
    await h.risk('payment.dispute_won', order.id);
    expect(await send()).toEqual({ status: 'duplicate' });
    expect(await status()).toBe('paid');
  });

  test('TC-DSP-05: コインの購入への申し立てでは、残りのコインが止まり、勝つと期限も元のまま戻る', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    const coins = await h.buyCoins(player, 300);
    await h.buy(player, 'gacha', { draws: 5, payWith: 'direct' });
    const before = await h.core.getCoins(player.userId);
    await h.risk('payment.disputed', coins.id);
    expect(await h.balance(player)).toBe(0);
    await h.risk('payment.dispute_won', coins.id);
    expect(await h.core.getCoins(player.userId)).toEqual(before);

    await h.buyCoins(player, 100);
    await h.risk('payment.dispute_lost', coins.id);
    // 別に買ったコインは残る。
    expect(await h.balance(player)).toBe(100);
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
    const send = () =>
      f.core.handleWebhook('fake', { headers: new Headers(headers), rawBody: body });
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

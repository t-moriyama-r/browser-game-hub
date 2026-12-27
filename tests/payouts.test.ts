/** 開発者への精算と振込。お金の計算なので、境目の1円まで確かめる。 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { schema } from '@game-api/db';
import { FakePayoutProvider, type SendInput } from '@game-api/payments';
import { by, temporaryHarness, type createHarness } from './support/harness.ts';

type Harness = Awaited<ReturnType<typeof createHarness>>;

/** 1円から売れる、値段の違う品。 */
const priced = (...prices: number[]) => ({
  products: Object.fromEntries(prices.map((price) => [`p${price}`, { name: `${price}円`, price }])),
});

/** 日本時間の日付。時刻は正午。 */
const jst = (date: string, time = '12:00') => new Date(`${date}T${time}:00+09:00`);

async function sell(t: Harness, gameId: string, price: number, paidAt: Date) {
  const order = await t.buy(await t.newPlayer(gameId), `p${price}`);
  await t.db.update(schema.orders).set({ paidAt }).where(eq(schema.orders.id, order.id));
  return order;
}

async function payouts(options: Parameters<typeof temporaryHarness>[0] = {}) {
  const t = await temporaryHarness(options);
  /** ほかのテストの開発者の分は、見ない。 */
  const settle = async (developerId: string, now: Date) =>
    (await t.core.settlePayouts(now)).filter((payout) => payout.developerId === developerId);
  const finish = (payoutId: string, type: 'payout.paid' | 'payout.failed' = 'payout.paid') =>
    t.payoutEvent({ id: randomUUID(), type, payoutId });
  return { ...t, settle, finish };
}

describe('精算', () => {
  test('TC-OUT-01: 売れた月の翌月末に、売上の8割を振り込む。月の境目は日本の時刻で分ける', async () => {
    const t = await payouts();
    const { developer, game } = await t.newGame(priced(6_250, 10_000));
    await sell(t, game.id, 10_000, jst('2026-01-31', '23:59'));
    await sell(t, game.id, 6_250, jst('2026-02-01', '00:00'));
    const { developerId } = developer;
    // 月末に動かすので、2月27日はまだ1月分に届かない。
    expect(await t.settle(developerId, jst('2026-02-27'))).toEqual([]);
    expect(await t.settle(developerId, jst('2026-02-28'))).toMatchObject([
      { gross: 10_000, amount: 8_000, status: 'draft' },
    ]);
    // 何度動かしても、二重にはならない。
    expect(await t.settle(developerId, jst('2026-02-28'))).toEqual([]);
    expect(await t.settle(developerId, jst('2026-03-31'))).toMatchObject([
      { gross: 6_250, amount: 5_000 },
    ]);
    expect(await t.core.ledgerBalance(`developer:${developerId}:payable`)).toBe(-13_000);
    expect(await t.core.ledgerBalance(`game:${game.id}:unallocated`)).toBe(0);
  });

  test('TC-OUT-02: 取り分が5,000円に1円でも足りなければ、次の月に繰り越す', async () => {
    const t = await payouts();
    const { developer, game } = await t.newGame(priced(6_249, 50));
    await sell(t, game.id, 6_249, jst('2026-01-10'));
    expect(await t.settle(developer.developerId, jst('2026-02-28'))).toEqual([]);
    await sell(t, game.id, 50, jst('2026-02-10'));
    // 6,299円の8割は5,039.2円。1円に満たない分は切り捨てる。
    expect(await t.settle(developer.developerId, jst('2026-03-31'))).toMatchObject([
      { gross: 6_299, amount: 5_039 },
    ]);
  });

  test('TC-OUT-03: 返金した売上は入れず、振り込んだあとの返金は次の精算から引く', async () => {
    const t = await payouts();
    const { developer, game } = await t.newGame(priced(10_000, 7_000, 8_000));
    const { developerId } = developer;
    const later = await sell(t, game.id, 10_000, jst('2026-01-10'));
    const before = await sell(t, game.id, 7_000, jst('2026-01-11'));
    await t.refund(before.id, 7_000);
    expect(await t.settle(developerId, jst('2026-02-28'))).toMatchObject([{ gross: 10_000 }]);

    await t.refund(later.id, 10_000);
    // 差し引きが負の間は振り込まない。
    await sell(t, game.id, 8_000, jst('2026-02-10'));
    expect(await t.settle(developerId, jst('2026-03-31'))).toEqual([]);
    await sell(t, game.id, 10_000, jst('2026-03-10'));
    expect(await t.settle(developerId, jst('2026-04-30'))).toMatchObject([
      { gross: 8_000, amount: 6_400 },
    ]);
  });

  test('TC-OUT-04: 申し立ての途中の売上は待ち、勝てば次に入り、負ければ入らない', async () => {
    const t = await payouts();
    const { developer, game } = await t.newGame(priced(10_000, 7_000, 9_000));
    const { developerId } = developer;
    await sell(t, game.id, 10_000, jst('2026-01-10'));
    const won = await sell(t, game.id, 7_000, jst('2026-01-10'));
    const lost = await sell(t, game.id, 9_000, jst('2026-01-10'));
    await t.risk('payment.disputed', won.id);
    await t.risk('payment.disputed', lost.id);
    expect(await t.settle(developerId, jst('2026-02-28'))).toMatchObject([{ gross: 10_000 }]);
    await t.risk('payment.dispute_won', won.id);
    await t.risk('payment.dispute_lost', lost.id);
    expect(await t.settle(developerId, jst('2026-03-31'))).toMatchObject([{ gross: 7_000 }]);
  });

  test('TC-OUT-05: 同時に動かしても、1つの売上は1つの振込にしか入らない。テスト購入は入らない', async () => {
    const t = await payouts();
    const { developer, game } = await t.newGame(priced(10_000));
    await sell(t, game.id, 10_000, jst('2026-01-10'));
    const local = await t.newPlayer(game.id, undefined, 'http://localhost:5173');
    const practice = await t.buy(local, 'p10000');
    await t.db
      .update(schema.orders)
      .set({ paidAt: jst('2026-01-10') })
      .where(eq(schema.orders.id, practice.id));
    const now = jst('2026-02-28');
    const results = await Promise.all([1, 2, 3].map(() => t.settle(developer.developerId, now)));
    expect(results.flat()).toMatchObject([{ gross: 10_000 }]);
  });
});

describe('振込', () => {
  async function ready(options?: Parameters<typeof temporaryHarness>[0]) {
    const t = await payouts(options);
    const { developer, game } = await t.newGame(priced(10_000));
    await sell(t, game.id, 10_000, jst('2026-01-10'));
    const [payout] = await t.settle(developer.developerId, jst('2026-02-28'));
    if (!payout) throw new Error('payout was not created');
    const status = async () => (await t.core.listPayouts(developer.developerId))[0]?.status;
    return { ...t, developer, game, payout, status };
  }

  test('TC-OUT-06: 運営が確かめるまで送らず、届いた知らせで済みになる。知らせが2回来ても1回だけ数える', async () => {
    const t = await ready();
    expect(t.payoutProvider.sent.size).toBe(0);
    // 送る前に届いた知らせは、数えない。
    expect(await t.finish(t.payout.id)).toBe(false);
    await t.core.approvePayout(t.payout.id, by('確認した'));
    expect([...t.payoutProvider.sent.values()]).toMatchObject([
      { payoutId: t.payout.id, amount: 8_000, reference: `acct_${t.developer.developerId}` },
    ]);
    expect(await t.status()).toBe('approved');
    expect(await t.finish(t.payout.id)).toBe(true);
    expect(await t.finish(t.payout.id)).toBe(false);
    expect(await t.finish(t.payout.id, 'payout.failed')).toBe(false);
    expect(await t.status()).toBe('paid');
    const payable = `developer:${t.developer.developerId}:payable`;
    expect(await t.core.ledgerBalance(payable)).toBe(0);
    await expect(t.core.approvePayout(t.payout.id, by('もう一度'))).rejects.toMatchObject({
      code: 'conflict',
    });
  });

  test('TC-OUT-07: 返事が途切れたら同じ依頼として送り直し、失敗の知らせのあとは別の依頼になる', async () => {
    const t = await ready();
    await t.core.approvePayout(t.payout.id, by('確認した'));
    await t.core.approvePayout(t.payout.id, by('返事がなかった'));
    expect(t.payoutProvider.sent.size).toBe(1);
    await t.finish(t.payout.id, 'payout.failed');
    expect(await t.status()).toBe('failed');
    await t.core.approvePayout(t.payout.id, by('口座を直してもらった'));
    expect(t.payoutProvider.sent.size).toBe(2);
    await t.finish(t.payout.id);
    expect(await t.status()).toBe('paid');
  });

  test('TC-OUT-08: 振込先が止まっている間は送らず、署名の違う知らせも受けない', async () => {
    const t = await ready();
    const reference = `acct_${t.developer.developerId}`;
    await t.payoutEvent({
      ...{ id: randomUUID(), type: 'account.updated', reference, status: 'restricted' },
    });
    await expect(t.core.approvePayout(t.payout.id, by('確認した'))).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(t.payoutProvider.sent.size).toBe(0);
    const { headers, body } = new FakePayoutProvider({ secret: 'wrong' }).signedEvent({
      ...{ id: randomUUID(), type: 'account.updated', reference, status: 'ready' },
    });
    await expect(
      t.core.handlePayoutWebhook('fake', { headers: new Headers(headers), rawBody: body }),
    ).rejects.toMatchObject({ code: 'invalid_signature' });
  });

  test('TC-OUT-09: 1回目の振込まで問題がなければ上限が外れ、申し立てが残っていれば外れない', async () => {
    const sellerRules = { newDeveloperMonthlySales: 100_000, stopSalesAfterReports: 2 };
    const limit = async (t: Awaited<ReturnType<typeof ready>>) =>
      (await t.core.viewSeller(t.developer.developerId)).monthlySalesLimit;
    const clean = await ready({ sellerRules });
    await clean.core.approvePayout(clean.payout.id, by('確認した'));
    expect(await limit(clean)).toBe(100_000);
    await clean.finish(clean.payout.id);
    expect(await limit(clean)).toBeNull();

    const risky = await ready({ sellerRules });
    const next = await risky.buy(await risky.newPlayer(risky.game.id), 'p10000');
    await risky.risk('payment.disputed', next.id);
    await risky.core.approvePayout(risky.payout.id, by('確認した'));
    await risky.finish(risky.payout.id);
    expect(await limit(risky)).toBe(100_000);
  });

  test('TC-OUT-10: 送る途中で通信が切れても、取り消されず、もう一度頼める', async () => {
    class Unstable extends FakePayoutProvider {
      failing = true;
      override send(input: SendInput): Promise<void> {
        return this.failing ? Promise.reject(new Error('timeout')) : super.send(input);
      }
    }
    const provider = new Unstable({ secret: 'payout-secret' });
    const t = await ready({ payoutProviders: [provider] });
    await expect(t.core.approvePayout(t.payout.id, by('確認した'))).rejects.toThrow('timeout');
    expect(await t.status()).toBe('approved');
    provider.failing = false;
    await t.core.approvePayout(t.payout.id, by('もう一度'));
    expect([...provider.sent.keys()]).toEqual([`payout-${t.payout.id}-1`]);
  });
});

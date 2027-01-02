/** 開発者への精算と振込。お金の計算なので、境目の1円まで確かめる。 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import { schema } from '@game-api/db';
import type { OperatorAlert } from '@game-api/core';
import { FakePayoutProvider } from '@game-api/payments';
import { closingDate, closingPayout, developerShare } from '../packages/core/src/settlement.ts';
import { by, payoutRules, temporaryHarness, type createHarness } from './support/harness.ts';
import { notifyPayout } from './support/notify.ts';

type Harness = Awaited<ReturnType<typeof createHarness>>;

/** 1円から売れる、値段の違う品。 */
const priced = (...prices: number[]) => ({
  products: Object.fromEntries(prices.map((price) => [`p${price}`, { name: `${price}円`, price }])),
});

/** 日本時間の日付。時刻は正午。 */
const jst = (date: string, time = '12:00') => new Date(`${date}T${time}:00+09:00`);

/** 月の上限を、3段で上げる。 */
const steps = { monthlySalesSteps: [100_000, 300_000, 900_000], stopSalesAfterReports: 2 };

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
    const t = await payouts({
      // 2件目で販売が止まり、売上がすべて保留になるのを避ける。
      sellerRules: { monthlySalesSteps: [], stopSalesAfterReports: 99 },
    });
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

describe('最低入金額', () => {
  const terms = { minimum: 5_000, cost: { fixed: 450, percent: 0.25 } };

  test.each([
    [5_000, 5_000, 0],
    [4_999, 4_537, 462],
    [3_000, 2_543, 457],
    // 452円で、初めて1円が残る。451円では、1円の0.25%に足りない。
    [452, 1, 451],
    [451, 0, 0],
    [450, 0, 0],
    [0, 0, 0],
    [-800, 0, 0],
  ])('TC-OUT-11: 残りが%i円でやめると、%i円を振り込み、%i円を引く', (share, amount, fee) => {
    expect(closingPayout(terms, share)).toEqual({ amount, fee });
    // 引いた額で、振り込む額にかかる実費をまかなえる。
    if (fee > 0) expect(fee).toBeGreaterThanOrEqual(450 + amount * 0.0025);
  });

  test('TC-OUT-17: 50円の品だけが売れても、どの額で振り込んでもサービスは損をしない', () => {
    for (let gross = 50; gross <= 20_000; gross += 50) {
      const { amount } = closingPayout(terms, developerShare(payoutRules, gross));
      if (amount === 0) continue;
      const spent = amount + gross * 0.036 + 450 + amount * 0.0025;
      expect(gross - spent, `売上${gross}円`).toBeGreaterThanOrEqual(0);
    }
  });

  test('TC-OUT-12: 届かないまま販売をやめた人には、残りから実費を引いて1回だけ振り込む', async () => {
    const t = await payouts();
    const { developer, game } = await t.newGame(priced(3_750));
    const { developerId } = developer;
    await sell(t, game.id, 3_750, jst('2026-01-10'));
    expect(await t.settle(developerId, jst('2026-02-28'))).toEqual([]);
    expect(await t.core.viewSales(developerId)).toMatchObject({
      ...{ unpaid: 3_000, minimumPayout: 5_000, servicePercent: 20, closing: { amount: 2_543 } },
    });
    expect(await t.core.setClosed(developer, true)).toMatchObject({ closed: true });
    // もう買えず、前に買った品は残る。
    await expect(t.order(await t.newPlayer(game.id), 'p3750')).rejects.toMatchObject({
      code: 'not_for_sale',
    });
    const [payout] = await t.settle(developerId, jst('2026-03-31'));
    expect(payout).toMatchObject({ gross: 3_750, amount: 2_543, fee: 457 });
    expect(await t.settle(developerId, jst('2026-04-30'))).toEqual([]);
    expect(await t.core.ledgerBalance(`game:${game.id}:unallocated`)).toBe(0);
    expect(await t.core.ledgerBalance(`developer:${developerId}:payable`)).toBe(-2_543);

    await t.approve(payout?.id ?? '', by('確認した'));
    await t.payOutTwice();
    expect([...t.payoutSender.sent.values()]).toMatchObject([{ amount: 2_543 }]);
    await t.finish(payout?.id ?? '');
    await t.core.deliverMails();
    expect(t.sent.find(({ subject }) => subject.includes('振り込みました'))?.text).toContain(
      '振込の費用457円を引きました',
    );
    // もう一度始めると、また売れる。
    await t.core.setClosed(developer, false);
    await t.order(await t.newPlayer(game.id), 'p3750');
  });

  test('TC-OUT-13: やめても、まだ待っている売上があれば、そろうまで最後の振込をしない', async () => {
    const t = await payouts();
    const { developer, game } = await t.newGame(priced(2_000, 1_000));
    const { developerId } = developer;
    await sell(t, game.id, 2_000, jst('2026-01-10'));
    const later = await sell(t, game.id, 1_000, jst('2026-02-10'));
    await t.core.setClosed(developer, true);
    // 2月の売上は、まだ返金や申し立てが届くかもしれない。
    expect(await t.settle(developerId, jst('2026-02-28'))).toEqual([]);
    await t.risk('payment.disputed', later.id);
    expect(await t.settle(developerId, jst('2026-03-31'))).toEqual([]);
    await t.risk('payment.dispute_won', later.id);
    expect(await t.settle(developerId, jst('2026-04-30'))).toMatchObject([
      { gross: 3_000, amount: 1_945, fee: 455 },
    ]);
  });

  test('TC-OUT-14: 届いていれば何も引かず、実費に届かない残りは台帳に残す', async () => {
    const t = await payouts();
    const [enough, little] = [await t.newGame(priced(6_250)), await t.newGame(priced(500))];
    await sell(t, enough.game.id, 6_250, jst('2026-01-10'));
    await sell(t, little.game.id, 500, jst('2026-01-10'));
    for (const { developer } of [enough, little]) await t.core.setClosed(developer, true);
    const now = jst('2026-02-28');
    expect(await t.settle(enough.developer.developerId, now)).toMatchObject([
      { amount: 5_000, fee: 0 },
    ]);
    expect(await t.settle(little.developer.developerId, now)).toEqual([]);
    expect(await t.core.ledgerBalance(`game:${little.game.id}:unallocated`)).toBe(-500);
  });

  test('TC-OUT-15: 国外の口座には、国外の最低入金額を使う', async () => {
    const abroad = new FakePayoutProvider({ secret: 'payout-secret', countries: ['JP', 'US'] });
    const t = await payouts({ payoutProviders: [abroad] });
    const { developer, game } = await t.newGame(priced(10_000, 2_500), { selling: false });
    const { developerId } = developer;
    await t.core.startSelling(developer, 'US');
    await sell(t, game.id, 10_000, jst('2026-01-10'));
    expect(await t.core.viewSales(developerId)).toMatchObject({ minimumPayout: 10_000 });
    expect(await t.settle(developerId, jst('2026-02-28'))).toEqual([]);
    await sell(t, game.id, 2_500, jst('2026-02-10'));
    expect(await t.settle(developerId, jst('2026-03-31'))).toMatchObject([{ amount: 10_000 }]);
  });

  test('TC-OUT-16: 退会した開発者のゲームは売れなくなり、残りは振り込まれる', async () => {
    const t = await payouts();
    const { developer, game } = await t.newGame(priced(3_750));
    const { developerId } = developer;
    await sell(t, game.id, 3_750, jst('2026-01-10'));
    const row = await t.db.query.developers.findFirst({
      where: eq(schema.developers.id, developerId),
    });
    await t.core.deleteMe(row?.userId ?? '');
    await expect(t.order(await t.newPlayer(game.id), 'p3750')).rejects.toMatchObject({
      code: 'not_for_sale',
    });
    expect(await t.settle(developerId, jst('2026-02-28'))).toMatchObject([{ amount: 2_543 }]);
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
    await t.payOutTwice();
    expect(t.payoutSender.sent.size).toBe(0);
    // 送る前に届いた知らせは、数えない。
    expect(await t.finish(t.payout.id)).toBe(false);
    await t.approve(t.payout.id, by('確認した'));
    await t.payOutTwice();
    expect([...t.payoutSender.sent.values()]).toMatchObject([
      { payoutId: t.payout.id, amount: 8_000, account: `acct_${t.developer.developerId}` },
    ]);
    expect(await t.status()).toBe('approved');
    expect(await t.finish(t.payout.id)).toBe(true);
    expect(await t.finish(t.payout.id)).toBe(false);
    expect(await t.status()).toBe('paid');
    const payable = `developer:${t.developer.developerId}:payable`;
    expect(await t.core.ledgerBalance(payable)).toBe(0);
    await expect(t.approve(t.payout.id, by('もう一度'))).rejects.toMatchObject({
      code: 'conflict',
    });
  });

  test('TC-OUT-07: 何度動かしても1回しか送らず、銀行に断られたら、承認し直してもらってから別の依頼として送る', async () => {
    const t = await ready();
    await t.approve(t.payout.id, by('確認した'));
    await expect(t.approve(t.payout.id, by('もう一度'))).rejects.toMatchObject({
      code: 'conflict',
    });
    await t.payOutTwice();
    await t.payOutTwice();
    expect([...t.payoutSender.sent.keys()]).toEqual([`payout-${t.payout.id}-1`]);
    t.payoutSender.results.set(`payout-${t.payout.id}-1`, 'failed');
    await t.finish(t.payout.id, 'payout.failed');
    expect(await t.status()).toBe('failed');
    await t.approve(t.payout.id, by('口座を直してもらった'));
    await t.payOutTwice();
    expect([...t.payoutSender.sent.keys()][1]).toBe(`payout-${t.payout.id}-2`);
    // 断られた分は、会社の口座へ戻してある。
    expect(t.payoutSender.transfers.map(({ takenBackAt }) => takenBackAt !== null)).toEqual([
      true,
      false,
    ]);
    await t.finish(t.payout.id);
    expect(await t.status()).toBe('paid');
  });

  test('TC-103-01: 済んだ振込が銀行から戻されたら、台帳を戻し、運営と開発者に知らせ、もう一度送れる', async () => {
    const alerts: OperatorAlert[] = [];
    const t = await ready({
      onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
    });
    const { developerId } = t.developer;
    const balances = () =>
      Promise.all(
        [`developer:${developerId}:payable`, 'payout-provider:fake'].map((account) =>
          t.core.ledgerBalance(account),
        ),
      );
    const before = await balances();
    await t.approve(t.payout.id, by('確認した'));
    await t.finish(t.payout.id);
    const sent = await balances();
    expect(sent).toEqual([0, (before[1] ?? 0) - 8_000]);

    const returned = { id: randomUUID(), type: 'payout.failed', payoutId: t.payout.id } as const;
    expect(await Promise.all([t.payoutEvent(returned), t.payoutEvent(returned)])).toContain(true);
    expect(await t.payoutEvent({ ...returned, id: randomUUID() })).toBe(false);
    // 古い成功がもう一度届いても、済んだことにはならない。
    expect(await t.finish(t.payout.id)).toBe(false);
    expect(await balances()).toEqual(before);
    const [view] = await t.core.listPayouts(developerId);
    expect(view).toMatchObject({ status: 'failed', paidAt: null });
    expect(alerts).toEqual([
      { kind: 'payout_returned', payoutId: t.payout.id, developerId, amount: 8_000 },
    ]);
    await t.core.deliverMails();
    const told = t.sent.filter(({ subject }) => subject.includes('銀行から戻されました'));
    expect(told).toHaveLength(1);
    expect(told[0]?.text).toContain('8,000円');

    await t.approve(t.payout.id, by('口座を直してもらった'));
    expect(await t.finish(t.payout.id)).toBe(true);
    expect(await balances()).toEqual(sent);
    // 2回目も戻されることがある。
    expect(await t.finish(t.payout.id, 'payout.failed')).toBe(true);
    expect(await balances()).toEqual(before);
    // 分けた取引は、1つの振込に1つだけ。
    const rows = await t.db.query.ledgerTransactions.findMany({
      where: eq(schema.ledgerTransactions.payoutId, t.payout.id),
    });
    expect(rows.map(({ kind, attempt }) => `${kind} ${attempt}`).sort()).toEqual([
      ...['payout 1', 'payout 2', 'payout_returned 1', 'payout_returned 2', 'settlement 0'],
    ]);
    const again = { kind: 'settlement', payoutId: t.payout.id, attempt: 9 } as const;
    await expect(t.db.insert(schema.ledgerTransactions).values(again)).rejects.toThrow();
    const twice = { kind: 'payout', payoutId: t.payout.id, attempt: 1 } as const;
    await expect(t.db.insert(schema.ledgerTransactions).values(twice)).rejects.toThrow();
  });

  test('TC-103-02: 戻された振込で上がった上限は、元に戻る。そのあとで運営が決めた上限は、変えない', async () => {
    const sellerRules = steps;
    for (const decided of [undefined, 500_000, null]) {
      const t = await ready({ sellerRules });
      const { developerId } = t.developer;
      const limit = async () => (await t.core.viewSeller(developerId)).monthlySalesLimit;
      await t.approve(t.payout.id, by('確認した'));
      await t.finish(t.payout.id);
      expect(await limit()).toBe(300_000);
      if (decided !== undefined)
        await t.core.setMonthlySalesLimit(developerId, decided, by('決め直した'));
      await t.finish(t.payout.id, 'payout.failed');
      expect(await limit()).toBe(decided === undefined ? 100_000 : decided);
    }
  });

  test('TC-103-03: 振込が戻されるたびに、その振込で上がった分だけ下がる。送り直して、また戻されても、2回は下がらない', async () => {
    const t = await ready({ sellerRules: steps });
    const { developerId } = t.developer;
    const limit = async () => (await t.core.viewSeller(developerId)).monthlySalesLimit;
    await sell(t, t.game.id, 10_000, jst('2026-02-10'));
    const [second] = await t.settle(developerId, jst('2026-03-31'));
    if (!second) throw new Error('second payout was not created');
    const send = async (id: string) => {
      await t.approve(id, by('確認した'));
      await t.finish(id);
    };
    for (const { id } of [t.payout, second]) await send(id);
    expect(await limit()).toBe(900_000);
    await t.finish(t.payout.id, 'payout.failed');
    expect(await limit()).toBe(300_000);
    // 止めたゲームがある間に送り直しても上がらず、戻されても下がらない。
    await t.core.stopSales(t.game.id, by());
    await send(t.payout.id);
    expect(await limit()).toBe(300_000);
    await t.finish(t.payout.id, 'payout.failed');
    expect(await limit()).toBe(300_000);
    await t.finish(second.id, 'payout.failed');
    expect(await limit()).toBe(100_000);
  });

  test('TC-103-04: 運営が上限を決め直している途中に戻されても、運営の決めた額が残る', async () => {
    const t = await ready({
      sellerRules: { monthlySalesSteps: [100_000, 300_000, 900_000], stopSalesAfterReports: 2 },
    });
    const { developerId } = t.developer;
    await t.approve(t.payout.id, by('確認した'));
    await t.finish(t.payout.id);
    // 開発者の行を書いてから記録を書くまでの間を、広げる。
    await t.ownerDb.execute(`create function slow() returns trigger language plpgsql as
      $$ begin perform pg_sleep(0.5); return new; end $$`);
    await t.ownerDb.execute(`create trigger slow before insert on audit_logs
      for each row when (new.actor like 'operator%') execute function slow()`);
    const decided = t.core.setMonthlySalesLimit(developerId, 50_000, by('決め直した'));
    await new Promise((resolve) => setTimeout(resolve, 150));
    await t.finish(t.payout.id, 'payout.failed');
    await decided;
    expect((await t.core.viewSeller(developerId)).monthlySalesLimit).toBe(50_000);
    await t.ownerDb.execute('drop function slow cascade');
  });

  test('TC-97-14: 頼み直したあとに、前の依頼の失敗がもう一度届いても、いまの依頼の結果にしない', async () => {
    const t = await ready();
    await t.approve(t.payout.id, by('確認した'));
    const first = `payout-${t.payout.id}-1`;
    const failed = { id: randomUUID(), type: 'payout.failed', payoutId: t.payout.id } as const;
    expect(await t.payoutEvent({ ...failed, key: first })).toBe(true);
    await t.approve(t.payout.id, by('口座を直してもらった'));
    expect(await t.payoutEvent({ ...failed, key: first })).toBe(false);
    expect(await t.status()).toBe('approved');
    expect(await t.finish(t.payout.id)).toBe(true);
    expect(await t.status()).toBe('paid');
  });

  test('TC-OUT-08: 振込先が止まっている間は送らず、署名の違う知らせも受けない', async () => {
    const t = await ready();
    const reference = `acct_${t.developer.developerId}`;
    // 知らせが届いていなくても、送る前にいまの状態を聞く。
    t.payoutProvider.status = 'restricted';
    await expect(t.approve(t.payout.id, by('確認した'))).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(t.payoutSender.sent.size).toBe(0);
    const { headers, body } = new FakePayoutProvider({ secret: 'wrong' }).signedEvent({
      ...{ id: randomUUID(), type: 'account.updated', reference },
    });
    await expect(
      notifyPayout(t.core, 'fake', { headers: new Headers(headers), rawBody: body }),
    ).rejects.toMatchObject({ code: 'invalid_signature' });
  });

  test('TC-261-01: 問題のない振込が終わるたびに1段ずつ上がり、最後の段からは上がらない', async () => {
    const t = await ready({ sellerRules: steps });
    const { developerId } = t.developer;
    const seen = async () => {
      const { monthlySalesLimit, limitRises } = await t.core.viewSeller(developerId);
      return [monthlySalesLimit, limitRises];
    };
    expect(await seen()).toEqual([100_000, true]);
    await t.approve(t.payout.id, by('確認した'));
    await t.finish(t.payout.id);
    const shown = [await seen()];
    for (const [sold, now] of [
      ['2026-02-10', '2026-03-31'],
      ['2026-03-10', '2026-04-30'],
    ] as const) {
      await sell(t, t.game.id, 10_000, jst(sold));
      const [payout] = await t.settle(developerId, jst(now));
      await t.approve(payout?.id ?? '', by('確認した'));
      await t.finish(payout?.id ?? '');
      shown.push(await seen());
    }
    expect(shown).toEqual([
      [300_000, true],
      [900_000, false],
      [900_000, false],
    ]);
  });

  /** 知らせが届いた時刻を、その日にする。 */
  const reportOn = async (
    t: Harness,
    [type, orderId]: [Parameters<Harness['risk']>[0], string],
    receivedAt: Date,
  ) => {
    await t.risk(type, orderId, type.startsWith('payment.dispute') ? { disputeId: 'dp_1' } : {});
    const mine = eq(schema.providerEvents.paymentId, `pay_${orderId}`);
    await t.db.update(schema.providerEvents).set({ receivedAt }).where(mine);
  };
  async function climbing() {
    const sellerRules = { ...steps, stopSalesAfterReports: 9 };
    const t = await payouts({ sellerRules, autoRefundMax: 0 });
    const { developer, game } = await t.newGame(priced(10_000, 300));
    const { developerId } = developer;
    return {
      ...{ ...t, game },
      limit: async () => (await t.core.viewSeller(developerId)).monthlySalesLimit,
      send: async (now: string) => {
        const [payout] = await t.settle(developerId, jst(now));
        await t.approve(payout?.id ?? '', by('確認した'));
        await t.finish(payout?.id ?? '');
      },
    };
  }

  test('TC-261-02: 売れた月から振込までに申し立てか警告が届いていれば、勝っても上がらない。次の月に何もなければ上がる', async () => {
    const kinds = [
      ['payment.disputed', 'payment.dispute_won'],
      ['payment.fraud_warning'],
      ['payment.dispute_lost'],
    ] as const;
    for (const types of kinds) {
      const t = await climbing();
      const reported = await sell(t, t.game.id, 300, jst('2026-01-02'));
      for (const type of types) await reportOn(t, [type, reported.id], jst('2026-01-03'));
      await sell(t, t.game.id, 10_000, jst('2026-01-10'));
      await t.send('2026-02-28');
      expect(await t.limit()).toBe(100_000);
      await sell(t, t.game.id, 10_000, jst('2026-02-10'));
      await t.send('2026-03-31');
      expect(await t.limit()).toBe(300_000);
    }
  });

  test('TC-261-05: 2か月分をまとめた振込では、古いほうの月の初めから見る。前の売上に遅れて届いた申し立ても数える', async () => {
    // 1月の売上は最低入金額に届かず、2月の分と一緒に振り込む。
    const t = await climbing();
    const first = await sell(t, t.game.id, 300, jst('2026-01-20'));
    await reportOn(t, ['payment.fraud_warning', first.id], jst('2026-01-01', '00:00'));
    await sell(t, t.game.id, 10_000, jst('2026-02-10'));
    await t.send('2026-03-31');
    expect(await t.limit()).toBe(100_000);

    const late = await climbing();
    const old = await sell(late, late.game.id, 10_000, jst('2026-01-20'));
    await late.send('2026-02-28');
    expect(await late.limit()).toBe(300_000);
    await reportOn(late, ['payment.fraud_warning', old.id], jst('2026-03-05'));
    await sell(late, late.game.id, 10_000, jst('2026-02-10'));
    await late.send('2026-03-31');
    expect(await late.limit()).toBe(300_000);
  });

  test('TC-261-06: 段の設定を変えて下の段がなくなっていても、戻された振込の分は、上げる前の額に戻る', async () => {
    const t = await ready({ sellerRules: steps });
    const { developerId } = t.developer;
    await t.approve(t.payout.id, by('確認した'));
    await t.finish(t.payout.id);
    const changed = await temporaryHarness({
      sellerRules: { ...steps, monthlySalesSteps: [400_000, 900_000] },
    });
    await changed.payoutEvent({ id: randomUUID(), type: 'payout.failed', payoutId: t.payout.id });
    expect((await changed.core.viewSeller(developerId)).monthlySalesLimit).toBe(100_000);
  });

  test('TC-261-03: 運営が手で決めた額は、振込が終わっても上がらず、戻されても下がらない', async () => {
    const t = await ready({ sellerRules: steps });
    const { developerId } = t.developer;
    await t.core.setMonthlySalesLimit(developerId, 100_000, by('しばらく様子を見る'));
    const seen = async () => {
      const { monthlySalesLimit, limitRises } = await t.core.viewSeller(developerId);
      return [monthlySalesLimit, limitRises];
    };
    await t.approve(t.payout.id, by('確認した'));
    await t.finish(t.payout.id);
    expect(await seen()).toEqual([100_000, false]);
    await t.finish(t.payout.id, 'payout.failed');
    expect(await seen()).toEqual([100_000, false]);
  });

  test('TC-OUT-09: 振込まで問題がなければ上限が1段上がり、申し立てが残っていれば上がらない', async () => {
    const sellerRules = steps;
    const limit = async (t: Awaited<ReturnType<typeof ready>>) =>
      (await t.core.viewSeller(t.developer.developerId)).monthlySalesLimit;
    const clean = await ready({ sellerRules });
    await clean.approve(clean.payout.id, by('確認した'));
    expect(await limit(clean)).toBe(100_000);
    await clean.finish(clean.payout.id);
    expect(await limit(clean)).toBe(300_000);

    const risky = await ready({ sellerRules });
    const next = await risky.buy(await risky.newPlayer(risky.game.id), 'p10000');
    await risky.risk('payment.disputed', next.id);
    await risky.approve(risky.payout.id, by('確認した'));
    await risky.finish(risky.payout.id);
    expect(await limit(risky)).toBe(100_000);
  });

  test('TC-OUT-18: わずかに売ってやめ、振込のあとに再開しても、上限は上がらない', async () => {
    const t = await payouts({
      sellerRules: { monthlySalesSteps: [30_000, 60_000], stopSalesAfterReports: 2 },
    });
    const { developer, game } = await t.newGame(priced(565, 6_250));
    const { developerId } = developer;
    const limit = async () => (await t.core.viewSeller(developerId)).monthlySalesLimit;
    const payAll = async (now: Date) => {
      const [payout] = await t.settle(developerId, now);
      await t.approve(payout?.id ?? '', by('確認した'));
      return payout;
    };
    await sell(t, game.id, 565, jst('2026-01-10'));
    await t.core.setClosed(developer, true);
    const small = await payAll(jst('2026-02-28'));
    expect(small).toMatchObject({ amount: 1, fee: 451 });
    // 知らせが届く前に再開しても、同じ。
    await t.core.setClosed(developer, false);
    await t.finish(small?.id ?? '');
    expect(await limit()).toBe(30_000);

    // 届いた額でも、やめている間の振込では上げない。
    await sell(t, game.id, 6_250, jst('2026-03-10'));
    await t.core.setClosed(developer, true);
    await t.finish((await payAll(jst('2026-04-30')))?.id ?? '');
    expect(await limit()).toBe(30_000);

    // 続けて売り、最低入金額ちょうどの振込が終われば上がる。
    await t.core.setClosed(developer, false);
    await sell(t, game.id, 6_250, jst('2026-05-10'));
    await t.finish((await payAll(jst('2026-06-30')))?.id ?? '');
    expect(await limit()).toBe(60_000);
  });

  test.each([
    // 今月か先月に売れていれば、売れた月の翌月末。
    ['2026-12-10', '2026-12-28', '2027-01-31'],
    ['2026-11-30', '2026-12-28', '2026-12-31'],
    // もっと前なら、過ぎた日ではなく、次の月末。
    ['2026-10-05', '2026-12-28', '2026-12-31'],
    ['2026-10-05', '2026-12-31', '2027-01-31'],
    ['2026-01-31', '2026-02-01', '2026-02-28'],
  ])('TC-OUT-19: %sに最後に売れ、%sにやめると、%sに振り込む', (sold, now, date) => {
    expect(closingDate(jst(sold, '23:59'), jst(now))).toBe(date);
  });

  test('TC-OUT-10: 送る途中で通信が切れても、取り消されず、次の日に同じ依頼として続ける', async () => {
    const t = await ready();
    await t.approve(t.payout.id, by('確認した'));
    vi.spyOn(t.payoutSender, 'send').mockRejectedValueOnce(new Error('timeout'));
    await expect(t.payOutTwice()).rejects.toThrow('timeout');
    expect(await t.status()).toBe('approved');
    expect(t.payoutLetters.at(-1)?.subject).toContain('終えられませんでした');
    await t.payOutTwice();
    expect([...t.payoutSender.sent.keys()]).toEqual([`payout-${t.payout.id}-1`]);
  });
});

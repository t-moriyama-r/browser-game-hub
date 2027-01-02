/** カード会社への申し立てで失うおそれのある額の上限。 */
import { randomUUID } from 'node:crypto';
import { eq, isNotNull, like } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { CoreOptions, LossRule, OperatorAlert } from '@game-api/core';
import { PracticeSiteList } from '@game-api/checks';
import { schema, type Transaction } from '@game-api/db';
import { FakePaymentProvider } from '@game-api/payments';
import { takeRoom } from '../packages/core/src/loss-limit.ts';
import { by, GAME_ORIGIN, payoutRules, temporaryHarness } from './support/harness.ts';
import { forgetSales } from './support/old-sales.ts';

const { orders, providerEvents, rateLimits } = schema;
const LONG_AGO = new Date('2020-01-01T00:00:00Z');
const paused = {
  code: 'not_for_sale',
  message: expect.stringContaining('いまは新しい購入を受け付けていません') as string,
};
/** 回復薬は100円。1,500円と、100円の83.6%を切り上げた84円。 */
const POTIONS = 1_584;
/** ステージ2は300円。 */
const STAGE = 1_751;
const NO_LIMIT = 1_000_000;
const roomy: LossRule = {
  ...{ total: NO_LIMIT, newcomers: NO_LIMIT, newcomersPerDay: NO_LIMIT, knownAfterDays: 14 },
  ...{ days: 120, disputeFee: 1_500, feeAfterRefund: false },
  ...{ stopNewcomersAfter: 99, stopAllAfter: 99 },
};

afterEach(() => vi.useRealTimers());

async function shop(rule: Partial<LossRule> | null, options: Partial<CoreOptions> = {}) {
  const alerts: OperatorAlert[] = [];
  const t = await temporaryHarness({
    onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
    lossRule: rule && {
      ...roomy,
      ...rule,
    },
    ...options,
  });
  await forgetSales(t.db);
  await t.db.delete(rateLimits).where(like(rateLimits.key, 'loss:%'));
  const { game } = await t.newGame();
  type Player = Awaited<ReturnType<typeof t.newPlayer>>;
  const person = () => t.newPlayer(game.id);
  const start = async (player: Player, product: string) => {
    const order = await t.order(player, product);
    await t.core.startCheckout(player.userId, order.id);
    return { ...order, player };
  };
  type Started = Awaited<ReturnType<typeof start>>;
  /** カードの枠を押さえる。引き落とすかどうかが、ここで決まる。 */
  const enter = async ({ id, amount }: Started) => {
    const result = await t.authorize(id, amount, 'JP', `card-${randomUUID()}`);
    return 'reason' in result ? result.reason : result.status;
  };
  const buy = async (player: Player, product: string) => {
    const order = await start(player, product);
    const result = await enter(order);
    if (result === 'applied') await t.pay(order.id, order.amount);
    return { ...order, result };
  };
  /** この日数だけ前に払ったことにする。 */
  const age = (id: string, days: number) =>
    t.db
      .update(orders)
      .set({ paidAt: new Date(Date.now() - days * 24 * 60 * 60_000) })
      .where(eq(orders.id, id));
  /** 前に問題なく買った人。買った分は、もう上限には数えない。 */
  const regular = async (player?: Player) => {
    const one = player ?? (await person());
    await age((await buy(one, 'potions')).id, 200);
    return one;
  };
  return { ...t, alerts, game, person, start, enter, buy, age, regular };
}

describe('全体の上限', () => {
  test('TC-259-01: 超える購入は、注文も支払いも始められず、買った品はそのまま使える', async () => {
    const s = await shop({ total: POTIONS * 2 });
    const [first, second, third] = [await s.person(), await s.person(), await s.person()];
    const waiting = await s.order(third, 'potions');
    expect((await s.buy(first, 'potions')).result).toBe('applied');
    // ちょうど上限までは買える。
    expect((await s.buy(second, 'potions')).result).toBe('applied');
    await expect(s.order(third, 'potions')).rejects.toMatchObject(paused);
    await expect(s.core.startCheckout(third.userId, waiting.id)).rejects.toMatchObject(paused);
    expect(await s.quantities(first.id)).toEqual({ potion: 5 });
    const used = await s.core.consumeItem(first.id, 'potion', { count: 1 }, randomUUID());
    expect(used.count).toBe(4);
    // 何人断っても、知らせは1日に1回。
    await expect(s.order(await s.person(), 'potions')).rejects.toMatchObject(paused);
    expect(s.alerts.filter(({ kind }) => kind === 'sales_full')).toEqual([
      { kind: 'sales_full', limit: 'total' },
    ]);
  });

  test('TC-259-02: 支払いの画面を先に開いた人が同時に払っても、上限を超える分は引き落とさない', async () => {
    const s = await shop({ total: POTIONS * 2 });
    const open = [];
    // 会員も開発者も別なので、ほかの上限の順番待ちには頼れない。
    for (let i = 0; i < 6; i += 1) {
      const { game } = await s.newGame();
      open.push(await s.start(await s.newPlayer(game.id), 'potions'));
    }
    const results = await Promise.all(open.map(s.enter));
    expect(results.filter((result) => result === 'applied')).toHaveLength(2);
    expect(results.filter((result) => result === 'sales_full')).toHaveLength(4);
    const full = open.filter((_, i) => results[i] === 'sales_full');
    expect(s.provider.released.toSorted()).toEqual(full.map(({ id }) => `pay_${id}`).toSorted());
    for (const { id, player } of full) {
      const { refused, status } = await s.core.getOrder(id, { userId: player.userId });
      expect([refused, status]).toEqual(['sales_full', 'canceled']);
    }
  });

  test('TC-259-16: 会員も開発者もカードも違う支払いでも、上限は1つずつ見る', async () => {
    const s = await shop(null);
    const rules = { lossRule: { ...roomy, total: POTIONS }, payoutRules };
    const look = async (tx: Transaction, order: Parameters<typeof takeRoom>[2]) => {
      await tx.update(orders).set({ cardMark: order.id }).where(eq(orders.id, order.id));
      return (await takeRoom(tx, rules, order)).refused;
    };
    const waiting = async () => {
      const { id, amount, player } = await s.start(await s.person(), 'potions');
      return { id, amount, userId: player.userId };
    };
    const [first, second] = [await waiting(), await waiting()];
    let isSeen = false;
    let later: Promise<string | null> = Promise.resolve(null);
    await s.db.transaction(async (tx) => {
      expect(await look(tx, first)).toBeNull();
      later = s.db.transaction((other) => look(other, second)).finally(() => (isSeen = true));
      // 前の支払いが決まるまで、答えを出さずに待つ。
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(isSeen).toBe(false);
    });
    expect(await later).toBe('sales_full');
  });

  test('TC-259-03: 引き落としから決めた日数を過ぎた分は数えず、また買える', async () => {
    const s = await shop({ total: POTIONS });
    const { id } = await s.buy(await s.person(), 'potions');
    await s.age(id, 119);
    await expect(s.order(await s.person(), 'potions')).rejects.toMatchObject(paused);
    await s.age(id, 121);
    expect((await s.buy(await s.person(), 'potions')).result).toBe('applied');
  });

  test('TC-259-04: 返金した分は、戻らない手数料だけを数える', async () => {
    // 100円の3.6%は、切り上げて4円。
    const room = { total: POTIONS + 4 };
    const s = await shop(room);
    const { id, amount } = await s.buy(await s.person(), 'potions');
    await expect(s.order(await s.person(), 'potions')).rejects.toMatchObject(paused);
    await s.refund(id, amount);
    expect((await s.buy(await s.person(), 'potions')).result).toBe('applied');

    const tight = await shop({ total: POTIONS + 3 });
    const again = await tight.buy(await tight.person(), 'potions');
    await tight.refund(again.id, again.amount);
    await expect(tight.order(await tight.person(), 'potions')).rejects.toMatchObject(paused);
  });

  test('TC-259-05: 返金したあとの申し立てにも手数料がかかる設定なら、その分も数える', async () => {
    const s = await shop({ total: POTIONS + 1_503, feeAfterRefund: true });
    const { id, amount } = await s.buy(await s.person(), 'potions');
    await s.refund(id, amount);
    await expect(s.order(await s.person(), 'potions')).rejects.toMatchObject(paused);
    const wide = await shop({ total: POTIONS + 1_504, feeAfterRefund: true });
    const other = await wide.buy(await wide.person(), 'potions');
    await wide.refund(other.id, other.amount);
    expect((await wide.buy(await wide.person(), 'potions')).result).toBe('applied');
  });

  test('TC-259-06: 申し立てが届いた支払いは、届いた日から数え直し、負けても数え続ける', async () => {
    const s = await shop({ total: POTIONS });
    const { id } = await s.buy(await s.person(), 'potions');
    await s.age(id, 121);
    await s.risk('payment.disputed', id, { disputeId: `dp_${id}` });
    await expect(s.order(await s.person(), 'potions')).rejects.toMatchObject(paused);
    await s.risk('payment.dispute_lost', id, { disputeId: `dp_${id}` });
    await expect(s.order(await s.person(), 'potions')).rejects.toMatchObject(paused);
    const before = new Date(Date.now() - 121 * 24 * 60 * 60_000);
    await s.db
      .update(providerEvents)
      .set({ receivedAt: before })
      .where(eq(providerEvents.paymentId, `pay_${id}`));
    expect((await s.buy(await s.person(), 'potions')).result).toBe('applied');
  });

  test('TC-259-21: 負けた知らせだけが先に届いても全額で数え、負けた日からは数え直さない', async () => {
    const s = await shop({ total: POTIONS });
    const { id } = await s.buy(await s.person(), 'potions');
    await s.risk('payment.dispute_lost', id, { disputeId: `dp_${id}` });
    await expect(s.order(await s.person(), 'potions')).rejects.toMatchObject(paused);
    await s.risk('payment.disputed', id, { disputeId: `dp_${id}` });
    const before = new Date(Date.now() - 121 * 24 * 60 * 60_000);
    await s.db
      .update(providerEvents)
      .set({ receivedAt: before })
      .where(eq(providerEvents.type, 'payment.disputed'));
    await s.age(id, 130);
    expect((await s.buy(await s.person(), 'potions')).result).toBe('applied');
  });

  test('TC-259-07: 同じ支払いへの別の申し立ては、手数料を件数の分だけ数える', async () => {
    const s = await shop({ total: POTIONS * 2 + 1_499 });
    const { id } = await s.buy(await s.person(), 'potions');
    for (const disputeId of ['a', 'a', 'b']) {
      await s.risk('payment.disputed', id, { disputeId: `dp_${disputeId}_${id}` });
    }
    await expect(s.order(await s.person(), 'potions')).rejects.toMatchObject(paused);
    const wide = await shop({ total: POTIONS * 2 + 1_500 });
    const other = await wide.buy(await wide.person(), 'potions');
    for (const disputeId of ['a', 'a', 'b']) {
      await wide.risk('payment.disputed', other.id, { disputeId: `dp_${disputeId}_${other.id}` });
    }
    expect((await wide.buy(await wide.person(), 'potions')).result).toBe('applied');
  });

  test('TC-259-08: 合計が上限の半分と8割を超えるたびに、1回ずつ運営に知らせる', async () => {
    const s = await shop({ total: POTIONS * 5 });
    const near = () => s.alerts.filter(({ kind }) => kind === 'loss_near_limit');
    const told = (count: number) => ({
      ...{ kind: 'loss_near_limit', limit: 'total', sum: POTIONS * count, max: POTIONS * 5 },
    });
    for (let i = 0; i < 2; i += 1) await s.buy(await s.person(), 'potions');
    expect(near()).toEqual([]);
    await s.buy(await s.person(), 'potions');
    expect(near()).toEqual([told(3)]);
    await s.buy(await s.person(), 'potions');
    expect(near()).toEqual([told(3), told(4)]);
    await s.buy(await s.person(), 'potions');
    expect(near()).toHaveLength(2);
  });

  test('TC-259-17: 申し立てで合計が増えたときも、次の購入で知らせる。下がってまた届いたら、もう一度知らせる', async () => {
    const s = await shop({ total: POTIONS * 5 });
    const near = () => s.alerts.filter(({ kind }) => kind === 'loss_near_limit');
    const old = await s.buy(await s.person(), 'potions');
    await s.age(old.id, 121);
    const first = await s.buy(await s.person(), 'potions');
    const second = await s.buy(await s.person(), 'potions');
    expect(near()).toEqual([]);
    await s.risk('payment.disputed', old.id, { disputeId: `dp_${old.id}` });
    // 前の3件で、もう半分を超えている。この購入で8割にも届くが、知らせは1件にまとめる。
    const third = await s.buy(await s.person(), 'potions');
    expect(near()).toEqual([
      { kind: 'loss_near_limit', limit: 'total', sum: POTIONS * 4, max: POTIONS * 5 },
    ]);
    for (const { id } of [first, second, third]) await s.age(id, 121);
    await s.db.update(providerEvents).set({ receivedAt: LONG_AGO });
    for (let i = 0; i < 2; i += 1) await s.buy(await s.person(), 'potions');
    expect(near()).toHaveLength(1);
    await s.buy(await s.person(), 'potions');
    expect(near()).toHaveLength(2);
  });

  test('TC-259-22: 割合の境目を少し下回っただけなら、また届いても知らせない', async () => {
    const s = await shop({ total: POTIONS * 6 });
    const near = () => s.alerts.filter(({ kind }) => kind === 'loss_near_limit');
    const { id } = await s.buy(await s.person(), 'potions');
    for (let i = 0; i < 2; i += 1) await s.buy(await s.person(), 'potions');
    expect(near()).toHaveLength(1);
    await s.age(id, 121);
    // 10円のガチャでは、半分のすぐ下になる。
    await s.buy(await s.person(), 'gacha');
    await s.buy(await s.person(), 'potions');
    expect(near()).toHaveLength(1);
  });

  test('TC-259-18: 引き落とした知らせを待っている分は数え、断った分は数えない', async () => {
    const s = await shop({ total: POTIONS * 2 });
    const [going, large] = [
      await s.start(await s.person(), 'potions'),
      await s.start(await s.person(), 'stage2'),
    ];
    expect(await s.enter(going)).toBe('applied');
    // もう品を渡してあるので、買う人の画面からは取り消せない。
    await expect(s.core.cancelOrder(going.player.userId, going.id)).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(await s.enter(large)).toBe('sales_full');
    expect((await s.buy(await s.person(), 'potions')).result).toBe('applied');
    await expect(s.order(await s.person(), 'potions')).rejects.toMatchObject(paused);
  });

  test('TC-259-19: 払っている途中の自分の注文は、画面を開き直しても二重に数えない', async () => {
    const s = await shop({ total: POTIONS });
    const going = await s.start(await s.person(), 'potions');
    // 断ったのに枠を放せたか分からない間は、払われるかもしれない分として数える。
    s.provider.cancelAuthorization = () => Promise.reject(new Error('offline'));
    await expect(s.authorize(going.id, going.amount, 'US')).rejects.toThrow('offline');
    await expect(s.order(await s.person(), 'potions')).rejects.toMatchObject(paused);
    s.alerts.length = 0;
    await s.core.startCheckout(going.player.userId, going.id);
    expect(s.alerts).not.toContainEqual(expect.objectContaining({ kind: 'sales_full' }));
  });

  test('TC-264-28: 断った枠を放せたか分からない間は、注文を取り消しても数える', async () => {
    const s = await shop({ total: POTIONS });
    const going = await s.start(await s.person(), 'potions');
    s.provider.cancelAuthorization = () => Promise.reject(new Error('offline'));
    await expect(s.authorize(going.id, going.amount, 'US')).rejects.toThrow('offline');
    await s.core.cancelOrder(going.player.userId, going.id);
    await expect(s.order(await s.person(), 'potions')).rejects.toMatchObject(paused);
  });

  test('TC-264-26: 品を渡して引き落としを待つ分は、いつのものでも数え、引き落とす前に取り消すと数えない', async () => {
    const s = await shop({ total: POTIONS });
    const going = await s.start(await s.person(), 'potions');
    expect(await s.enter(going)).toBe('applied');
    const old = { createdAt: LONG_AGO, heldAt: LONG_AGO };
    await s.db.update(orders).set(old).where(eq(orders.id, going.id));
    await expect(s.order(await s.person(), 'potions')).rejects.toMatchObject(paused);
    // まだ締めていない枠に戻し、運営が取り消す。
    await s.db
      .update(schema.cardHolds)
      .set({ status: 'open', amount: null, currency: null, closedAt: null })
      .where(eq(schema.cardHolds.id, going.id));
    await s.core.requestRefund(going.id, by('間違えて買った'));
    expect((await s.buy(await s.person(), 'potions')).result).toBe('applied');
  });

  test('TC-259-20: 知らせを書けなければ、次に断ったときに、もう一度知らせる', async () => {
    const told: OperatorAlert[] = [];
    let isBroken = true;
    const s = await shop(
      { total: POTIONS - 1 },
      {
        onOperatorAlert: (alert) =>
          isBroken ? Promise.reject(new Error('書けない')) : Promise.resolve(void told.push(alert)),
      },
    );
    const one = await s.person();
    await expect(s.order(one, 'potions')).rejects.toThrow('書けない');
    isBroken = false;
    await expect(s.order(one, 'potions')).rejects.toMatchObject(paused);
    expect(told).toEqual([{ kind: 'sales_full', limit: 'total' }]);
  });

  test('TC-259-09: テスト購入は、数えも断りもしない。上限を置かなければ、いくらでも買える', async () => {
    const s = await shop({ total: POTIONS });
    const tester = await s.newPlayer(s.game.id, undefined, 'http://localhost:3000');
    await s.buy(await s.person(), 'potions');
    const order = await s.order(tester, 'potions');
    await s.core.startCheckout(tester.userId, order.id);
    expect(await s.quantities(tester.id)).toEqual({ potion: 5 });
    await s.db.update(orders).set({ paidAt: LONG_AGO }).where(isNotNull(orders.paidAt));
    expect((await s.buy(await s.person(), 'potions')).result).toBe('applied');
    const free = await shop(null);
    for (let i = 0; i < 3; i += 1)
      expect((await free.buy(await free.person(), 'potions')).result).toBe('applied');
    expect(free.alerts).toEqual([]);
  });

  test('TC-259-10: 購入画面を開くだけで、ログインの前から、受け付けていないと分かる', async () => {
    const s = await shop({ total: POTIONS });
    const look = (userId: string | null) =>
      s.core.requireSite(s.game.id, GAME_ORIGIN, userId, { product: 'potions', country: 'JP' });
    expect((await look(null)).notForSale).toBeNull();
    await s.buy(await s.person(), 'potions');
    for (const userId of [null, (await s.person()).userId]) {
      const { notForSale } = await look(userId);
      expect(notForSale?.reason.ja).toContain('いまは新しい購入を受け付けていません');
      expect(notForSale?.reason.en).toContain('New purchases are paused');
    }
    expect(s.alerts).toEqual([
      expect.objectContaining({ kind: 'loss_near_limit' }),
      { kind: 'sales_full', limit: 'total' },
    ]);
  });
});

test('TC-259-15: 本物のお金を動かすときは、上限がなければ始まらない', async () => {
  const real = Object.assign(new FakePaymentProvider({ secret: 'test-secret' }), { isTest: false });
  const siteList = new PracticeSiteList();
  await expect(
    temporaryHarness({ providers: [real], operatorEmail: 'ops@pay.test', siteList }),
  ).rejects.toThrow('失うおそれのある額の上限');
});

describe('初めての人の上限', () => {
  test('TC-259-11: 合計に届くと初めての人だけを断り、前に問題なく買った人は買える', async () => {
    const s = await shop({ newcomers: POTIONS });
    const known = await s.regular();
    expect((await s.buy(await s.person(), 'potions')).result).toBe('applied');
    await expect(s.order(await s.person(), 'potions')).rejects.toMatchObject(paused);
    expect((await s.buy(known, 'potions')).result).toBe('applied');
    expect(s.alerts).toContainEqual({ kind: 'sales_full', limit: 'newcomers' });
    // ログインの前は、初めての人かどうかが分からない。
    const look = await s.core.requireSite(s.game.id, GAME_ORIGIN, null, { product: 'potions' });
    expect(JSON.stringify(look)).not.toContain('受け付けていません');
  });

  test('TC-259-12: 決めた日数がたつまでと、申し立て、警告、返金のあった支払いでは、初めての人のまま', async () => {
    const s = await shop(
      { newcomers: POTIONS * 3 },
      { sellerRules: { monthlySalesSteps: [], stopSalesAfterReports: 99 } },
    );
    const [known, early] = [await s.regular(), await s.person()];
    await s.age((await s.buy(early, 'potions')).id, 13);
    const trouble = await Promise.all([s.person(), s.person(), s.person()]);
    const bought = [];
    for (const one of trouble) {
      const { id, amount } = await s.start(one, 'potions');
      await s.pay(id, amount);
      await s.age(id, 200);
      bought.push({ id, amount });
    }
    const [warned, won, returned] = bought as [(typeof bought)[0], ...typeof bought];
    await s.risk('payment.fraud_warning', warned.id);
    await s.risk('payment.disputed', won!.id, { disputeId: `dp_${won!.id}` });
    await s.risk('payment.dispute_won', won!.id, { disputeId: `dp_${won!.id}` });
    await s.refund(returned!.id, returned!.amount);
    await s.db.update(providerEvents).set({ receivedAt: LONG_AGO });
    // 早い人の1件が残っているので、あと2件で埋まる。
    expect((await s.buy(await s.person(), 'potions')).result).toBe('applied');
    expect((await s.buy(await s.person(), 'potions')).result).toBe('applied');
    for (const one of [early, ...trouble])
      await expect(s.order(one, 'potions')).rejects.toMatchObject(paused);
    expect((await s.buy(known, 'potions')).result).toBe('applied');
  });

  test('TC-259-13: 1日の分に届くと次の日まで断り、日付が替わると買える', async () => {
    const s = await shop({ newcomersPerDay: STAGE });
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-31T10:00:00+09:00') });
    const known = await s.regular();
    expect((await s.buy(await s.person(), 'stage2')).result).toBe('applied');
    const late = await s.person();
    await expect(s.order(late, 'stage2')).rejects.toMatchObject(paused);
    expect((await s.buy(known, 'stage2')).result).toBe('applied');
    expect(s.alerts).toContainEqual({ kind: 'sales_full', limit: 'today' });
    vi.setSystemTime(new Date('2027-01-31T23:59:59+09:00'));
    await expect(s.order(late, 'stage2')).rejects.toMatchObject(paused);
    vi.setSystemTime(new Date('2027-02-01T00:00:01+09:00'));
    expect((await s.buy(late, 'stage2')).result).toBe('applied');
    // 2日続けて届いたら、それぞれの日に知らせる。
    await expect(s.order(await s.person(), 'stage2')).rejects.toMatchObject(paused);
    expect(s.alerts.filter(({ kind }) => kind === 'sales_full')).toHaveLength(2);
  });

  test('TC-259-14: 初めての人の合計も、半分と8割で知らせ、前からの人の分は入れない', async () => {
    const s = await shop({ newcomers: POTIONS * 2 });
    const known = await s.regular();
    // 初めに買ったときは、初めての人だった。
    await s.db.delete(rateLimits).where(like(rateLimits.key, 'loss:%'));
    s.alerts.length = 0;
    await s.buy(known, 'potions');
    expect(s.alerts).toEqual([]);
    await s.buy(await s.person(), 'potions');
    expect(s.alerts).toEqual([
      { kind: 'loss_near_limit', limit: 'newcomers', sum: POTIONS, max: POTIONS * 2 },
    ]);
  });
});

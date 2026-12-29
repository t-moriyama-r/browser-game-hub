/** 支払いの画面の期限と、止めた注文の画面を閉じること。 */
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { OperatorAlert } from '@game-api/core';
import { schema } from '@game-api/db';
import { FakePaymentProvider, type CheckoutInput } from '@game-api/payments';
import { checkedGame } from './support/checked-game.ts';
import { by, catalog, GAME_ORIGIN, temporaryHarness } from './support/harness.ts';
import { memoryQueue } from './support/memory-queue.ts';
import { notify } from './support/notify.ts';

const MINUTE = 60_000;
afterEach(() => void vi.useRealTimers());
const travel = (ms: number) => vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });

/** 閉じる頼みに、決めたとおりに答える決済会社。createCheckout で渡されたものも控える。 */
class Closing extends FakePaymentProvider {
  readonly inputs: CheckoutInput[] = [];
  answer: (reference: string) => Promise<boolean> = () => Promise.resolve(true);
  /** true の間は、画面を作る返事が届かない。 */
  lost = false;
  override async createCheckout(input: CheckoutInput) {
    this.inputs.push(input);
    if (this.lost) throw new Error('通信が切れた');
    return super.createCheckout(input);
  }
  override async expireCheckout(reference: string) {
    await super.expireCheckout(reference);
    return this.answer(reference);
  }
}

async function shop(options: Parameters<typeof temporaryHarness>[0] = {}) {
  const provider = new Closing({ secret: 'test-secret' });
  const alerts: OperatorAlert[] = [];
  const t = await temporaryHarness({
    ...{ providers: [provider], ...options },
    onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
  });
  const { developer, game } = await t.newGame();
  const player = await t.newPlayer(game.id);
  /** 支払いの画面を開いたところまで。 */
  const open = async (product: string, draws?: number, who = player) => {
    const order = await t.order(who, product, { draws });
    await t.core.startCheckout(who.userId, order.id);
    return order;
  };
  const pay = (order: { id: string; amount: number }) => {
    const { headers, body } = provider.signedEvent({
      ...{ type: 'payment.succeeded', orderId: order.id, amount: order.amount },
    });
    return notify(t.core, 'fake', { headers: new Headers(headers), rawBody: body });
  };
  const rowOf = async (id: string) => {
    const row = await t.db.query.orders.findFirst({ where: eq(schema.orders.id, id) });
    if (!row) throw new Error(`no order ${id}`);
    return row;
  };
  const todoOf = async (id: string) =>
    (await t.core.listTodos()).filter((todo) => todo.kind === 'order' && todo.id === id);
  const closed = (...orders: { id: string }[]) =>
    expect(provider.expired).toEqual(orders.map(({ id }) => `fake_${id}`));
  return { ...t, provider, alerts, developer, game, player, open, pay, rowOf, todoOf, closed };
}

/** 購入か販売を止める操作のすべて。 */
const stops: [string, (s: Awaited<ReturnType<typeof shop>>) => Promise<unknown>][] = [
  ['会員の購入', (s) => s.core.setPurchasesBlocked(s.player.userId, true, by())],
  ['会員', (s) => s.core.setMemberStatus(s.player.userId, 'suspended', by())],
  ['退会した会員', (s) => s.core.deleteMe(s.player.userId)],
  ['ゲーム', (s) => s.core.setGameStatus(s.game.id, 'suspended', by())],
  ['ゲームの販売', (s) => s.core.stopSales(s.game.id, by())],
  [
    '品',
    async (s) => {
      const { potions, gacha } = catalog.products;
      await s.core.putCatalog(s.developer, s.game.id, {
        ...{ items: catalog.items, products: { potions, gacha } },
      });
    },
  ],
];

describe('支払いの画面の期限', () => {
  test('TC-46-01: 45分で切れる期限を渡し、頼み直しても同じ時刻のままにする', async () => {
    const s = await shop();
    const order = await s.order(s.player, 'stage2');
    const start = Date.now();
    s.provider.lost = true;
    await expect(s.core.startCheckout(s.player.userId, order.id)).rejects.toThrow('通信が切れた');
    travel(10 * MINUTE);
    s.provider.lost = false;
    await s.core.startCheckout(s.player.userId, order.id);
    const [first, second] = s.provider.inputs.map(({ expiresAt }) => expiresAt.getTime());
    expect(second).toBe(first);
    expect(Math.abs((first ?? 0) - start - 45 * MINUTE)).toBeLessThan(MINUTE);
    expect((await s.rowOf(order.id)).checkoutExpiresAt?.getTime()).toBe(first);
  });

  test('TC-46-02: 画面を作れないまま残り31分を切ったら、続けずに新しい注文で買い直せる', async () => {
    const s = await shop();
    const order = await s.order(s.player, 'stage2');
    s.provider.lost = true;
    await expect(s.core.startCheckout(s.player.userId, order.id)).rejects.toThrow('通信が切れた');
    s.provider.lost = false;
    travel(15 * MINUTE);
    await expect(s.core.startCheckout(s.player.userId, order.id)).rejects.toMatchObject({
      code: 'conflict',
      message: expect.stringContaining('もう一度購入') as string,
    });
    const again = await s.open('stage2');
    expect(again.id).not.toBe(order.id);
  });
});

describe('月の上限', () => {
  const refused = { code: 'purchase_not_allowed' };

  test('TC-46-03: 画面が使える間は数え続け、期限が過ぎて10分たつと数えない', async () => {
    const s = await shop({ monthlyLimit: 500 });
    s.provider.answer = () => Promise.resolve(false);
    await s.open('gacha', 30);
    for (const minutes of [0, 31, 23]) {
      travel(minutes * MINUTE);
      await expect(s.order(s.player, 'gacha', { draws: 30 })).rejects.toMatchObject(refused);
    }
    travel(2 * MINUTE);
    await s.open('gacha', 30);
  });

  test('TC-46-04: 取り消しても、決済会社の画面が閉じるまでは数える', async () => {
    const s = await shop({ monthlyLimit: 500 });
    s.provider.answer = () => Promise.reject(new Error('つながらない'));
    const order = await s.open('gacha', 30);
    expect((await s.core.cancelOrder(s.player.userId, order.id)).status).toBe('canceled');
    await expect(s.order(s.player, 'gacha', { draws: 30 })).rejects.toMatchObject(refused);

    s.provider.answer = () => Promise.resolve(false);
    await s.core.closeStoppedCheckouts();
    await expect(s.order(s.player, 'gacha', { draws: 30 })).rejects.toMatchObject(refused);

    s.provider.answer = () => Promise.resolve(true);
    await s.core.closeStoppedCheckouts();
    s.provider.expired.length = 0;
    await s.open('gacha', 30);
    // もう閉じた画面は、頼み直さない。
    await s.core.closeStoppedCheckouts();
    s.closed();
  });

  test('TC-46-16: 小窓を×で閉じて残った画面は、上限に当たったときに閉じて、そのまま買える', async () => {
    const s = await shop({ monthlyLimit: 700 });
    const left = [await s.open('gacha', 30), await s.open('gacha', 30)];
    s.closed();
    const next = await s.open('gacha', 30);
    expect([...s.provider.expired].sort()).toEqual(left.map(({ id }) => `fake_${id}`).sort());
    const rows = await Promise.all([...left, next].map(({ id }) => s.rowOf(id)));
    expect(rows.map(({ status }) => status)).toEqual(['canceled', 'canceled', 'created']);
    // 払い終えた分は数えたままなので、上限は超えられない。
    await s.pay(next);
    await s.pay(await s.open('gacha', 30));
    // どれだけ閉じても買えないときは、払っている途中かもしれない画面を閉じない。
    const paying = await s.open('potions');
    s.provider.expired.length = 0;
    await expect(s.order(s.player, 'gacha', { draws: 30 })).rejects.toMatchObject(refused);
    s.closed();
    expect((await s.rowOf(paying.id)).status).toBe('created');
  });

  test.for([
    ['値段が変わった', 1],
    ['期限が近い', 41],
  ] satisfies [string, number][])(
    'TC-46-17: 上限に近くても、%sときは、前の画面を閉じて買い直せる',
    async ([, minutes]) => {
      const s = await shop({ monthlyLimit: 500 });
      const old = await s.open('stage2');
      travel(minutes * MINUTE);
      if (minutes === 1) {
        const products = { ...catalog.products, stage2: { name: 'ステージ2', price: 310 } };
        await s.core.putCatalog(s.developer, s.game.id, { ...catalog, products });
      }
      const again = await s.open('stage2');
      expect(again.id).not.toBe(old.id);
      s.closed(old);
      expect((await s.rowOf(old.id)).status).toBe('canceled');
    },
  );

  test('TC-46-05: 開発者の上限も、同じように数える', async () => {
    const s = await shop({
      sellerRules: { newDeveloperMonthlySales: 500, stopSalesAfterReports: 2 },
    });
    await s.open('stage2');
    const other = await s.newPlayer(s.game.id);
    const order = await s.order(other, 'stage2');
    const start = () => s.core.startCheckout(other.userId, order.id);
    // 閉じられない画面は、払われるかもしれないので、期限まで数える。
    s.provider.answer = () => Promise.resolve(false);
    travel(40 * MINUTE);
    await expect(start()).rejects.toMatchObject({ code: 'not_for_sale' });
    travel(16 * MINUTE);
    await start();
  });

  test('TC-60-01: 開発者の上限をふさいでいる、払われない画面だけを閉じて、次の人が買える', async () => {
    const s = await shop({
      sellerRules: { newDeveloperMonthlySales: 1_000, stopSalesAfterReports: 2 },
    });
    const { id: gameId } = s.game;
    const [idle, typing] = [await s.newPlayer(gameId), await s.newPlayer(gameId)];
    const [fresh, next] = [await s.newPlayer(gameId), await s.newPlayer(gameId)];
    const left = await s.open('stage2', undefined, idle);
    const paying = await s.open('stage2', undefined, typing);
    const order = await s.order(next, 'stage2');
    const start = () => s.core.startCheckout(next.userId, order.id);
    travel(8 * MINUTE);
    const recent = await s.open('stage2', undefined, fresh);
    // 開いて10分たつまでは、払っている途中とみる。
    await expect(start()).rejects.toMatchObject({ code: 'not_for_sale' });
    s.closed();
    travel(3 * MINUTE);
    // 開き直しても、初めに開いたときから数える。入力が済んだばかりの人は待つ。
    await s.core.startCheckout(idle.userId, left.id);
    await s.core.markSubmitted(typing.userId, paying.id);
    await start();
    s.closed(left);
    expect((await s.rowOf(left.id)).status).toBe('canceled');
    for (const one of [paying, recent]) expect((await s.rowOf(one.id)).status).toBe('created');
    // 閉じても上限は超えない。
    const last = await s.newPlayer(s.game.id);
    await expect(s.open('stage2', undefined, last)).rejects.toMatchObject({
      code: 'not_for_sale',
    });
    // 入力が済んでも払われないままなら、いつまでも待たない。
    travel(11 * MINUTE);
    await s.open('stage2', undefined, last);
    expect((await s.rowOf(paying.id)).status).toBe('canceled');
  });

  test('TC-60-03: 閉じるのは足りる分だけで、古い順。取り消した画面と、ほかのゲームの画面も見る', async () => {
    const s = await shop({
      sellerRules: { newDeveloperMonthlySales: 1_000, stopSalesAfterReports: 2 },
    });
    const second = await s.core.createGame(s.developer, { name: '2本目' });
    await s.core.putSites(s.developer, second.id, { sites: [`${GAME_ORIGIN}/b/`] });
    await s.core.putCatalog(s.developer, second.id, catalog);
    const from = async (gameId = s.game.id) => s.newPlayer(gameId);
    const oldest = await s.open('stage2', undefined, await from(second.id));
    travel(MINUTE);
    const older = await s.open('stage2', undefined, await from());
    travel(MINUTE);
    const old = await s.open('stage2', undefined, await from());
    travel(11 * MINUTE);
    const next = await s.open('stage2', undefined, await from());
    s.closed(oldest);
    for (const one of [older, old, next]) {
      expect((await s.rowOf(one.id)).status).toBe('created');
    }

    // 取り消したときに閉じられなかった画面は、開いて間もなくても閉じる。
    const buyer = await from();
    s.provider.answer = () => Promise.resolve(false);
    await s.pay(older);
    await s.pay(old);
    const { userId } = await s.rowOf(next.id);
    await s.core.cancelOrder(userId, next.id);
    s.provider.answer = () => Promise.resolve(true);
    s.provider.expired.length = 0;
    await s.open('stage2', undefined, buyer);
    s.closed(next);
  });

  test('TC-60-04: 閉じても足りないときは、どの画面にも触らずに断る', async () => {
    const s = await shop({
      sellerRules: { newDeveloperMonthlySales: 1_000, stopSalesAfterReports: 2 },
    });
    const from = () => s.newPlayer(s.game.id);
    const old = await s.open('gacha', 1, await from());
    travel(11 * MINUTE);
    for (let i = 0; i < 3; i += 1) await s.open('stage2', undefined, await from());
    await expect(s.open('stage2', undefined, await from())).rejects.toMatchObject({
      code: 'not_for_sale',
    });
    s.closed();
    expect((await s.rowOf(old.id)).status).toBe('created');
  });

  test('TC-60-05: 1人が開いておける画面は、上限の一部まで。超えると、その人の前の画面を閉じる', async () => {
    const s = await shop({
      sellerRules: { newDeveloperMonthlySales: 2_000, stopSalesAfterReports: 2 },
    });
    // ほかの人の古い画面には、触らない。
    const others = await s.open('potions', undefined, await s.newPlayer(s.game.id));
    travel(11 * MINUTE);
    const first = await s.open('gacha', 30);
    // 300円と50円で、400円に収まる。
    const small = await s.open('gacha', 5);
    s.closed();
    const next = await s.open('stage2');
    s.closed(first);
    for (const one of [others, small, next]) {
      expect((await s.rowOf(one.id)).status).toBe('created');
    }

    // 入力が済んだばかりなら、二重に払わないように待ってもらう。
    await s.core.markSubmitted(s.player.userId, next.id);
    await expect(s.open('gacha', 30)).rejects.toMatchObject({
      message: expect.stringContaining('ほかの支払いの画面が開いたままです') as string,
    });
    // ほかの人は、いつもどおり買える。
    await s.open('stage2', undefined, await s.newPlayer(s.game.id));
  });

  test('TC-35-01: 払われない画面を閉じるまでの長さと、1人が開いておける割合は、設定で変わる', async () => {
    const s = await shop({
      sellerRules: {
        ...{ newDeveloperMonthlySales: 800, stopSalesAfterReports: 2 },
        ...{ idleMinutes: 3, openPercent: 75 },
      },
    });
    const first = await s.open('gacha', 30);
    // 600円までなら、1人が2つ開いておける。
    const second = await s.open('gacha', 30);
    s.closed();
    const next = await s.newPlayer(s.game.id);
    const order = await s.order(next, 'stage2');
    const start = () => s.core.startCheckout(next.userId, order.id);
    travel(2 * MINUTE);
    await expect(start()).rejects.toMatchObject({ code: 'not_for_sale' });
    s.closed();
    travel(2 * MINUTE);
    await start();
    s.closed(first);
    expect((await s.rowOf(second.id)).status).toBe('created');
  });

  test('TC-60-07: 上限の割に高い品でも、開いたままの前の画面を閉じて、買い直せる', async () => {
    const s = await shop({
      sellerRules: { newDeveloperMonthlySales: 1_000, stopSalesAfterReports: 2 },
    });
    const first = await s.open('gacha', 30);
    const again = await s.open('gacha', 30);
    s.closed(first);
    expect((await s.rowOf(again.id)).status).toBe('created');

    // 本人の画面と、ほかの人の古い画面を、足りるまで続けて閉じる。
    const other = await s.open('stage2', undefined, await s.newPlayer(s.game.id));
    travel(11 * MINUTE);
    await s.open('stage2', undefined, await s.newPlayer(s.game.id));
    s.provider.expired.length = 0;
    await s.open('gacha', 30);
    s.closed(again);
    await s.open('stage2', undefined, await s.newPlayer(s.game.id));
    s.closed(again, other);
  });

  test('TC-60-08: 画面を作る返事が届かなかった注文は、本人の次の購入をふさがない', async () => {
    const s = await shop({
      sellerRules: { newDeveloperMonthlySales: 1_000, stopSalesAfterReports: 2 },
    });
    s.provider.lost = true;
    await expect(s.open('gacha', 30)).rejects.toThrow('通信が切れた');
    s.provider.lost = false;
    await s.open('gacha', 30);
    // 払われるかもしれないので、開発者の上限には数えたまま。
    await s.open('stage2', undefined, await s.newPlayer(s.game.id));
    await expect(s.open('stage2', undefined, await s.newPlayer(s.game.id))).rejects.toMatchObject({
      code: 'not_for_sale',
    });
  });

  test('TC-60-09: 本人の画面を閉じても開発者の上限に届かないなら、本人の画面にも触らない', async () => {
    const s = await shop({
      sellerRules: { newDeveloperMonthlySales: 1_000, stopSalesAfterReports: 2 },
    });
    for (let i = 0; i < 3; i += 1) {
      await s.pay(await s.open('stage2', undefined, await s.newPlayer(s.game.id)));
    }
    const own = await s.open('gacha', 5);
    await expect(s.open('gacha', 30)).rejects.toMatchObject({ code: 'not_for_sale' });
    s.closed();
    expect((await s.rowOf(own.id)).status).toBe('created');
  });

  test('TC-60-10: 本人の画面が閉じられず、どのみち買えないなら、ほかの人の画面には触らない', async () => {
    const s = await shop({
      sellerRules: { newDeveloperMonthlySales: 700, stopSalesAfterReports: 2 },
    });
    const other = await s.open('stage2', undefined, await s.newPlayer(s.game.id));
    travel(11 * MINUTE);
    const own = await s.open('gacha', 30);
    s.provider.answer = (reference) => Promise.resolve(reference !== `fake_${own.id}`);
    await expect(s.open('gacha', 30)).rejects.toMatchObject({ code: 'not_for_sale' });
    expect((await s.rowOf(other.id)).status).toBe('created');
  });

  test('TC-60-06: 何人もが同時に上限に当たっても、空いた分だけ買える', async () => {
    const s = await shop({
      sellerRules: { newDeveloperMonthlySales: 1_000, stopSalesAfterReports: 2 },
    });
    // 閉じる返事に時間がかかり、全員が同じ画面を見ているときでも、空いた席は無駄にしない。
    s.provider.answer = () => new Promise((done) => setTimeout(() => done(true), 100));
    const from = () => s.newPlayer(s.game.id);
    for (let i = 0; i < 3; i += 1) await s.open('stage2', undefined, await from());
    travel(11 * MINUTE);
    const people = await Promise.all(Array.from({ length: 6 }, from));
    const tried = await Promise.allSettled(people.map((who) => s.open('stage2', undefined, who)));
    expect(tried.filter(({ status }) => status === 'fulfilled')).toHaveLength(3);
  });

  test('TC-60-02: 払い終えた分で上限に届いていれば、どの画面も閉じずに断る', async () => {
    const s = await shop({
      sellerRules: { newDeveloperMonthlySales: 1_000, stopSalesAfterReports: 2 },
    });
    const buyers = await Promise.all([1, 2, 3].map(() => s.newPlayer(s.game.id)));
    const waiting = await s.open('gacha', 5);
    for (const buyer of buyers) await s.pay(await s.open('stage2', undefined, buyer));
    travel(20 * MINUTE);
    const late = await s.newPlayer(s.game.id);
    await expect(s.open('stage2', undefined, late)).rejects.toMatchObject({
      code: 'not_for_sale',
    });
    s.closed();
    expect((await s.rowOf(waiting.id)).status).toBe('created');
  });

  test('TC-46-06: 開いたままの画面を、同じ品の買い直しで二重に数えない', async () => {
    const s = await shop({ monthlyLimit: 500 });
    const order = await s.open('stage2');
    expect((await s.order(s.player, 'stage2')).id).toBe(order.id);
    await s.core.startCheckout(s.player.userId, order.id);
  });
});

describe('止めた注文の画面を閉じる', () => {
  test('TC-46-07: 注文を取り消すと、すぐに閉じる。払い終えた注文には触らない', async () => {
    const s = await shop();
    const order = await s.open('stage2');
    await s.core.cancelOrder(s.player.userId, order.id);
    s.closed(order);
    const paid = await s.open('potions');
    await s.pay(paid);
    await s.core.setPurchasesBlocked(s.player.userId, true, by());
    await s.core.closeStoppedCheckouts();
    s.closed(order);
    expect((await s.rowOf(paid.id)).status).toBe('paid');
  });

  test.for<(typeof stops)[number]>([
    ...stops,
    [
      '申し立てのあった会員',
      async (s) => {
        const paid = await s.open('potions');
        await s.pay(paid);
        const { headers, body } = s.provider.signedRiskEvent('payment.disputed', paid.id);
        await notify(s.core, 'fake', { headers: new Headers(headers), rawBody: body });
      },
    ],
    [
      '申し立てに負けた会員',
      async (s) => {
        const paid = await s.open('potions');
        await s.pay(paid);
        const lost = s.provider.signedRiskEvent('payment.dispute_lost', paid.id);
        await notify(s.core, 'fake', { headers: new Headers(lost.headers), rawBody: lost.body });
      },
    ],
    ['すべての購入', (s) => s.core.switchService('purchases', false, by())],
    [
      '国',
      (s) => s.core.setSaleCountry('JP', { sells: false, sellsGacha: false, conditions: '' }, by()),
    ],
  ])('TC-98-04: 止まったのが%sでも、見回りを待たずに、頼まれて閉じる', async ([, stop]) => {
    const q = memoryQueue();
    const s = await shop({ queue: q.queue });
    const order = await s.open('stage2');
    onTestFinished(async () => {
      await s.core.switchService('purchases', true, by());
      await s.core.setSaleCountry('JP', { sells: true, sellsGacha: true, conditions: '' }, by());
    });
    q.clear();
    await stop(s);
    await q.work(s.core);
    expect(s.provider.expired).toContain(`fake_${order.id}`);
    // 同じときに作っていた途中の画面のために、少しあとにも、もう一度見る。
    expect(q.waits('checkouts')).toHaveLength(1);
  });

  test('TC-98-17: 値段が変わって注文を作り直したら、前の値段の画面も、頼まれて閉じる', async () => {
    const q = memoryQueue();
    const s = await shop({ queue: q.queue });
    const order = await s.open('stage2');
    const { stage2, potions, gacha } = catalog.products;
    await s.core.putCatalog(s.developer, s.game.id, {
      items: catalog.items,
      products: { potions, gacha, stage2: { ...stage2, price: 500 } },
    });
    await q.work(s.core);
    s.closed();
    await s.order(s.player, 'stage2');
    await q.work(s.core);
    s.closed(order);
  });

  test('TC-98-12: 取り消したのに閉じられなかった画面は、少しあとに頼まれて閉じる', async () => {
    const q = memoryQueue();
    const s = await shop({ queue: q.queue });
    const order = await s.open('stage2');
    q.clear();
    s.provider.answer = () => Promise.reject(new Error('通信が切れた'));
    await s.core.cancelOrder(s.player.userId, order.id);
    expect((await s.rowOf(order.id)).checkoutExpiresAt).not.toBeNull();
    expect(q.waits('checkouts')).toHaveLength(1);
    s.provider.answer = () => Promise.resolve(true);
    travel(2 * MINUTE);
    q.ripen();
    await q.work(s.core);
    expect((await s.rowOf(order.id)).checkoutExpiresAt).toBeNull();
  });

  test.for(stops)('TC-46-08: 止まったのが%sなら、その注文だけを閉じる', async ([, stop]) => {
    const s = await shop();
    const order = await s.open('stage2');
    const { game } = await s.newGame();
    const other = await s.newPlayer(game.id);
    const kept = await s.open('stage2', undefined, other);
    await s.core.closeStoppedCheckouts();
    s.closed();
    await stop(s);
    await s.core.closeStoppedCheckouts();
    s.closed(order);
    expect((await s.rowOf(order.id)).status).toBe('canceled');
    expect((await s.rowOf(kept.id)).status).toBe('created');
  });

  test('TC-46-15: 動かないと分かって止まった品の画面も閉じ、合格している品の画面は閉じない', async () => {
    const t = await checkedGame();
    await t.tryOut('stage2', 'potions');
    await t.core.runChecks();
    const player = await t.newPlayer(t.game.id);
    const open = async (product: string) => {
      const order = await t.order(player, product);
      await t.core.startCheckout(player.userId, order.id);
      return order.id;
    };
    const [stopped, kept] = [await open('stage2'), await open('potions')];
    const someone = await t.newPlayer(t.game.id);
    const early = await t.order(someone, 'stage2');
    await t.core.startCheckout(someone.userId, early.id);
    const [product] = await t.db
      .select()
      .from(schema.products)
      .where(and(eq(schema.products.gameId, t.game.id), eq(schema.products.key, 'stage2')));
    await t.db
      .update(schema.productChecks)
      .set({ status: 'stopped' })
      .where(eq(schema.productChecks.productId, product?.id ?? ''));
    await t.pay(early.id, early.amount);
    const paid = await t.db.query.orders.findFirst({ where: eq(schema.orders.id, early.id) });
    expect(paid?.reviewReason).toBe('paid_after_stop');
    await t.core.closeStoppedCheckouts();
    expect((await t.core.getOrder(stopped, { playerId: player.id })).status).toBe('canceled');
    expect((await t.core.getOrder(kept, { playerId: player.id })).status).toBe('created');
  });

  test('TC-46-09: 1つを閉じられなくても残りを閉じ、次の回でやり直す', async () => {
    const s = await shop();
    const first = await s.open('stage2');
    const second = await s.open('potions');
    await s.core.stopSales(s.game.id, by());
    s.provider.answer = (reference) =>
      reference.endsWith(first.id)
        ? Promise.reject(new Error('つながらない'))
        : Promise.resolve(true);
    await expect(s.core.closeStoppedCheckouts()).rejects.toThrow('閉じられない');
    expect([...s.provider.expired].sort()).toEqual(
      [first, second].map(({ id }) => `fake_${id}`).sort(),
    );
    s.provider.answer = () => Promise.resolve(true);
    await s.core.closeStoppedCheckouts();
    expect(s.provider.expired.slice(2)).toEqual([`fake_${first.id}`]);
  });

  test('TC-46-10: 画面を作っている間に取り消したら、渡さずに閉じる', async () => {
    const s = await shop();
    const order = await s.order(s.player, 'stage2');
    const create = s.provider.createCheckout.bind(s.provider);
    s.provider.createCheckout = async (input) => {
      await s.core.cancelOrder(s.player.userId, order.id);
      return create(input);
    };
    await expect(s.core.startCheckout(s.player.userId, order.id)).rejects.toMatchObject({
      code: 'conflict',
    });
    s.closed(order);
  });
});

describe('支払いの通知が届いたときの見直し', () => {
  test('TC-46-11: 会員の上限を超えた支払いは、品を渡したうえで運営に知らせる。同時に届いても見落とさない', async () => {
    const s = await shop({ monthlyLimit: 500 });
    const first = await s.open('gacha', 30);
    // 期限が過ぎてから遅れて届く通知が、上限を超える。別の開発者のゲームでも、会員の上限は1つ。
    travel(56 * MINUTE);
    const { game } = await s.newGame();
    const second = await s.open('gacha', 30, await s.newPlayer(game.id, s.player.userId));
    await Promise.all([first, second].map(s.pay));
    const rows = await Promise.all([first, second].map(({ id }) => s.rowOf(id)));
    expect(rows.map(({ status }) => status)).toEqual(['paid', 'paid']);
    const over = rows.filter(({ reviewReason }) => reviewReason === 'over_limit');
    expect(over).toHaveLength(1);
    expect(await s.todoOf(over[0]?.id ?? '')).toMatchObject([
      { reason: 'over_limit', amount: 300 },
    ]);
    expect(s.alerts).toEqual([
      { kind: 'payment_review', reason: 'over_limit', orderId: over[0]?.id },
    ]);
  });

  test('TC-46-12: 開発者の上限を超えた支払いも、別の人どうしが同時に払っても知らせる', async () => {
    const s = await shop({
      sellerRules: { newDeveloperMonthlySales: 500, stopSalesAfterReports: 2 },
    });
    const first = await s.open('stage2');
    travel(56 * MINUTE);
    const other = await s.newPlayer(s.game.id);
    const second = await s.open('stage2', undefined, other);
    await Promise.all([first, second].map(s.pay));
    const reasons = (await Promise.all([first, second].map(({ id }) => s.rowOf(id)))).map(
      ({ reviewReason }) => reviewReason,
    );
    expect(reasons.sort()).toEqual([null, 'over_limit'].sort());
  });

  test('TC-46-13: 止まっていなければ、払っても知らせない', async () => {
    const s = await shop();
    const usual = await s.open('potions');
    await s.pay(usual);
    expect(await s.todoOf(usual.id)).toEqual([]);
    expect(s.alerts).toEqual([]);
  });

  // 退会すると、注文はその場で取り消される。
  test.for(stops.filter(([name]) => name !== '退会した会員'))(
    'TC-46-18: %sを止めたあと、画面を閉じる前に払われたら、品を渡したうえで知らせる',
    async ([, stop]) => {
      const s = await shop();
      const order = await s.open('stage2');
      await stop(s);
      await s.pay(order);
      expect((await s.rowOf(order.id)).status).toBe('paid');
      expect(await s.todoOf(order.id)).toMatchObject([{ reason: 'paid_after_stop' }]);
      expect(s.alerts).toMatchObject([{ kind: 'payment_review', orderId: order.id }]);
    },
  );

  test('TC-46-19: 見回りが一覧を取ったあとに払われた注文は、取り消さない', async () => {
    const s = await shop();
    const [first, second] = [await s.open('stage2'), await s.open('potions')];
    await s.core.stopSales(s.game.id, by());
    // 先に見る注文を閉じている間に、残りの注文が払われる。
    s.provider.answer = async (reference) => {
      const other = reference.endsWith(first.id) ? second : first;
      if ((await s.rowOf(other.id)).status === 'created') await s.pay(other);
      return true;
    };
    await s.core.closeStoppedCheckouts();
    const rows = await Promise.all([first, second].map(({ id }) => s.rowOf(id)));
    expect(rows.map(({ status }) => status).sort()).toEqual(['canceled', 'paid']);
    const paid = rows.find(({ status }) => status === 'paid');
    expect(paid?.reviewReason).toBe('paid_after_stop');
    expect(paid?.checkoutExpiresAt).not.toBeNull();
  });
});

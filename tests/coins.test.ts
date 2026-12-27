import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { CatalogInput } from '@game-api/contracts';
import { FakePaymentProvider } from '@game-api/payments';
import {
  GAME_ORIGIN,
  catalog,
  coinSettings,
  temporaryHarness,
  useHarness,
} from './support/harness.ts';

const shop = {
  items: catalog.items,
  products: {
    stage2: { name: 'ステージ2', price: 300, pay: 'both' },
    house: { name: '別荘', price: 100, pay: 'coin' },
    gacha: {
      name: '武器ガチャ',
      pay: 'both',
      prices: { 1: 10, 5: 50 },
      odds: { sword: 10, shield: 90 },
    },
  },
} satisfies CatalogInput;

const h = await useHarness({
  providers: [new FakePaymentProvider({ secret: 'test-secret', minimumAmount: 50 })],
});
const coin = { payWith: 'coin' as const };

const newPlayer = async (input: CatalogInput = shop) => {
  const { developer, game } = await h.newGame(input);
  return { developer, game, player: await h.newPlayer(game.id) };
};
const sales = (gameId: string) => h.core.ledgerBalance(`game:${gameId}:unallocated`);

/** 日時だけを止める。DB との通信に使うタイマーは本物のまま。 */
const travelTo = (iso: string) => vi.useFakeTimers({ toFake: ['Date'], now: new Date(iso) });
afterEach(() => void vi.useRealTimers());

describe('払い方の設定', () => {
  test('TC-COI-01: 最低額に届かない回数はコインだけ、届く回数は両方で払える', async () => {
    const { game, player } = await newPlayer();
    const { product } = await h.core.getProduct(player.userId, game.id, 'gacha');
    expect(product).toMatchObject({
      options: [
        { draws: 1, price: 10, payWith: ['coin'], coins: 10 },
        { draws: 5, price: 50, payWith: ['direct', 'coin'], coins: 50 },
      ],
    });
  });

  test.each([
    ['都度払いで49円', { pay: 'direct', price: 49 }, 'pay を "coin" か "both" に'],
    ['都度払いで50円', { pay: 'direct', price: 50 }, null],
    ['コインで1円', { pay: 'coin', price: 1 }, null],
    ['両方で49円', { pay: 'both', price: 49 }, null],
  ] as const)('TC-COI-02: 登録の可否 %s', async (_name, change, message) => {
    const register = h.newGame({ products: { x: { name: 'x', ...change } } });
    if (message === null) await expect(register).resolves.toBeDefined();
    else await expect(register).rejects.toThrow(message);
  });

  test('TC-COI-03: 両方の品は払い方を選ばせ、設定にない払い方は断る', async () => {
    const { player } = await newPlayer();
    const invalid = { code: 'invalid_request' };
    await expect(h.order(player, 'stage2')).rejects.toMatchObject(invalid);
    await expect(h.order(player, 'house', { payWith: 'direct' })).rejects.toMatchObject(invalid);
    await expect(h.order(player, 'gacha', { payWith: 'direct' })).rejects.toMatchObject(invalid);
    expect(await h.order(player, 'house')).toMatchObject({ payWith: 'coin', coins: 100 });
  });

  test('TC-COI-04: コインを使わない設定では、コインの品を登録も購入もできない', async () => {
    const none = await temporaryHarness({ coins: null });
    await expect(none.newGame(shop)).rejects.toMatchObject({ code: 'invalid_request' });
    const { game } = await none.newGame();
    const player = await none.newPlayer(game.id);
    await expect(none.buyCoins(player, 100)).rejects.toMatchObject({ code: 'not_found' });
    expect((await none.buy(player, 'stage2')).status).toBe('paid');
  });
});

describe('コインを買う', () => {
  test('TC-COI-05: 支払いが確定して初めて増え、6か月後の期限が付く', async () => {
    const { player } = await newPlayer();
    travelTo('2027-01-15T03:00:00Z');
    const input = { coins: 300 };
    const order = await h.core.createCoinOrder(player.userId, input, randomUUID());
    expect(order).toMatchObject({ amount: 300, status: 'created', expiresAt: null });
    await h.core.startCheckout(player.userId, order.id);
    expect(await h.balance(player)).toBe(0);
    await Promise.all([h.pay(order.id, 300), h.pay(order.id, 300)]);
    expect(await h.core.getCoins(player.userId)).toMatchObject({
      balance: 300,
      lots: [{ coins: 300, expiresAt: '2027-07-15T03:00:00.000Z' }],
      validMonths: 6,
    });
  });

  test('TC-COI-06: 8月31日に買うと、期限は2月の末日になる', async () => {
    const { player } = await newPlayer();
    travelTo('2027-08-31T03:00:00Z');
    await h.buyCoins(player, 100);
    const { lots } = await h.core.getCoins(player.userId);
    expect(lots[0]?.expiresAt).toBe('2028-02-29T03:00:00.000Z');
  });

  test('TC-COI-07: 売っていない枚数と、持てる上限を超える購入は断る', async () => {
    const { player } = await newPlayer();
    await expect(h.buyCoins(player, 200)).rejects.toMatchObject({ code: 'invalid_request' });
    await h.buyCoins(player, 1000);
    // 注文したときは上限の中でも、支払いを始めるときにもう一度確かめる。
    const waiting = await h.core.createCoinOrder(player.userId, { coins: 300 }, randomUUID());
    await h.buyCoins(player, 300);
    await expect(h.buyCoins(player, 300)).rejects.toMatchObject({ code: 'coin_limit' });
    await expect(h.core.startCheckout(player.userId, waiting.id)).rejects.toMatchObject({
      code: 'coin_limit',
    });
    await h.buyCoins(player, 100);
    await h.buyCoins(player, 100);
    expect(await h.balance(player)).toBe(1500);
    await expect(h.buyCoins(player, 100)).rejects.toMatchObject({ code: 'coin_limit' });
  });
});

describe('コインを使う', () => {
  test('TC-COI-08: 払うとすぐ付き、開発者の売上は使ったときに記録される', async () => {
    const { game, player } = await newPlayer();
    await h.buyCoins(player, 300);
    expect(await sales(game.id)).toBe(0);
    const order = await h.buy(player, 'gacha', { ...coin, draws: 1 });
    expect(order).toMatchObject({ status: 'paid', coins: 10, received: [{ count: 1 }] });
    expect(await h.balance(player)).toBe(290);
    expect(await sales(game.id)).toBe(-10);
  });

  test('TC-COI-09: 足りなければ何も減らず、買い足せば同じ注文を続けられる', async () => {
    const { player } = await newPlayer();
    await h.buyCoins(player, 100);
    const order = await h.order(player, 'stage2', coin);
    await expect(h.core.startCheckout(player.userId, order.id)).rejects.toMatchObject({
      code: 'insufficient_coins',
      details: { needed: 300, balance: 100 },
    });
    expect([await h.balance(player), await h.quantities(player.id)]).toEqual([100, {}]);
    await h.buyCoins(player, 300);
    await h.core.startCheckout(player.userId, order.id);
    expect([await h.balance(player), await h.quantities(player.id)]).toEqual([100, { stage2: 1 }]);
  });

  test('TC-COI-10: 同時に使っても、残高より多くは使えない', async () => {
    const { player } = await newPlayer();
    await h.buyCoins(player, 100);
    const orders = await Promise.all(
      Array.from({ length: 4 }, () => h.order(player, 'gacha', { ...coin, draws: 5 })),
    );
    const results = await Promise.allSettled(
      orders.map((o) => h.core.startCheckout(player.userId, o.id)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    expect(await h.balance(player)).toBe(0);
    const owned = await h.quantities(player.id);
    expect((owned.sword ?? 0) + (owned.shield ?? 0)).toBe(10);
  });

  test('TC-COI-11: 同じ支払いが重ねて届いても、引くのは1回', async () => {
    const { player } = await newPlayer();
    await h.buyCoins(player, 100);
    const order = await h.order(player, 'gacha', { ...coin, draws: 1 });
    const start = () => h.core.startCheckout(player.userId, order.id);
    const done = { orderId: order.id, action: { type: 'none' } };
    expect(await Promise.all([start(), start(), start()])).toEqual([done, done, done]);
    expect(await h.balance(player)).toBe(90);
  });

  test('TC-COI-12: 期限の近いものから減り、期限の瞬間から使えない', async () => {
    const { player } = await newPlayer();
    travelTo('2027-01-10T00:00:00Z');
    await h.buyCoins(player, 100);
    travelTo('2027-02-10T00:00:00Z');
    await h.buyCoins(player, 100);
    await h.buy(player, 'gacha', { ...coin, draws: 5 });
    const { lots } = await h.core.getCoins(player.userId);
    expect(lots).toEqual([
      { coins: 50, expiresAt: '2027-07-10T00:00:00.000Z' },
      { coins: 100, expiresAt: '2027-08-10T00:00:00.000Z' },
    ]);
    travelTo('2027-07-09T23:59:59Z');
    expect(await h.balance(player)).toBe(150);
    // 2つの行をまたいで使える。
    await h.buy(player, 'house');
    expect(await h.balance(player)).toBe(50);
    travelTo('2027-08-10T00:00:00Z');
    expect(await h.balance(player)).toBe(0);
    await expect(h.buy(player, 'gacha', { ...coin, draws: 1 })).rejects.toMatchObject({
      code: 'insufficient_coins',
    });
  });

  test.each([
    ['shared', 90],
    ['game', 0],
  ] as const)('TC-COI-13: 共通の範囲が %s のとき、別のゲームで使える枚数', async (scope, rest) => {
    const scoped = await temporaryHarness({ coins: { ...coinSettings, scope } });
    const [a, b] = [await scoped.newGame(shop), await scoped.newGame(shop)];
    const player = await scoped.newPlayer(a.game.id);
    await scoped.buyCoins(player, 100);
    await scoped.buy(player, 'gacha', { ...coin, draws: 1 });
    expect(await scoped.balance({ ...player, gameId: a.game.id })).toBe(90);
    expect(await scoped.balance({ ...player, gameId: b.game.id })).toBe(rest);
  });

  test('TC-COI-14: 支払い前に払い方を変えると、前の注文は取り消される', async () => {
    const { player } = await newPlayer();
    const direct = await h.order(player, 'stage2', { payWith: 'direct' });
    const byCoin = await h.order(player, 'stage2', coin);
    expect(byCoin.id).not.toBe(direct.id);
    expect((await h.core.getOrder(direct.id, { playerId: player.id })).status).toBe('canceled');
  });

  test('TC-COI-15: 価格の決まりを変えても、売ったコインの価値を取り違えない', async () => {
    const { player } = await newPlayer();
    await h.buyCoins(player, 100);
    const changed = await temporaryHarness({ coins: { ...coinSettings, yenPerCoin: 2 } });
    const order = await changed.order(player, 'house');
    expect(order.coins).toBe(50);
    await expect(changed.core.startCheckout(player.userId, order.id)).rejects.toThrow('yenPerCoin');
    expect(await h.balance(player)).toBe(100);
  });
});

describe('コインの返金', () => {
  test('TC-COI-16: コインで買った品を返金すると、元の期限のまま戻る', async () => {
    const { game, player } = await newPlayer();
    travelTo('2027-01-10T00:00:00Z');
    await h.buyCoins(player, 100);
    await h.buyCoins(player, 300);
    const before = await h.core.getCoins(player.userId);
    const order = await h.buy(player, 'stage2', coin);
    travelTo('2027-03-10T00:00:00Z');
    const results = await Promise.allSettled([
      h.core.requestRefund(order.id),
      h.core.requestRefund(order.id),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await h.core.getCoins(player.userId)).toEqual(before);
    expect([await h.quantities(player.id), await sales(game.id)]).toEqual([{}, 0]);
  });

  test('TC-COI-17: 期限が切れた後の返金では、戻っても使えない', async () => {
    const { player } = await newPlayer();
    travelTo('2027-01-10T00:00:00Z');
    await h.buyCoins(player, 100);
    const order = await h.buy(player, 'house');
    travelTo('2027-08-10T00:00:00Z');
    await h.core.requestRefund(order.id);
    expect(await h.balance(player)).toBe(0);
  });

  test('TC-COI-18: コインの購入が取り消されると、残りが止まり、使った分は売上から戻る', async () => {
    const { game, player } = await newPlayer();
    const { game: other } = await h.newGame(shop);
    const bought = await h.buyCoins(player, 300);
    await h.buyCoins(player, 100);
    await h.buy(player, 'house');
    await h.buy(
      {
        ...player,
        gameId: other.id,
        id: (await h.core.createSession(player.userId, other.id, GAME_ORIGIN)).playerId,
      },
      'gacha',
      { ...coin, draws: 5 },
    );
    expect([await sales(game.id), await sales(other.id)]).toEqual([-100, -50]);

    expect(await h.refund(bought.id, 300)).toEqual({ status: 'applied' });
    expect(await h.balance(player)).toBe(100);
    expect([await sales(game.id), await sales(other.id)]).toEqual([0, 0]);
    expect(await h.quantities(player.id)).toEqual({ house: 1 });
    expect(
      await h.db.query.orders.findFirst({ where: (o, { eq }) => eq(o.id, bought.id) }),
    ).toMatchObject({
      status: 'refunded',
      reviewReason: 'refunded_coins_were_used',
    });
  });

  test('TC-COI-19: 取り消されたコインで買った品を後で返金しても、売上を二重に引かない', async () => {
    const { game, player } = await newPlayer();
    const bought = await h.buyCoins(player, 100);
    await h.buyCoins(player, 300);
    // 100枚と200枚に分かれて減る。
    const order = await h.buy(player, 'stage2', coin);
    await h.refund(bought.id, 100);
    expect(await sales(game.id)).toBe(-200);
    await h.core.requestRefund(order.id);
    expect(await sales(game.id)).toBe(0);
    expect(await h.balance(player)).toBe(300);
  });

  test('TC-COI-24: 返金した後でコインの購入が取り消されても、売上を二重に引かない', async () => {
    const { game, player } = await newPlayer();
    const bought = await h.buyCoins(player, 300);
    const order = await h.buy(player, 'house');
    await h.core.requestRefund(order.id);
    await h.refund(bought.id, 300);
    expect([await sales(game.id), await h.balance(player)]).toEqual([0, 0]);
  });

  test('TC-COI-20: 使うのと取り消しが同時でも、コインと台帳は合う', async () => {
    for (let i = 0; i < 8; i += 1) {
      const { game, player } = await newPlayer();
      const bought = await h.buyCoins(player, 100);
      const order = await h.order(player, 'house');
      const [spent] = await Promise.allSettled([
        h.core.startCheckout(player.userId, order.id),
        h.refund(bought.id, 100),
      ]);
      expect(await h.balance(player)).toBe(0);
      expect(await sales(game.id)).toBe(0);
      const owned = await h.quantities(player.id);
      expect(owned).toEqual(spent.status === 'fulfilled' ? { house: 1 } : {});
    }
  });

  test('TC-COI-21: 返金の通知が購入より先に届いても、コインは残らない', async () => {
    const { player } = await newPlayer();
    const order = await h.core.createCoinOrder(player.userId, { coins: 100 }, randomUUID());
    await h.core.startCheckout(player.userId, order.id);
    await h.refund(order.id, 100);
    await h.pay(order.id, 100);
    expect(await h.balance(player)).toBe(0);
  });

  test('TC-COI-22: 残高をマイナスにする書き込みは、DB も断る', async () => {
    const { player } = await newPlayer();
    await h.buyCoins(player, 100);
    await expect(
      h.db.execute(sql`update coin_lots set remaining = -1 where wallet_id in
        (select id from coin_wallets where user_id = ${player.userId})`),
    ).rejects.toThrow();
  });

  test('TC-COI-23: コインの残りは、台帳の「未使用のコイン」と一致する', async () => {
    const { player } = await newPlayer();
    await h.buyCoins(player, 300);
    await h.buy(player, 'house');
    const { rows } = await h.db.execute(sql`
      select sum(e.amount)::int as total from ledger_entries e
      join ledger_transactions t on t.id = e.transaction_id
      join orders o on o.id = t.order_id
      where e.account = 'coins:outstanding' and o.user_id = ${player.userId}`);
    expect(rows).toEqual([{ total: -(await h.balance(player)) }]);
  });
});

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { readPayoutWork } from '@game-api/core';
import type { PaymentProvider } from '@game-api/payments';
import { FakePaymentProvider } from '@game-api/payments';
import { by, GAME_ORIGIN, catalog, temporaryHarness, useHarness } from './support/harness.ts';
import { notify } from './support/notify.ts';

const h = await useHarness();

describe('注文', () => {
  test('TC-ORD-01: 同じ冪等キーで2回頼んでも、同時でも、注文は1件', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    const key = randomUUID();
    const orders = await Promise.all([1, 2, 3].map(() => h.order(player, 'gacha', { key })));
    expect(new Set(orders.map((o) => o.id)).size).toBe(1);
  });

  test('TC-ORD-02: 同じ冪等キーを別の商品や回数に使うと断る', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    const key = randomUUID();
    await h.order(player, 'gacha', { key });
    const conflict = { code: 'conflict' };
    await expect(h.order(player, 'stage2', { key })).rejects.toMatchObject(conflict);
    await expect(h.order(player, 'gacha', { key, draws: 5 })).rejects.toMatchObject(conflict);
  });

  test('TC-ORD-03: ガチャは、キーが違えば別々に買える', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    const [a, b] = await Promise.all([h.order(player, 'gacha'), h.order(player, 'gacha')]);
    expect(a.id).not.toBe(b.id);
  });

  test('TC-ORD-04: アンロックは、支払い前なら同じ注文を返し、持っていれば断る', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    const [a, b] = await Promise.all([h.order(player, 'stage2'), h.order(player, 'stage2')]);
    expect(a.id).toBe(b.id);

    await h.core.startCheckout(player.userId, a.id);
    await h.pay(a.id, 300);
    await expect(h.order(player, 'stage2')).rejects.toMatchObject({ code: 'already_owned' });
  });

  test('TC-15-11: テスト購入の支払いを重ねて始めても、付くのは1回分', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id, undefined, 'http://localhost:5173');
    const order = await h.order(player, 'gacha', { draws: 5 });
    const start = () => h.core.startCheckout(player.userId, order.id);
    const done = { orderId: order.id, action: { type: 'none' }, savedCard: null };
    expect(await Promise.all([start(), start(), start()])).toEqual([done, done, done]);
    // 応答が届かず、あとから送り直したとき。
    expect(await start()).toEqual(done);
    const counts = Object.values(await h.quantities(player.id));
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(5);
  });

  test('TC-ORD-05: 注文した後に値上げしても、注文の額と確率は変わらない', async () => {
    const { developer, game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    const order = await h.order(player, 'gacha');
    const changed = structuredClone(catalog);
    changed.products.gacha.prices[1] = 20;
    changed.products.gacha.odds = { sword: 50, shield: 50 };
    await h.core.putCatalog(developer, game.id, changed);

    const same = await h.core.getOrder(order.id, { playerId: player.id });
    expect(same.amount).toBe(10);
    expect(same.product).toMatchObject({ odds: [{ percent: 90 }, { id: 'sword', percent: 10 }] });
    expect((await h.order(player, 'gacha')).amount).toBe(20);
  });

  test('TC-ORD-06: アンロックの値段が変わると、古い注文を取り消して新しい額で作る', async () => {
    const { developer, game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    const old = await h.order(player, 'stage2');
    const changed = structuredClone(catalog);
    changed.products.stage2.price = 500;
    await h.core.putCatalog(developer, game.id, changed);

    expect((await h.order(player, 'stage2')).amount).toBe(500);
    expect((await h.core.getOrder(old.id, { playerId: player.id })).status).toBe('canceled');
  });

  test('TC-ORD-07: 他人の注文は、見ることも支払うことも取り消すこともできない', async () => {
    const { game } = await h.newGame();
    const [owner, other] = [await h.newPlayer(game.id), await h.newPlayer(game.id)];
    const order = await h.order(owner, 'gacha');
    const notFound = { code: 'not_found' };
    await expect(h.core.getOrder(order.id, { playerId: other.id })).rejects.toMatchObject(notFound);
    await expect(h.core.getOrder(order.id, { userId: other.userId })).rejects.toMatchObject(
      notFound,
    );
    await expect(h.core.startCheckout(other.userId, order.id)).rejects.toMatchObject(notFound);
    await expect(h.core.cancelOrder(other.userId, order.id)).rejects.toMatchObject(notFound);
    const stranger = await h.newGame();
    await expect(h.core.getOrder(order.id, { gameId: stranger.game.id })).rejects.toMatchObject(
      notFound,
    );
  });

  test('TC-ORD-08: 公開を止めたゲームでは、注文も支払いも始められない', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    const order = await h.order(player, 'gacha');
    await h.core.setGameStatus(game.id, 'suspended', by());
    const suspended = { code: 'game_suspended' };
    await expect(h.order(player, 'gacha')).rejects.toMatchObject(suspended);
    await expect(h.core.startCheckout(player.userId, order.id)).rejects.toMatchObject(suspended);
    await expect(h.core.createSession(player.userId, game.id, GAME_ORIGIN)).rejects.toMatchObject(
      suspended,
    );
  });
});

describe('引く回数', () => {
  test('TC-DRW-01: 選んだ回数の価格になり、設定にない回数や回数なしは断る', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    expect(await h.order(player, 'gacha', { draws: 5 })).toMatchObject({ draws: 5, amount: 50 });
    const invalid = { code: 'invalid_request' };
    await expect(h.order(player, 'gacha', { draws: 6 })).rejects.toMatchObject(invalid);
    await expect(h.order(player, 'stage2', { draws: 1 })).rejects.toMatchObject(invalid);
    const input = { gameId: game.id, origin: GAME_ORIGIN, product: 'gacha' };
    await expect(h.core.createOrder(player.userId, input, randomUUID())).rejects.toMatchObject(
      invalid,
    );
  });
});

describe('支払いの開始', () => {
  test('TC-ORD-09: 2回始めても、決済会社への依頼は同じ支払いを指す', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    const order = await h.order(player, 'gacha');
    const first = await h.core.startCheckout(player.userId, order.id);
    expect(await h.core.startCheckout(player.userId, order.id)).toEqual(first);
  });

  test('TC-ORD-10: 取り消した注文、支払い済みの注文では始められない', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    const canceled = await h.order(player, 'gacha');
    await h.core.cancelOrder(player.userId, canceled.id);
    const paid = await h.buy(player, 'gacha');
    for (const { id } of [canceled, paid]) {
      await expect(h.core.startCheckout(player.userId, id)).rejects.toMatchObject({
        code: 'conflict',
      });
    }
    await expect(h.core.cancelOrder(player.userId, paid.id)).rejects.toMatchObject({
      code: 'conflict',
    });
  });

  test('TC-ORD-11: 購入の可否の判定が断ると、決済会社を呼ばない', async () => {
    let called = 0;
    class Counting extends FakePaymentProvider {
      override createCheckout(...args: Parameters<PaymentProvider['createCheckout']>) {
        called += 1;
        return super.createCheckout(...args);
      }
    }
    const guarded = await temporaryHarness({
      providers: [new Counting({ secret: 'x' })],
      purchaseGuard: ({ amount }) =>
        amount > 100
          ? { allowed: false, reason: { ja: '上限を超えます', en: 'Over the limit' } }
          : { allowed: true },
    });
    const { game } = await guarded.newGame();
    const player = await guarded.newPlayer(game.id);
    const expensive = await guarded.order(player, 'stage2');
    await expect(guarded.core.startCheckout(player.userId, expensive.id)).rejects.toMatchObject({
      code: 'purchase_not_allowed',
      message: '上限を超えます',
    });
    expect(called).toBe(0);
    await guarded.core.startCheckout(player.userId, (await guarded.order(player, 'gacha')).id);
    expect(called).toBe(1);
  });

  test('TC-ORD-12: 決済会社の応答より先に「支払い済み」の通知が届いても、付与される', async () => {
    // 前払い残高のように、その場で支払いが終わる決済手段を想定する。
    const instant = new FakePaymentProvider({ secret: 'test-secret' });
    const original = instant.createCheckout.bind(instant);
    instant.createCheckout = async (input) => {
      const { headers, body } = instant.signedEvent({
        type: 'payment.succeeded',
        orderId: input.orderId,
        amount: input.amount,
      });
      await notify(ih.core, 'fake', { headers: new Headers(headers), rawBody: body });
      return original(input);
    };
    const ih = await temporaryHarness({ providers: [instant] });
    const { game } = await ih.newGame();
    const player = await ih.newPlayer(game.id);
    const order = await ih.order(player, 'stage2');
    await ih.core.startCheckout(player.userId, order.id);
    expect(await ih.quantities(player.id)).toEqual({ stage2: 1 });
  });

  test('TC-ORD-14: 支払い画面の期限が切れたら、同じ商品を新しい注文で買い直せる', async () => {
    let expiresAt = new Date(Date.now() + 60 * 60_000);
    const provider = new FakePaymentProvider({ secret: 'x', expiresAt: () => expiresAt });
    const eh = await temporaryHarness({ providers: [provider] });
    const { game } = await eh.newGame();
    const player = await eh.newPlayer(game.id);
    const first = await eh.order(player, 'stage2');
    await eh.core.startCheckout(player.userId, first.id);
    expect((await eh.order(player, 'stage2')).id).toBe(first.id);

    // 期限の近い画面。開いてもすぐ使えなくなるので、使い回さない。
    expiresAt = new Date(Date.now() + 60_000);
    const { game: other } = await eh.newGame();
    const second = await eh.newPlayer(other.id);
    const expired = await eh.order(second, 'stage2');
    await eh.core.startCheckout(second.userId, expired.id);
    await expect(eh.core.startCheckout(second.userId, expired.id)).rejects.toMatchObject({
      code: 'conflict',
      message: expect.stringContaining('もう一度購入') as string,
    });
    const retried = await eh.order(second, 'stage2');
    expect(retried.id).not.toBe(expired.id);
    expect(await eh.core.getOrder(expired.id, { userId: second.userId })).toMatchObject({
      status: 'canceled',
    });
  });

  test('TC-ORD-13: 決済会社を切り替えても、前の会社で始めた注文は前の会社で終わる', async () => {
    const old = new FakePaymentProvider({ secret: 'old' });
    const next = Object.assign(new FakePaymentProvider({ secret: 'new' }), { name: 'next' });
    const before = await temporaryHarness({ providers: [old] });
    const { game } = await before.newGame();
    const player = await before.newPlayer(game.id);
    const order = await before.order(player, 'gacha');
    await before.core.startCheckout(player.userId, order.id);

    const after = await temporaryHarness({ providers: [next, old] });
    const event = old.signedEvent({ type: 'payment.succeeded', orderId: order.id, amount: 10 });
    const input = { headers: new Headers(event.headers), rawBody: event.body };
    expect(await notify(after.core, 'fake', input)).toMatchObject({ status: 'applied' });
    await after.core.requestRefund(order.id, by());
    const askedOf = async (name: string) => (await readPayoutWork(after.db, name)).refunds;
    expect(await askedOf('fake')).toMatchObject([{ order: order.id }]);
    expect(await askedOf('next')).toEqual([]);
  });
});

describe('ゲームにまだ届いていない購入', () => {
  afterEach(() => void vi.useRealTimers());
  const listFor = (
    player: { userId: string; gameId: string; origin?: string },
    product = 'gacha',
  ) => h.core.listUndelivered(player.userId, player.gameId, product, player.origin ?? GAME_ORIGIN);

  test('TC-ORD-20: 払ったのに受け取っていない分だけを、その商品とその場所で見せる', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    const other = await h.newPlayer(game.id);
    const local = await h.newPlayer(game.id, player.userId, 'http://localhost:5173');
    const order = await h.buy(player, 'gacha', { draws: 5 });
    await h.buy(other, 'gacha');
    const trial = await h.buy(local, 'gacha');
    const [found, ...rest] = await listFor(player);
    expect(rest).toEqual([]);
    expect(found).toMatchObject({ id: order.id, draws: 5, amount: 50 });
    expect(found?.received?.reduce((sum, { count }) => sum + count, 0)).toBe(5);
    expect(await listFor(player, 'stage2')).toEqual([]);
    expect(await listFor(local)).toMatchObject([{ id: trial.id }]);

    // 受け取るのが他の人なら、届いたことにならない。
    await h.core.receiveItems(other.id);
    expect(await listFor(player)).toHaveLength(1);
    await h.core.receiveItems(player.id);
    expect(await listFor(player)).toEqual([]);
  });

  test('TC-ORD-21: 入力が済んで通知を待つ注文も見せる。払わずにやめた注文と、1日を過ぎた注文は見せない', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    const order = await h.order(player, 'gacha');
    await h.core.startCheckout(player.userId, order.id);
    expect(await listFor(player)).toEqual([]);
    // ほかの人が、入力が済んだことにはできない。
    await h.core.markSubmitted((await h.newPlayer(game.id)).userId, order.id);
    expect(await listFor(player)).toEqual([]);
    await h.core.markSubmitted(player.userId, order.id);
    expect(await listFor(player)).toMatchObject([{ id: order.id, received: null }]);
    // 払う前に持ち物を読んでも、届いたことにはしない。
    await h.core.receiveItems(player.id);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 25 * 60 * 60_000 });
    expect(await listFor(player)).toEqual([]);
    vi.useRealTimers();
    await h.pay(order.id, order.amount);
    expect(await listFor(player)).toMatchObject([{ id: order.id, received: [{ count: 1 }] }]);
  });
});

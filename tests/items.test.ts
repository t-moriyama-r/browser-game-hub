import { randomInt, randomUUID } from 'node:crypto';
import { asc, eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { RATE_TOTAL } from '@game-api/contracts';
import { defaultLimits } from '@game-api/core';
import { schema, type Transaction } from '@game-api/db';
import { draw } from '../packages/core/src/gacha.ts';
import { catalog, temporaryHarness, useHarness } from './support/harness.ts';
import { notify } from './support/notify.ts';

const h = await useHarness();

const playerWith = async (product: string, options?: { draws: number }) => {
  const { game } = await h.newGame();
  const player = await h.newPlayer(game.id);
  const order = await h.buy(player, product, options);
  return { game, player, order };
};

describe('アイテムを使う', () => {
  test('TC-ITM-01: 使った数だけ減り、同じ依頼が2回届いても1回しか減らない', async () => {
    const { player } = await playerWith('potions');
    const key = randomUUID();
    const use = () => h.core.consumeItem(player.id, 'potion', { count: 2 }, key);
    const results = await Promise.all([use(), use()]);
    expect(results.map((r) => r.count)).toEqual([3, 3]);
    expect(await h.quantities(player.id)).toEqual({ potion: 3 });
    await expect(h.core.consumeItem(player.id, 'potion', { count: 1 }, key)).rejects.toMatchObject({
      code: 'conflict',
    });
  });

  test('TC-ITM-02: 同時に使っても、持っている数より多くは使えない', async () => {
    const { player } = await playerWith('potions');
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () =>
        h.core.consumeItem(player.id, 'potion', { count: 1 }, randomUUID()),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
    for (const r of results) {
      if (r.status === 'rejected') {
        expect(r.reason).toMatchObject({ code: 'insufficient_items' });
      }
    }
    expect(await h.quantities(player.id)).toEqual({});
  });

  test('TC-ITM-03: 複数回に分けて買った分を、またいで使える', async () => {
    const { player } = await playerWith('potions');
    await h.buy(player, 'potions');
    const after = await h.core.consumeItem(player.id, 'potion', { count: 7 }, randomUUID());
    expect(after.count).toBe(3);
    await expect(
      h.core.consumeItem(player.id, 'potion', { count: 4 }, randomUUID()),
    ).rejects.toMatchObject({ code: 'insufficient_items' });
  });

  test('TC-ITM-04: 減らない品と、登録していない品は使えない', async () => {
    const { player } = await playerWith('stage2');
    const use = (item: string) => h.core.consumeItem(player.id, item, { count: 1 }, randomUUID());
    await expect(use('stage2')).rejects.toMatchObject({ code: 'not_consumable' });
    await expect(use('dragon')).rejects.toMatchObject({ code: 'not_found' });
  });

  test('TC-ITM-05: 一部を使った後に返金すると、残りが消える', async () => {
    const { player, order } = await playerWith('potions');
    await h.core.consumeItem(player.id, 'potion', { count: 2 }, randomUUID());
    await h.refund(order.id, 100);
    expect(await h.quantities(player.id)).toEqual({});
  });

  test('TC-ITM-06: 同じ人でも、ゲームが違えば番号も持ち物も別になる', async () => {
    const { player } = await playerWith('stage2');
    const { game: other } = await h.newGame();
    const { id } = await h.newPlayer(other.id, player.userId);
    expect(id).not.toBe(player.id);
    expect(await h.quantities(id)).toEqual({});
  });
});

describe('ガチャ', () => {
  const drawsOf = (orderId: string) =>
    h.db
      .select({
        roll: schema.gachaDraws.roll,
        item: schema.items.key,
      })
      .from(schema.gachaDraws)
      .innerJoin(schema.items, eq(schema.items.id, schema.gachaDraws.itemId))
      .where(eq(schema.gachaDraws.orderId, orderId))
      .orderBy(asc(schema.gachaDraws.drawIndex));

  test('TC-GAC-01: 乱数の境目で当たりが切り替わる', async () => {
    // 割合は ID の順に並ぶので、0〜89999 が盾、90000〜99999 が剣。
    for (const [roll, item] of [
      [0, 'shield'],
      [89_999, 'shield'],
      [90_000, 'sword'],
      [99_999, 'sword'],
    ] as const) {
      const fixed = await temporaryHarness({ random: () => roll });
      const { game } = await fixed.newGame();
      const player = await fixed.newPlayer(game.id);
      const order = await fixed.buy(player, 'gacha');
      expect(order.received.map((r) => r.id)).toEqual([item]);
    }
  });

  test('TC-GAC-02: 30回分を1回の支払いで引き、記録と持ち物の数が合う', async () => {
    const { player, order } = await playerWith('gacha', { draws: 30 });
    expect(order.received).toHaveLength(30);
    const draws = await drawsOf(order.id);
    expect(draws.map((d) => d.item)).toEqual(order.received.map((r) => r.id));
    for (const d of draws) {
      expect(d.item).toBe(d.roll < 90_000 ? 'shield' : 'sword');
    }
    const owned = await h.quantities(player.id);
    expect((owned.sword ?? 0) + (owned.shield ?? 0)).toBe(30);
  });

  test('TC-GAC-03: 実際の乱数で6000回引くと、公開した確率に近い', async () => {
    const h = await temporaryHarness({ limits: { ...defaultLimits, checkoutsPerMember: [] } });
    const { game } = await h.newGame({
      ...catalog,
      products: {
        many: { name: '100回', prices: { 100: 1000 }, odds: { sword: 10, shield: 90 } },
      },
    });
    const player = await h.newPlayer(game.id);
    for (let i = 0; i < 60; i += 1) await h.buy(player, 'many', { draws: 100 });
    const { sword = 0 } = await h.quantities(player.id);
    // 期待値600、標準偏差は約23。6倍の幅を取るので、偶然に外れるのは10億回に数回。
    expect(Math.abs(sword - 600)).toBeLessThan(140);
  });

  test('TC-43-01: 10万回引いた割合が、表示した割合の0.5ポイント以内に収まる', async () => {
    const odds = [
      { itemId: 'sword', rate: 1_000 },
      { itemId: 'ring', rate: 9_000 },
      { itemId: 'shield', rate: 90_000 },
    ];
    // 記録を保存する所だけを空にして、本番と同じ抽選の処理で引く。
    const tx = { insert: () => ({ values: () => Promise.resolve() }) } as unknown as Transaction;
    const draws = 100_000;
    const won = await draw(tx, { id: randomUUID(), draws }, odds, (max) => randomInt(max));
    expect(won).toHaveLength(odds.length);
    for (const { itemId, rate } of odds) {
      const { quantity = 0 } = won.find((item) => item.itemId === itemId) ?? {};
      // 標準偏差はいちばん大きい品で約0.095ポイント。0.5はその5倍なので、偶然にはまず外れない。
      expect(Math.abs((quantity / draws - rate / RATE_TOTAL) * 100)).toBeLessThan(0.5);
    }
  });

  test('TC-43-07: 同じ通知が同時に3回届いても、抽選は1回分しかしない', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    const { id, amount } = await h.order(player, 'gacha', { draws: 30 });
    await h.core.startCheckout(player.userId, id);
    const event = h.webhook('payment.succeeded', id, amount);
    await Promise.all([1, 2, 3].map(() => notify(h.core, 'fake', event)));
    expect(await drawsOf(id)).toHaveLength(30);
    const owned = await h.quantities(player.id);
    expect((owned.sword ?? 0) + (owned.shield ?? 0)).toBe(30);
  });

  test('TC-GAC-04: 支払いが確定するまで抽選しない', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    const order = await h.order(player, 'gacha');
    await h.core.startCheckout(player.userId, order.id);
    expect(await drawsOf(order.id)).toEqual([]);
    expect((await h.core.getOrder(order.id, { playerId: player.id })).received).toEqual([]);
  });

  test('TC-GAC-05: 抽選の記録と、確率を決めた版は書き換えられない', async () => {
    await playerWith('gacha');
    for (const statement of [
      sql`update gacha_draws set roll = 0`,
      sql`delete from gacha_draws`,
      sql`update product_versions set name = 'x'`,
    ]) {
      await expect(h.ownerDb.execute(statement)).rejects.toMatchObject({
        cause: expect.objectContaining({
          message: expect.stringContaining('append-only') as string,
        }) as Error,
      });
    }
  });
});

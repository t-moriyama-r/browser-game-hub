import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { catalogInputSchema } from '@hub/contracts';
import { schema } from '@hub/db';
import { catalog, temporaryHarness, useHarness } from './support/harness.ts';

const h = await useHarness();

const versionsOf = async (gameId: string, key: string) => {
  const rows = await h.db
    .select({ version: schema.productVersions.version, key: schema.products.key })
    .from(schema.productVersions)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVersions.productId))
    .where(eq(schema.products.gameId, gameId));
  return rows.filter((r) => r.key === key).map((r) => r.version);
};

describe('商品の登録', () => {
  test('TC-CAT-01: ガチャの確率を、重みと百分率で公開する', async () => {
    const { game } = await h.newGame();
    const gacha = (await h.core.listProducts(game.id)).find((p) => p.key === 'gacha');
    expect(gacha).toEqual({
      key: 'gacha',
      name: '武器ガチャ',
      price: 10,
      currency: 'JPY',
      kind: 'gacha',
      draws: 1,
      odds: [
        { item: 'shield', name: '盾', weight: 9, totalWeight: 10, percent: '90%' },
        { item: 'sword', name: '剣', weight: 1, totalWeight: 10, percent: '10%' },
      ],
    });
  });

  test('TC-CAT-02: 同じ内容を2回送っても版は増えず、価格を変えると増える', async () => {
    const { developer, game } = await h.newGame();
    await h.core.putCatalog(developer.id, game.id, catalog);
    expect(await versionsOf(game.id, 'stage2')).toEqual([1]);

    const changed = structuredClone(catalog);
    changed.products.stage2.price = 500;
    const products = await h.core.putCatalog(developer.id, game.id, changed);
    expect(products.find((p) => p.key === 'stage2')?.price).toBe(500);
    expect((await versionsOf(game.id, 'stage2')).sort()).toEqual([1, 2]);
    expect(await versionsOf(game.id, 'gacha')).toEqual([1]);
  });

  test('TC-CAT-03: 送った設定に無い商品は販売が止まり、戻すと再び売れる', async () => {
    const { developer, game } = await h.newGame();
    const { stage2 } = catalog.products;
    await h.core.putCatalog(developer.id, game.id, { ...catalog, products: { stage2 } });
    expect((await h.core.listProducts(game.id)).map((p) => p.key)).toEqual(['stage2']);
    const player = await h.newPlayer(game.id);
    await expect(h.order(player.id, 'gacha')).rejects.toMatchObject({ code: 'not_found' });

    await h.core.putCatalog(developer.id, game.id, catalog);
    expect((await h.order(player.id, 'gacha')).amount).toBe(10);
  });

  test('TC-CAT-04: 他の開発者のゲームは変更できず、存在も分からない', async () => {
    const { game } = await h.newGame();
    const other = await h.core.createDeveloper('別の開発者');
    await expect(h.core.putCatalog(other.id, game.id, catalog)).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(h.core.putCatalog(other.id, randomUUID(), catalog)).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  test('TC-CAT-05: 売った後のアイテムを、減る品と減らない品の間で変えられない', async () => {
    const { developer, game } = await h.newGame();
    const potion = { ...catalog.items.potion, consumable: false };
    const changed = { ...catalog, items: { ...catalog.items, potion } };
    await expect(h.core.putCatalog(developer.id, game.id, changed)).rejects.toMatchObject({
      code: 'conflict',
    });
  });

  test('TC-CAT-06: 使うと減る品は、許可していないハブでは登録できない', async () => {
    const strict = await temporaryHarness({ allowConsumables: false });
    await expect(strict.newGame()).rejects.toMatchObject({ code: 'invalid_request' });
    const { stage2, sword, shield } = catalog.items;
    const { stage2: unlock, gacha } = catalog.products;
    const input = { items: { stage2, sword, shield }, products: { stage2: unlock, gacha } };
    await expect(strict.newGame(input)).resolves.toBeDefined();
  });

  test.each([
    ['0円', { price: 0 }, false],
    ['1円', { price: 1 }, true],
    ['100000円', { price: 100_000 }, true],
    ['100001円', { price: 100_001 }, false],
    ['小数の価格', { price: 10.5 }, false],
    ['0回引く', { draws: 0 }, false],
    ['100回引く', { draws: 100 }, true],
    ['101回引く', { draws: 101 }, false],
    ['重み0', { odds: { sword: 0 } }, false],
    ['確率が空', { odds: {} }, false],
    ['登録していないアイテム', { odds: { dragon: 1 } }, false],
    ['知らない項目', { discount: 1 }, false],
  ])('TC-CAT-07: 入力の境界 %s', (_name, change, valid) => {
    const input = { ...catalog, products: { gacha: { ...catalog.products.gacha, ...change } } };
    expect(catalogInputSchema.safeParse(input).success).toBe(valid);
  });

  test('TC-CAT-08: 同じゲームへの登録が同時に来ても、両方が成功して版は重ならない', async () => {
    const developer = await h.core.createDeveloper('開発者');
    // まだ何も登録していないゲームから始める。最初の登録どうしも競合し得る。
    const game = await h.core.createGame(developer.id, { name: 'ゲーム' });
    const priced = (price: number) => {
      const next = structuredClone(catalog);
      next.products.stage2.price = price;
      return h.core.putCatalog(developer.id, game.id, next);
    };
    await Promise.all([priced(400), priced(500), priced(600)]);
    expect((await versionsOf(game.id, 'stage2')).sort()).toEqual([1, 2, 3]);
  });
});

import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { catalogInputSchema } from '@game-api/contracts';
import { schema } from '@game-api/db';
import { FakePaymentProvider } from '@game-api/payments';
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
  test('TC-CAT-01: ガチャの回数ごとの価格と、提供割合を公開する', async () => {
    const { game } = await h.newGame();
    const gacha = (await h.core.listProducts(game.id)).find((p) => p.id === 'gacha');
    expect(gacha).toEqual({
      ...{ id: 'gacha', name: '武器ガチャ', currency: 'JPY', kind: 'gacha' },
      options: [
        { draws: 1, price: 10, payWith: ['direct'], coins: null },
        { draws: 5, price: 50, payWith: ['direct'], coins: null },
        { draws: 30, price: 300, payWith: ['direct'], coins: null },
      ],
      odds: [
        { id: 'shield', name: '盾', percent: 90 },
        { id: 'sword', name: '剣', percent: 10 },
      ],
    });
  });

  test('TC-CAT-02: 同じ内容を2回送っても版は増えず、価格を変えると増える', async () => {
    const { developer, game } = await h.newGame();
    await h.core.putCatalog(developer, game.id, catalog);
    expect(await versionsOf(game.id, 'stage2')).toEqual([1]);

    const changed = structuredClone(catalog);
    changed.products.stage2.price = 500;
    const products = await h.core.putCatalog(developer, game.id, changed);
    expect(products.find((p) => p.id === 'stage2')).toMatchObject({ price: 500 });
    expect((await versionsOf(game.id, 'stage2')).sort()).toEqual([1, 2]);
    expect(await versionsOf(game.id, 'gacha')).toEqual([1]);
  });

  test('TC-CAT-03: 送った設定に無い商品は販売が止まり、戻すと再び売れる', async () => {
    const { developer, game } = await h.newGame();
    const { stage2 } = catalog.products;
    await h.core.putCatalog(developer, game.id, { ...catalog, products: { stage2 } });
    expect((await h.core.listProducts(game.id)).map((p) => p.id)).toEqual(['stage2']);
    const player = await h.newPlayer(game.id);
    await expect(h.order(player, 'gacha')).rejects.toMatchObject({ code: 'not_found' });

    await h.core.putCatalog(developer, game.id, catalog);
    expect((await h.order(player, 'gacha')).amount).toBe(10);
  });

  test('TC-CAT-04: 他の開発者のゲームは変更できず、存在も分からない', async () => {
    const { game } = await h.newGame();
    const other = await h.core.registerDeveloper(await h.newUser(), '別の開発者');
    await expect(
      h.core.putCatalog({ developerId: other.id }, game.id, catalog),
    ).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(
      h.core.putCatalog({ developerId: other.id }, randomUUID(), catalog),
    ).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  test('TC-CAT-05: 売った後のアイテムを、減る品と減らない品の間で変えられない', async () => {
    const { developer, game } = await h.newGame();
    const potion = { ...catalog.items.potion, consumable: false };
    const changed = { ...catalog, items: { ...catalog.items, potion } };
    await expect(h.core.putCatalog(developer, game.id, changed)).rejects.toMatchObject({
      code: 'conflict',
    });
  });

  test('TC-CAT-06: 使うと減る品は、許可していない設定では登録できない', async () => {
    const strict = await temporaryHarness({ allowConsumables: false });
    await expect(strict.newGame()).rejects.toMatchObject({ code: 'invalid_request' });
    const { sword, shield } = catalog.items;
    const { stage2, gacha } = catalog.products;
    const input = { items: { sword, shield }, products: { stage2, gacha } };
    await expect(strict.newGame(input)).resolves.toBeDefined();
  });

  test.each([
    ['0円', { prices: { 1: 0 } }, false],
    ['1円', { prices: { 1: 1 } }, true],
    ['100000円', { prices: { 1: 100_000 } }, true],
    ['100001円', { prices: { 1: 100_001 } }, false],
    ['小数の価格', { prices: { 1: 10.5 } }, false],
    ['0回引く', { prices: { 0: 10 } }, false],
    ['100回引く', { prices: { 100: 10 } }, true],
    ['101回引く', { prices: { 101: 10 } }, false],
    ['価格が空', { prices: {} }, false],
    ['割合0', { odds: { sword: 0, shield: 100 } }, false],
    ['割合が小数第3位', { odds: { sword: 0.333, shield: 99.667 } }, true],
    ['割合が小数第4位', { odds: { sword: 0.3333, shield: 99.6667 } }, false],
    ['合計99.999%', { odds: { sword: 9.999, shield: 90 } }, false],
    ['合計100.001%', { odds: { sword: 10.001, shield: 90 } }, false],
    ['0.1 と 0.2 と残り', { odds: { sword: 0.1, shield: 0.2, potion: 99.7 } }, true],
    ['割合が空', { odds: {} }, false],
    ['登録していないアイテム', { odds: { dragon: 100 } }, false],
    ['知らない項目', { discount: 1 }, false],
  ])('TC-CAT-07: 入力の境界 %s', (_name, change, valid) => {
    const input = { ...catalog, products: { gacha: { ...catalog.products.gacha, ...change } } };
    expect(catalogInputSchema.safeParse(input).success).toBe(valid);
  });

  test('TC-CAT-08: 同じゲームへの登録が同時に来ても、両方が成功して版は重ならない', async () => {
    const { id: developerId } = await h.core.registerDeveloper(await h.newUser(), '開発者');
    // まだ何も登録していないゲームから始める。最初の登録どうしも競合し得る。
    const game = await h.core.createGame({ developerId }, { name: 'ゲーム' });
    const priced = (price: number) => {
      const next = structuredClone(catalog);
      next.products.stage2.price = price;
      return h.core.putCatalog({ developerId }, game.id, next);
    };
    await Promise.all([priced(400), priced(500), priced(600)]);
    expect((await versionsOf(game.id, 'stage2')).sort()).toEqual([1, 2, 3]);
  });

  test('TC-CAT-09: アンロックは名前と価格だけで登録でき、同じ ID のアイテムが付く', async () => {
    // constructor は、オブジェクトに元からある名前と重なる ID の例。
    const products = { constructor: { name: '別荘', price: 100 } };
    const { game } = await h.newGame({ products });
    expect(await h.core.listProducts(game.id)).toMatchObject([
      { id: 'constructor', price: 100, grants: [{ id: 'constructor', name: '別荘', count: 1 }] },
    ]);
  });

  test('TC-CAT-10: 安すぎる価格は、コインなしの設定では、まとめ引きか値上げを案内する', async () => {
    const provider = new FakePaymentProvider({ secret: 'test-secret', minimumAmount: 50 });
    const { newGame } = await temporaryHarness({ coins: null, providers: [provider] });
    const { gacha, stage2 } = catalog.products;
    const { items } = catalog;
    await expect(newGame({ items, products: { gacha } })).rejects.toThrow(
      'gacha: 1回10円は、1回の支払いの最低額(50円)に届きません。まとめ引きにしてください（例: 5回50円から）',
    );
    await expect(newGame({ products: { stage2: { ...stage2, price: 49 } } })).rejects.toThrow(
      /^stage2: 49円は、1回の支払いの最低額\(50円\)に届きません。50円以上にしてください$/,
    );
  });

  test('TC-CAT-11: 商品を1つだけ登録、変更、停止しても、ほかの商品は変わらない', async () => {
    const { developer, game } = await h.newGame();
    const ids = async () => (await h.core.listProducts(game.id)).map(({ id }) => id);
    const before = await ids();
    const product = { name: '第2農園', price: 300 };
    await h.core.putProduct(developer, game.id, 'farm-2', { product });
    expect(await ids()).toEqual([...before, 'farm-2'].sort());
    await h.core.putProduct(developer, game.id, 'farm-2', { product: { ...product, price: 500 } });
    expect(await versionsOf(game.id, 'farm-2')).toEqual([1, 2]);
    expect(await versionsOf(game.id, 'stage2')).toEqual([1]);

    await h.core.stopProduct(developer, game.id, 'farm-2');
    expect(await ids()).toEqual(before);
    await expect(h.core.stopProduct(developer, game.id, 'farm-2')).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

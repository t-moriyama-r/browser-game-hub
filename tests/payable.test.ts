/** 払い方は、買うたびに払う形の1つだけ。選ぶ所がなく、最低額に届かない価格は売らない。 */
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { createApp } from '@game-api/api';
import { catalogInputSchema } from '@game-api/contracts';
import { schema } from '@game-api/db';
import { SDK_GLOBAL } from '@game-api/sdk/service';
import {
  catalog,
  GAME_ORIGIN,
  sdkTag,
  SERVICE_URL,
  temporaryHarness,
  useHarness,
} from './support/harness.ts';
import { CardPayments, createService } from './support/service.ts';

const h = await useHarness();
const newPlayer = async () => h.newPlayer((await h.newGame()).game.id);

describe('払い方を選ぶ所がない', () => {
  test.each([
    ['書かない', {}, true],
    ['direct', { pay: 'direct' }, false],
    ['both', { pay: 'both' }, false],
  ])('TC-15-01: 商品に払い方を書くと、知らない項目として断る（%s）', (_name, extra, valid) => {
    const { stage2, gacha } = catalog.products;
    for (const product of [stage2, gacha]) {
      const input = { items: catalog.items, products: { x: { ...product, ...extra } } };
      expect(catalogInputSchema.safeParse(input).success).toBe(valid);
    }
  });

  test('TC-15-02: 注文に払い方を付けると断り、付けなければ、払い方のない注文が返る', async () => {
    const app = createApp({
      countryOf: () => 'JP',
      ...{ core: h.core, serviceOrigin: SERVICE_URL },
      auth: { authenticate: (request) => request.headers.get('x-user') },
    });
    const { userId, gameId } = await newPlayer();
    const send = async (extra: object) => {
      const response = await app.request('/app/orders', {
        method: 'POST',
        headers: { origin: SERVICE_URL, 'x-user': userId, 'idempotency-key': randomUUID() },
        body: JSON.stringify({ gameId, origin: GAME_ORIGIN, product: 'stage2', ...extra }),
      });
      return { status: response.status, body: (await response.json()) as object };
    };
    expect((await send({ payWith: 'direct' })).status).toBe(400);
    expect((await h.core.listHistory(userId)).orders).toEqual([]);

    const { status, body } = await send({});
    expect(status).toBe(201);
    expect(Object.keys(body).sort()).toEqual(
      [
        ...['amount', 'createdAt', 'currency', 'draws', 'gameId', 'id', 'isTest'],
        ...['playerId', 'product', 'received', 'refused', 'status'],
      ].sort(),
    );
  });

  test.each(['player_id', 'product_version_id'])(
    'TC-15-03: 商品のない注文は、データベースも断る（%s）',
    async (column) => {
      const player = await newPlayer();
      const { id } = await h.order(player, 'stage2');
      await expect(
        h.db.execute(
          sql`update orders set ${sql.identifier(column)} = null where id = ${id}::uuid`,
        ),
      ).rejects.toMatchObject({ cause: { code: '23502', column } });
    },
  );
});

/** 登録したあとで、決済会社の最低額が50円に上がった。同じデータベースを使う。 */
describe('登録したあとで最低額に届かなくなった価格', () => {
  const raised = () =>
    temporaryHarness({
      providers: [new CardPayments({ secret: 'test-secret', minimumAmount: 50 })],
    });
  const { sword, shield } = catalog.items;
  const { gacha } = catalog.products;
  const input = {
    items: { sword, shield },
    products: {
      gacha: { ...gacha, prices: { 1: 49, 5: 50, 10: 51 } },
      cheap: { name: '安い品', price: 49 },
      enough: { name: '足りる品', price: 50 },
    },
  };

  test('TC-15-04: 49円は払えず、50円からは払えると返す', async () => {
    const { game } = await h.newGame(input);
    const { core } = await raised();
    expect(await core.listProducts(game.id)).toMatchObject([
      { id: 'cheap', price: 49, payable: false },
      { id: 'enough', price: 50, payable: true },
      {
        id: 'gacha',
        options: [
          { draws: 1, price: 49, payable: false },
          { draws: 5, price: 50, payable: true },
          { draws: 10, price: 51, payable: true },
        ],
      },
    ]);
  });

  test('TC-15-05: 49円の注文は作られず、50円の注文は作れる', async () => {
    const { game } = await h.newGame(input);
    const { core, order, newPlayer: join } = await raised();
    const player = await join(game.id);
    const refused = {
      code: 'invalid_request',
      message: expect.stringContaining('49円は、1回の支払いの最低額(50円)に届きません') as string,
    };
    await expect(order(player, 'cheap')).rejects.toMatchObject(refused);
    await expect(order(player, 'gacha', { draws: 1 })).rejects.toMatchObject(refused);
    expect((await core.listHistory(player.userId)).orders).toEqual([]);
    expect((await order(player, 'enough')).amount).toBe(50);
    expect((await order(player, 'gacha', { draws: 5 })).amount).toBe(50);
  });

  test('TC-15-06: 止めた商品は、払えない価格のままでは売り直せない', async () => {
    const { developer, game } = await h.newGame(input);
    const { core } = await raised();
    for (const id of ['cheap', 'enough']) await core.stopProduct(developer, game.id, id);
    await expect(core.resumeProduct(developer, game.id, 'cheap')).rejects.toThrow(
      'cheap: 49円は、1回の支払いの最低額(50円)に届きません',
    );
    await expect(core.resumeProduct(developer, game.id, 'enough')).resolves.toBeDefined();
  });

  test.each([
    ['49円', 49, false],
    ['50円', 50, true],
  ])(
    'TC-15-07: 月の上限の残りは、払える中で一番安い額と比べる（残り%s）',
    async (_n, left, sold) => {
      const sellerRules = { newDeveloperMonthlySales: left, stopSalesAfterReports: 2 };
      const { game } = await (await temporaryHarness({ sellerRules })).newGame(input);
      const { core } = await raised();
      const { notForSale } = await core.requireSite(game.id, GAME_ORIGIN, null, {
        product: 'gacha',
        country: 'JP',
      });
      expect(notForSale === null).toBe(sold);
    },
  );

  test('TC-15-08: 購入画面には払える回数だけを出し、1つもなければ買わせない', async () => {
    const { game } = await h.newGame(input);
    const service = await raised();
    const { codes, device } = createService(service);
    const html = `${sdkTag(game.id)}
      <button id="gacha" onclick="${SDK_GLOBAL}.gacha('gacha')"></button>
      <button id="cheap" onclick="${SDK_GLOBAL}.buy('cheap').catch((e) => (this.title = e.code))"></button>`;
    const page = await device().openGame(html, 'http://localhost:3000/');
    page.click('#gacha');
    await page.see('ログインまたは会員登録');
    const email = `${randomUUID()}@example.com`;
    await page.type('email', email);
    await page.press('続ける');
    await page.see(`${email} に6桁の確認コードを送りました`);
    await page.type('code', codes.get(email) ?? '');
    await page.press('ログイン');
    const shown = await page.see('5回引く（50円）');
    expect(shown).toContain('51円');
    expect(shown).not.toContain('49円');
    await page.press('キャンセル');
    await page.closed();

    page.click('#cheap');
    const cheap = page.document.querySelector<HTMLElement>('#cheap');
    await page.wait(() => expect(cheap?.title).toBe('internal'));
    const user = await h.db.query.users.findFirst({ where: eq(schema.users.email, email) });
    expect(await h.db.$count(schema.orders, eq(schema.orders.userId, user?.id ?? ''))).toBe(0);
  });
});

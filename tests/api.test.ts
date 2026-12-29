import { randomUUID } from 'node:crypto';
import { describe, expect, test, vi } from 'vitest';
import { createApp } from '@game-api/api';
import type { OrderView, SessionView } from '@game-api/contracts';
import { generateSigningKey } from '@game-api/core';
import { by, catalog, GAME_ORIGIN, temporaryHarness, useHarness } from './support/harness.ts';

const SERVICE = 'https://pay.test';
const signingKey = await generateSigningKey();
const h = await useHarness({ signingKey });
const onError = vi.fn();
/** テストでは、ログインしている人を x-user ヘッダーで表す。 */
const app = createApp({
  countryOf: () => 'JP',
  core: h.core,
  serviceOrigin: SERVICE,
  auth: { authenticate: (request) => request.headers.get('x-user') },
  onError,
});

interface Call {
  body?: unknown;
  token?: string;
  user?: string;
  key?: string;
  origin?: string;
}
const call = async (method: string, path: string, options: Call = {}) => {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (options.token) headers.set('authorization', `Bearer ${options.token}`);
  if (options.user) headers.set('x-user', options.user);
  if (options.key) headers.set('idempotency-key', options.key);
  if (options.origin) headers.set('origin', options.origin);
  const response = await app.request(path, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  const body = (text ? JSON.parse(text) : {}) as Record<string, unknown> & {
    error?: { code: string };
  };
  return { status: response.status, body, code: body.error?.code };
};

const login = async (gameId: string) => {
  const user = await h.newUser();
  const input = { gameId, origin: GAME_ORIGIN };
  await call('POST', '/app/connections', { user, origin: SERVICE, body: input });
  const { body } = await call('POST', '/app/sessions', { user, origin: SERVICE, body: input });
  return { user, ...(body as unknown as SessionView) };
};

describe('HTTP の API', () => {
  test('TC-API-01: ゲームの登録から、購入、持ち物の確認まで通る', async () => {
    const owner = await h.newUser();
    const { id: developerId } = await h.core.registerDeveloper(owner, '開発者');
    const game = await call('POST', '/app/developer/games', {
      ...{ user: owner, origin: SERVICE },
      body: { name: 'ゲーム', url: `${GAME_ORIGIN}/play/index.html` },
    });
    // ID が決まる前なので、サイトはまだ確かめられていない。
    const unverified = { origin: GAME_ORIGIN, verified: false };
    expect(game).toMatchObject({ status: 201, body: { sites: [unverified] } });
    const gameId = game.body.id as string;
    const manage = { user: owner, origin: SERVICE };
    const placed = await call('PUT', `/app/developer/games/${gameId}/sites`, {
      ...{ ...manage, body: { sites: [`${GAME_ORIGIN}/play/index.html`] } },
    });
    expect(placed.body).toMatchObject({
      sites: [{ origin: GAME_ORIGIN, verified: true }],
      problems: [],
    });
    const put = await call('PUT', `/app/developer/games/${gameId}/catalog`, {
      ...{ ...manage, body: catalog },
    });
    expect(put.status).toBe(200);
    const selling = await call('POST', '/app/developer/selling', {
      ...{ ...manage, body: { country: 'JP' } },
    });
    expect(selling.body).toMatchObject({ status: 'ready', action: { type: 'none' } });

    const { user, token, playerId } = await login(gameId);
    const created = await call('POST', '/app/orders', {
      ...{ user, origin: SERVICE, key: randomUUID() },
      body: { gameId, origin: GAME_ORIGIN, product: 'stage2' },
    });
    expect(created.status).toBe(201);
    const { id, amount } = created.body as unknown as OrderView;
    const checkout = await call('POST', `/app/orders/${id}/checkout`, { user, origin: SERVICE });
    expect(checkout.body).toEqual({ orderId: id, action: { type: 'none' } });

    const event = h.provider.signedEvent({ type: 'payment.succeeded', orderId: id, amount });
    const webhook = await app.request('/webhooks/payments/fake', {
      ...{ method: 'POST', headers: event.headers, body: event.body },
    });
    expect([webhook.status, await webhook.json()]).toEqual([200, { received: true }]);
    expect(await h.core.workQueue({ once: true, kinds: ['payment_event'] })).toBe(1);

    const owned = [{ id: 'stage2', name: 'ステージ2', consumable: false, count: 1 }];
    expect((await call('GET', '/v1/me/items', { token, origin: GAME_ORIGIN })).body).toEqual({
      items: owned,
    });
    const { secretKey } = await h.core.createSecretKey({ developerId }, gameId);
    // 開発者のサーバーからも、同じ持ち物と注文が見える。
    const path = `/v1/players/${playerId}/items`;
    expect((await call('GET', path, { token: secretKey })).body).toEqual({ items: owned });
    expect((await call('GET', `/v1/orders/${id}`, { token: secretKey })).body.status).toBe('paid');
  });

  test('TC-API-02: ゲームからは、注文も支払いの開始もできない', async () => {
    const { game } = await h.newGame();
    const { user, token } = await login(game.id);
    const order = {
      key: randomUUID(),
      body: { gameId: game.id, origin: GAME_ORIGIN, product: 'stage2' },
    };
    const created = await call('POST', '/app/orders', { ...order, user, origin: SERVICE });
    const requests: [string, Call][] = [
      ['/app/orders', { ...order, key: randomUUID() }],
      [`/app/orders/${String(created.body.id)}/checkout`, {}],
    ];
    for (const [path, options] of requests) {
      expect((await call('POST', path, { ...options, token, origin: SERVICE })).status).toBe(401);
      // ログイン中のブラウザから、ゲームのオリジンで直接呼んだ場合。
      const fromGame = await call('POST', path, { ...options, user, origin: 'https://g1.example' });
      expect([fromGame.status, fromGame.code]).toEqual([403, 'forbidden']);
      expect((await call('POST', path, { ...options, user })).status).toBe(403);
    }
  });

  test('TC-API-03: 価格を送っても受け付けない', async () => {
    const { game } = await h.newGame();
    const { user } = await login(game.id);
    const body = { gameId: game.id, origin: GAME_ORIGIN, product: 'stage2', price: 1 };
    const result = await call('POST', '/app/orders', {
      ...{ user, origin: SERVICE, key: randomUUID(), body },
    });
    expect([result.status, result.code]).toEqual([400, 'invalid_request']);
  });

  test('TC-API-04: トークンの誤り、期限切れ、別の発行者の署名を断る', async () => {
    const { game } = await h.newGame();
    const { user, token } = await login(game.id);
    const get = async (t?: string) =>
      (
        await call('GET', '/v1/me/items', {
          origin: GAME_ORIGIN,
          ...(t === undefined ? {} : { token: t }),
        })
      ).status;
    expect(await get(token)).toBe(200);
    expect(await get()).toBe(401);
    expect(await get(`${token.slice(0, -4)}AAAA`)).toBe(401);

    const impostor = await temporaryHarness({ signingKey: await generateSigningKey() });
    expect(await get((await impostor.core.createSession(user, game.id, GAME_ORIGIN)).token)).toBe(
      401,
    );

    // 鍵が同じでも、検証環境など別の発行者のトークンは受け付けない。
    const staging = await temporaryHarness({ signingKey, issuer: 'https://staging.test' });
    expect(await get((await staging.core.createSession(user, game.id, GAME_ORIGIN)).token)).toBe(
      401,
    );

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 30 * 24 * 60 * 60 * 1000 + 1000 });
    try {
      expect(await get(token)).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  test('TC-API-05: 秘密鍵の誤りと、他の開発者のプレイヤーを断る', async () => {
    const { game } = await h.newGame();
    const { playerId } = await login(game.id);
    const other = await h.newGame();
    const { secretKey } = await h.core.createSecretKey(other.developer, other.game.id);
    const path = `/v1/players/${playerId}/items`;
    expect((await call('GET', path, { token: secretKey })).status).toBe(404);
    expect((await call('GET', path, { token: 'game_sk_wrong' })).status).toBe(401);
  });

  test('TC-API-06: 提供割合は、ログインしなくても見られる', async () => {
    const { game } = await h.newGame();
    const { status, body } = await call('GET', `/v1/games/${game.id}/products`);
    expect(status).toBe(200);
    expect(JSON.stringify(body)).toContain('"percent":10');
  });

  test('TC-ODD-01: 提供割合のページは、ログインなしで開け、登録した割合がそのまま出る', async () => {
    const { developer, game } = await h.newGame({
      items: { a: { name: '<script>alert(1)</script>' }, b: { name: '盾' } },
      products: {
        rare: { name: 'まれ&ガチャ', prices: { 1: 10, 5: 50 }, odds: { a: 0.333, b: 99.667 } },
        stage2: { name: 'ステージ2', price: 300 },
      },
    });
    const open = async () => {
      const response = await app.request(`/games/${game.id}/odds`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
      return response.text();
    };
    const page = await open();
    expect(page).toContain('0.333%');
    expect(page).toContain('99.667%');
    expect(page).toContain('1回10円、5回50円');
    expect(page).toContain('まれ&amp;ガチャ');
    expect(page).not.toContain('<script');
    expect(page).not.toContain('ステージ2');

    await h.core.putCatalog(developer, game.id, { products: {} });
    expect(await open()).toContain('販売中のガチャはありません');
    expect((await app.request(`/games/${randomUUID()}/odds`)).status).toBe(404);
  });

  test('TC-API-07: 壊れた入力は 4xx にし、500 にしない', async () => {
    const { game } = await h.newGame();
    const { token, user } = await login(game.id);
    const body = { gameId: game.id, origin: GAME_ORIGIN, product: 'gacha', draws: 1 };
    const order = { user, origin: SERVICE, body };
    expect((await call('POST', '/app/orders', order)).status).toBe(400);
    expect((await call('POST', '/app/orders', { ...order, key: '1234567' })).status).toBe(400);
    expect((await call('POST', '/app/orders', { ...order, key: '12345678' })).status).toBe(201);
    const unknownGame = { ...order, key: randomUUID(), body: { ...body, gameId: randomUUID() } };
    expect((await call('POST', '/app/orders', unknownGame)).status).toBe(404);
    expect(
      (await call('GET', '/v1/orders/not-a-uuid', { token, origin: GAME_ORIGIN })).status,
    ).toBe(404);
    expect((await call('GET', '/v1/games/not-a-uuid/products')).status).toBe(404);
    expect((await call('GET', '/nowhere')).status).toBe(404);
    const broken = await app.request('/app/orders', {
      method: 'POST',
      headers: { 'x-user': user, origin: SERVICE, 'idempotency-key': randomUUID() },
      body: '{',
    });
    expect(broken.status).toBe(400);
    const unsigned = await app.request('/webhooks/payments/fake', { method: 'POST', body: '{}' });
    expect(unsigned.status).toBe(400);
    expect(onError).not.toHaveBeenCalled();
  });

  test('TC-API-08: 思わぬ失敗は中身を出さずに 500 を返し、記録には残す', async () => {
    const seen = vi.fn();
    const broken = createApp({
      countryOf: () => 'JP',
      core: { ...h.core, listProducts: () => Promise.reject(new Error('secret detail')) },
      ...{ serviceOrigin: SERVICE, auth: { authenticate: () => null }, onError: seen },
    });
    const response = await broken.request(`/v1/games/${randomUUID()}/products`);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('secret detail');
    expect(seen).toHaveBeenCalledOnce();
  });

  test('TC-15-09: 購入画面では、自分の注文だけを見て、取り消せる', async () => {
    const { game } = await h.newGame();
    const [{ user }, { user: other }] = [await login(game.id), await login(game.id)];
    const created = await call('POST', '/app/orders', {
      ...{ user, origin: SERVICE, key: randomUUID() },
      body: { gameId: game.id, origin: GAME_ORIGIN, product: 'stage2' },
    });
    expect(created).toMatchObject({ status: 201, body: { amount: 300, status: 'created' } });
    const path = `/app/orders/${String(created.body.id)}`;
    expect((await call('GET', path, { user })).body).toEqual(created.body);
    expect((await call('GET', path, { user: other })).status).toBe(404);
    expect((await call('GET', path)).status).toBe(401);
    const cancel = (by: string) => call('POST', `${path}/cancel`, { user: by, origin: SERVICE });
    expect((await cancel(other)).status).toBe(404);
    expect((await call('GET', path, { user })).body.status).toBe('created');
    expect((await cancel(user)).body).toEqual({ ...created.body, status: 'canceled' });
  });
});

describe('ゲームのサイト', () => {
  const verified = (origin: string) => ({ origin, verified: true });
  const sites = async (developer: { developerId: string }, gameId: string, body: unknown) => {
    const { secretKey } = await h.core.createSecretKey(developer, gameId);
    return call('PUT', `/v1/games/${gameId}/sites`, { token: secretKey, body });
  };

  test('TC-ORG-01: 登録していないサイトからは、トークンを作れない', async () => {
    const { game } = await h.newGame();
    const { userId: user } = await h.newPlayer(game.id);
    const open = (origin: string) =>
      call('POST', '/app/sessions', {
        ...{ user, origin: SERVICE, body: { gameId: game.id, origin } },
      });
    expect((await open(GAME_ORIGIN)).status).toBe(201);
    for (const origin of [
      'https://evil.example',
      'http://dev.example',
      'https://dev.example:8443',
      'https://dev.example.evil.example',
      'https://sub.dev.example',
      'null',
      '',
    ]) {
      expect([origin, (await open(origin)).code]).toEqual([origin, 'origin_not_allowed']);
    }
  });

  test('TC-ORG-02: 漏れたトークンを、別のサイトやオリジンなしで使えない', async () => {
    const { developer, game } = await h.newGame();
    const other = 'https://other.example';
    await sites(developer, game.id, { sites: [GAME_ORIGIN, other] });
    const { token } = await login(game.id);
    const from = (options: Call) => call('GET', '/v1/me/items', { token, ...options });
    expect((await from({ origin: GAME_ORIGIN })).status).toBe(200);
    // どちらも登録済みのサイトでも、トークンは作ったサイトだけのもの。
    expect((await from({ origin: other })).code).toBe('origin_not_allowed');
    expect((await from({})).code).toBe('origin_not_allowed');
  });

  test('TC-ORG-03: サイトを登録から外すと、配ったトークンもすぐに使えなくなる', async () => {
    const { developer, game } = await h.newGame();
    const { token } = await login(game.id);
    const get = () => call('GET', '/v1/me/items', { token, origin: GAME_ORIGIN });
    expect((await get()).status).toBe(200);
    await sites(developer, game.id, { sites: [] });
    expect((await get()).code).toBe('origin_not_allowed');
  });

  test('TC-ORG-04: 一覧に載せる URL は任意で、載せるとそのサイトも使える', async () => {
    const { developer, game } = await h.newGame();
    const listingUrl = 'https://listed.example/games/1?x=1#top';
    const { body } = await sites(developer, game.id, { sites: [GAME_ORIGIN], listingUrl });
    expect(body).toMatchObject({
      listingUrl,
      sites: [verified(GAME_ORIGIN), verified('https://listed.example')],
    });
    const removed = await sites(developer, game.id, { sites: [GAME_ORIGIN] });
    expect(removed.body).toMatchObject({ listingUrl: null, sites: [verified(GAME_ORIGIN)] });
  });

  test('TC-ORG-05: https でないサイト、URL でない値、他人のゲームへの登録を断る', async () => {
    const { developer, game } = await h.newGame();
    const put = async (site: string) => (await sites(developer, game.id, { sites: [site] })).status;
    expect(await put('http://dev.example')).toBe(400);
    expect(await put('javascript:alert(1)')).toBe(400);
    expect(await put('dev.example')).toBe(400);
    expect(await put('http://localhost:3000')).toBe(200);
    const other = await h.newGame();
    const { secretKey } = await h.core.createSecretKey(other.developer, other.game.id);
    const stolen = { token: secretKey, body: { sites: [] } };
    expect((await call('PUT', `/v1/games/${game.id}/sites`, stolen)).status).toBe(404);
  });

  test('TC-ORG-06: 手元の localhost は、登録なしで使え、必ずテスト購入になる', async () => {
    const { game } = await h.newGame();
    const { userId } = await h.newPlayer(game.id, undefined, 'http://localhost:3000');
    const open = (origin: string) => h.core.createSession(userId, game.id, origin);
    expect(await open('http://localhost:3000')).toMatchObject({ isTest: true });
    expect(await open('http://g1.localhost:8788')).toMatchObject({ isTest: true });
    await expect(open('http://localhost.evil.example')).rejects.toMatchObject({
      code: 'origin_not_allowed',
    });
  });

  test('TC-ORG-07: 遊び続ける人のトークンは延び、止めたゲームでは延びない', async () => {
    const { game } = await h.newGame();
    const { token, playerId } = await login(game.id);
    const renew = () => call('POST', '/v1/me/session', { token, origin: GAME_ORIGIN });
    const renewed = await renew();
    expect(renewed).toMatchObject({ status: 200, body: { playerId, gameId: game.id } });
    await h.core.setGameStatus(game.id, 'suspended', by());
    expect((await renew()).code).toBe('game_suspended');
  });
});

describe('開発者の管理画面の API', () => {
  test('TC-DEV-01: 開発者でない会員は使えず、他人のゲームは 404 になる', async () => {
    const { game } = await h.newGame();
    const owner = await h.newUser();
    await h.core.registerDeveloper(owner, '開発者');
    const own = { user: owner, origin: SERVICE };
    const stranger = { user: await h.newUser(), origin: SERVICE };
    expect((await call('GET', '/app/developer/games', stranger)).code).toBe('forbidden');
    expect((await call('GET', '/app/developer/games', own)).body).toEqual({ games: [] });
    const path = `/app/developer/games/${game.id}`;
    const requests: [string, string, unknown?][] = [
      ['PUT', `${path}/sites`, { sites: [] }],
      ['PUT', `${path}/catalog`, catalog],
      ['GET', `${path}/logs`],
    ];
    for (const [method, url, body] of requests) {
      expect([url, (await call(method, url, { ...own, body })).status]).toEqual([url, 404]);
    }
  });

  test('TC-DEV-03: 会員なら誰でも、招待なしで登録し、ゲームを作って説明を受け取れる', async () => {
    const as = (user: string, body?: unknown) => ({ user, origin: SERVICE, body });
    const user = await h.newUser();
    expect((await call('POST', '/app/developer', { origin: SERVICE, body: {} })).status).toBe(401);
    const first = await call('POST', '/app/developer', as(user, { name: 'きのこ' }));
    expect(first).toMatchObject({ status: 201, body: { name: 'きのこ' } });
    // 2回押しても、開発者は1人のまま。
    const again = await call('POST', '/app/developer', as(user, { name: '別の名前' }));
    expect(again.body).toEqual(first.body);

    const game = await call('POST', '/app/developer/games', as(user, { name: 'きのこ農園' }));
    const path = `/app/developer/games/${String(game.body.id)}`;
    expect((await call('PUT', `${path}/catalog`, as(user, catalog))).status).toBe(200);
    const guide = await app.request(`/v1/games/${String(game.body.id)}/guide.md`);
    expect(await guide.text()).toContain(`data-game="${String(game.body.id)}"`);
  });

  test('TC-DEV-04: 登録できるゲームは5本までで、同時に送っても超えない', async () => {
    const user = await h.newUser();
    await h.core.registerDeveloper(user, '開発者');
    const create = () =>
      call('POST', '/app/developer/games', { user, origin: SERVICE, body: { name: 'ゲーム' } });
    const results = await Promise.all(Array.from({ length: 7 }, create));
    expect(results.filter(({ status }) => status === 201)).toHaveLength(5);
    expect((await create()).code).toBe('forbidden');
  });

  test('TC-DEV-02: テスト購入が通ると、組み込めたことが分かる', async () => {
    const owner = await h.newUser();
    const { id: developerId } = await h.core.registerDeveloper(owner, '開発者');
    const game = await h.core.createGame({ developerId }, { name: 'ゲーム' });
    await h.core.putCatalog({ developerId }, game.id, catalog);
    const list = async () =>
      (await call('GET', '/app/developer/games', { user: owner })).body.games as unknown[];
    expect(await list()).toMatchObject([{ id: game.id, testedAt: null }]);
    await h.buy(await h.newPlayer(game.id, owner, 'http://localhost:3000'), 'stage2');
    expect(await list()).toMatchObject([{ testedAt: expect.any(String) as string }]);
  });
});

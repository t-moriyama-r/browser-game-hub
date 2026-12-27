import { randomUUID } from 'node:crypto';
import { describe, expect, test, vi } from 'vitest';
import { createApp } from '@hub/api';
import type { OrderView, SessionView } from '@hub/contracts';
import { generateSigningKey } from '@hub/core';
import { catalog, temporaryHarness, useHarness } from './support/harness.ts';

const HUB = 'https://hub.test';
const signingKey = await generateSigningKey();
const h = await useHarness({ signingKey });
const onError = vi.fn();
/** テストでは、ログインしている人を x-user ヘッダーで表す。 */
const app = createApp({
  core: h.core,
  hubOrigin: HUB,
  authenticateHubUser: (request) => request.headers.get('x-user'),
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
  const body = (await response.json()) as Record<string, unknown> & { error?: { code: string } };
  return { status: response.status, body, code: body.error?.code };
};

const login = async (gameId: string) => {
  const user = `user-${randomUUID()}`;
  const { body } = await call('POST', '/hub/sessions', { user, origin: HUB, body: { gameId } });
  return { user, ...(body as unknown as SessionView) };
};

describe('HTTP の API', () => {
  test('TC-API-01: ゲームの登録から、購入、持ち物の確認まで通る', async () => {
    const { secretKey } = await h.core.createDeveloper('開発者');
    const game = await call('POST', '/v1/games', { token: secretKey, body: { name: 'ゲーム' } });
    expect(game.status).toBe(201);
    const gameId = game.body.id as string;
    const put = await call('PUT', `/v1/games/${gameId}/catalog`, {
      token: secretKey,
      body: catalog,
    });
    expect(put.status).toBe(200);

    const { user, token, playerId } = await login(gameId);
    const created = await call('POST', '/hub/orders', {
      ...{ user, origin: HUB, key: randomUUID(), body: { gameId, product: 'stage2' } },
    });
    expect(created.status).toBe(201);
    const { id, amount } = created.body as unknown as OrderView;
    const checkout = await call('POST', `/hub/orders/${id}/checkout`, { user, origin: HUB });
    expect(checkout.body).toEqual({ orderId: id, action: { type: 'none' } });

    const event = h.provider.signedEvent({ type: 'payment.succeeded', orderId: id, amount });
    const webhook = await app.request('/webhooks/payments/fake', {
      ...{ method: 'POST', headers: event.headers, body: event.body },
    });
    expect([webhook.status, await webhook.json()]).toEqual([200, { status: 'applied' }]);

    const owned = [{ id: 'stage2', name: 'ステージ2', consumable: false, count: 1 }];
    expect((await call('GET', '/v1/me/items', { token })).body).toEqual({ items: owned });
    // 開発者のサーバーからも、同じ持ち物と注文が見える。
    const path = `/v1/players/${playerId}/items`;
    expect((await call('GET', path, { token: secretKey })).body).toEqual({ items: owned });
    expect((await call('GET', `/v1/orders/${id}`, { token: secretKey })).body.status).toBe('paid');
  });

  test('TC-API-02: ゲームからは、注文も支払いの開始もできない', async () => {
    const { game } = await h.newGame();
    const { user, token } = await login(game.id);
    const order = { key: randomUUID(), body: { gameId: game.id, product: 'stage2' } };
    const created = await call('POST', '/hub/orders', { ...order, user, origin: HUB });
    const requests: [string, Call][] = [
      ['/hub/orders', { ...order, key: randomUUID() }],
      [`/hub/orders/${String(created.body.id)}/checkout`, {}],
    ];
    for (const [path, options] of requests) {
      expect((await call('POST', path, { ...options, token, origin: HUB })).status).toBe(401);
      // ログイン中のブラウザから、ゲームのオリジンで直接呼んだ場合。
      const fromGame = await call('POST', path, { ...options, user, origin: 'https://g1.example' });
      expect([fromGame.status, fromGame.code]).toEqual([403, 'forbidden']);
      expect((await call('POST', path, { ...options, user })).status).toBe(403);
    }
  });

  test('TC-API-03: 価格を送っても受け付けない', async () => {
    const { game } = await h.newGame();
    const { user } = await login(game.id);
    const body = { gameId: game.id, product: 'stage2', price: 1 };
    const result = await call('POST', '/hub/orders', {
      ...{ user, origin: HUB, key: randomUUID(), body },
    });
    expect([result.status, result.code]).toEqual([400, 'invalid_request']);
  });

  test('TC-API-04: トークンの誤り、期限切れ、別のハブの署名を断る', async () => {
    const { game } = await h.newGame();
    const { user, token } = await login(game.id);
    const get = async (t?: string) =>
      (await call('GET', '/v1/me/items', t === undefined ? {} : { token: t })).status;
    expect(await get(token)).toBe(200);
    expect(await get()).toBe(401);
    expect(await get(`${token.slice(0, -4)}AAAA`)).toBe(401);

    const impostor = await temporaryHarness({ signingKey: await generateSigningKey() });
    expect(await get((await impostor.core.createSession(user, game.id)).token)).toBe(401);

    // 鍵が同じでも、検証環境など別の発行者のトークンは受け付けない。
    const staging = await temporaryHarness({ signingKey, issuer: 'https://staging.test' });
    expect(await get((await staging.core.createSession(user, game.id)).token)).toBe(401);

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60 * 60 * 1000 + 1000 });
    try {
      expect(await get(token)).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  test('TC-API-05: 秘密鍵の誤りと、他の開発者のプレイヤーを断る', async () => {
    const { game } = await h.newGame();
    const { playerId } = await login(game.id);
    const stranger = await h.core.createDeveloper('別の開発者');
    const path = `/v1/players/${playerId}/items`;
    expect((await call('GET', path, { token: stranger.secretKey })).status).toBe(404);
    expect((await call('GET', path, { token: 'hubsk_wrong' })).status).toBe(401);
  });

  test('TC-API-06: 提供割合は、ログインしなくても見られる', async () => {
    const { game } = await h.newGame();
    const { status, body } = await call('GET', `/v1/games/${game.id}/products`);
    expect(status).toBe(200);
    expect(JSON.stringify(body)).toContain('"percent":10');
  });

  test('TC-API-07: 壊れた入力は 4xx にし、500 にしない', async () => {
    const { game } = await h.newGame();
    const { token, user } = await login(game.id);
    const body = { gameId: game.id, product: 'gacha', draws: 1 };
    const order = { user, origin: HUB, body };
    expect((await call('POST', '/hub/orders', order)).status).toBe(400);
    expect((await call('POST', '/hub/orders', { ...order, key: '1234567' })).status).toBe(400);
    expect((await call('POST', '/hub/orders', { ...order, key: '12345678' })).status).toBe(201);
    const unknownGame = { ...order, key: randomUUID(), body: { ...body, gameId: randomUUID() } };
    expect((await call('POST', '/hub/orders', unknownGame)).status).toBe(404);
    expect((await call('GET', '/v1/orders/not-a-uuid', { token })).status).toBe(404);
    expect((await call('GET', '/v1/games/not-a-uuid/products')).status).toBe(404);
    expect((await call('GET', '/nowhere')).status).toBe(404);
    const broken = await app.request('/hub/orders', {
      method: 'POST',
      headers: { 'x-user': user, origin: HUB, 'idempotency-key': randomUUID() },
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
      core: { ...h.core, listProducts: () => Promise.reject(new Error('secret detail')) },
      ...{ hubOrigin: HUB, authenticateHubUser: () => null, onError: seen },
    });
    const response = await broken.request(`/v1/games/${randomUUID()}/products`);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('secret detail');
    expect(seen).toHaveBeenCalledOnce();
  });
});

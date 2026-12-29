/** 設計案「不正な呼び出しを防ぐ決まり」の9つを、1つずつ確かめる。 */
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createApp, protectScreen } from '@game-api/api';
import { SDK_PATH } from '@game-api/contracts';
import { createCore, defaultLimits, generateProofKey, generateSigningKey } from '@game-api/core';
import { schema } from '@game-api/db';
import { hasSdkTag } from '../packages/core/src/sdk-tag.ts';
import {
  by,
  GAME_ORIGIN,
  SERVICE_URL,
  catalog,
  sdkTag,
  temporaryHarness,
  useHarness,
  payoutRules,
} from './support/harness.ts';

const h = await useHarness();
/** その開発者に送ることになったメール。 */
const lettersTo = async ({ developerId }: { developerId: string }) => {
  const rows = await h.db
    .select({ letter: schema.mails.letter })
    .from(schema.mails)
    .innerJoin(schema.developers, eq(schema.developers.userId, schema.mails.userId))
    .where(eq(schema.developers.id, developerId));
  return rows.map(({ letter }) => letter);
};
const app = createApp({
  countryOf: () => 'JP',
  ...{ core: h.core, serviceOrigin: SERVICE_URL },
  auth: { authenticate: (request) => request.headers.get('x-user') },
});
const LOCAL = 'http://localhost:3000';
const DAY = 24 * 60 * 60 * 1000;

afterEach(() => void vi.useRealTimers());
const travel = (ms: number) => vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });

const call = async (path: string, token: string, origin?: string) => {
  const headers = { authorization: `Bearer ${token}`, ...(origin ? { origin } : {}) };
  const response = await app.request(path, { headers });
  const body = (await response.json()) as { error?: { code: string; message: string } };
  return { status: response.status, ...body.error };
};

describe('1. 秘密鍵がゲームに書かれる', () => {
  test('TC-GRD-01: ブラウザから届いた秘密鍵は、どの呼び出しでも断り、1度だけ開発者に知らせる', async () => {
    const { developer, game } = await h.newGame();
    const { secretKey, hint, id } = await h.core.createSecretKey(developer, game.id);
    const player = await h.newPlayer(game.id);
    const paths = [
      ...[`/v1/players/${player.id}/items`, '/v1/me/items', `/v1/games/${game.id}/products`],
      `/v1/orders/${randomUUID()}`,
    ];
    for (const path of paths) {
      const refused = await call(path, secretKey, GAME_ORIGIN);
      expect([path, refused.status, refused.code]).toEqual([path, 403, 'secret_key_exposed']);
      expect(refused.message).toContain('止めて作り直して');
    }
    expect(await lettersTo(developer)).toEqual([
      { kind: 'key_exposed', gameName: 'テストゲーム', hint },
    ]);
    const [key] = await h.core.listSecretKeys(developer.developerId, game.id);
    expect(key).toMatchObject({ id, exposedAt: expect.any(String) as string });
    // 開発者のサーバーからは、まだ使える。止めるかどうかは開発者が決める。
    expect((await call(`/v1/players/${player.id}/items`, secretKey)).status).toBe(200);
  });

  test('TC-GRD-02: 間違った鍵でも、同じ案内を返す', async () => {
    expect(await call('/v1/me/items', 'game_sk_unknown', GAME_ORIGIN)).toMatchObject({
      code: 'secret_key_exposed',
    });
  });
});

describe('2. 鍵が漏れる', () => {
  test('TC-GRD-03: 鍵はすぐに止まり、作り直した鍵は使え、ほかのゲームの鍵には影響しない', async () => {
    const { developer, game } = await h.newGame();
    const second = await h.core.createGame(developer, { name: '2つ目' });
    const player = await h.newPlayer(game.id);
    const path = `/v1/players/${player.id}/items`;
    const old = await h.core.createSecretKey(developer, game.id);
    const other = await h.core.createSecretKey(developer, second.id);
    const next = await h.core.createSecretKey(developer, game.id);
    await h.core.revokeSecretKey(developer, game.id, old.id);
    expect((await call(path, old.secretKey)).status).toBe(401);
    expect((await call(path, next.secretKey)).status).toBe(200);
    // 同じ開発者の鍵でも、別のゲームには届かない。
    expect((await call(path, other.secretKey)).status).toBe(404);
    const stranger = await h.newGame();
    await expect(
      h.core.revokeSecretKey(stranger.developer, game.id, next.id),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect((await call(path, next.secretKey)).status).toBe(200);
  });

  test('TC-GRD-04: 鍵そのものは、一覧にもデータベースにも記録にも残らない', async () => {
    const { developer, game } = await h.newGame();
    const { secretKey } = await h.core.createSecretKey(developer, game.id);
    const stored = await h.db.select().from(schema.apiKeys);
    const listed = await h.core.listSecretKeys(developer.developerId, game.id);
    const logs = await h.core.listAuditLogs(developer.developerId, game.id);
    expect(JSON.stringify([stored, listed, logs])).not.toContain(secretKey.slice(8));
  });

  test('TC-GRD-05: 商品を変えると、どの鍵でどの版に変わったかが残り、開発者に知らせる', async () => {
    const { developer, game } = await h.newGame();
    const key = await h.core.createSecretKey(developer, game.id);
    const put = (body: unknown) =>
      app.request(`/v1/games/${game.id}/catalog`, {
        ...{ method: 'PUT', body: JSON.stringify(body) },
        headers: { authorization: `Bearer ${key.secretKey}` },
      });
    const next = structuredClone(catalog);
    next.products.stage2.price = 1;
    expect((await put(next)).status).toBe(200);
    expect(await lettersTo(developer)).toEqual([
      { kind: 'catalog_changed', gameName: 'テストゲーム', products: ['stage2'] },
    ]);
    const [latest] = await h.core.listAuditLogs(developer.developerId, game.id);
    expect(latest).toMatchObject({
      ...{ actor: `key:${key.id}`, action: 'game.catalog_changed' },
      detail: { changes: [{ product: 'stage2', version: 2 }] },
    });
    // 同じ内容を送り直しても、記録もお知らせも増えない。
    await put(next);
    expect(await lettersTo(developer)).toHaveLength(1);
    // 販売をやめた商品も残る。
    const { stage2 } = next.products;
    await h.core.putCatalog(developer, game.id, { products: { stage2 } });
    const [removed] = await h.core.listAuditLogs(developer.developerId, game.id);
    expect(removed?.detail).toEqual({
      changes: ['gacha', 'potions'].map((product) => ({ product, version: null })),
    });
    await expect(h.db.delete(schema.auditLogs)).rejects.toMatchObject({
      cause: { message: 'audit_logs is append-only' },
    });
  });
});

describe('3. 試し買いが本物の購入になる', () => {
  test('TC-GRD-06: localhost では決済会社も台帳も通らず、すぐに品が付く', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id, undefined, LOCAL);
    const checkout = vi.spyOn(h.provider, 'createCheckout');
    const order = await h.buy(player, 'stage2');
    expect(order).toMatchObject({ isTest: true, status: 'paid' });
    expect((await h.buy(player, 'gacha', { draws: 5 })).received).toHaveLength(5);
    expect(checkout).not.toHaveBeenCalled();
    checkout.mockRestore();
    expect(await h.core.ledgerBalance(`game:${game.id}:unallocated`)).toBe(0);
    expect((await h.core.listHistory(player.userId)).orders).toEqual([]);
    expect(await h.core.testedAt(game.id)).not.toBeNull();
  });

  test('TC-GRD-07: 試して手に入れた品は、公開したゲームには出ない', async () => {
    const { game } = await h.newGame();
    const test = await h.newPlayer(game.id, undefined, LOCAL);
    const live = await h.newPlayer(game.id, test.userId);
    expect(live.id).not.toBe(test.id);
    await h.buy(test, 'stage2');
    await h.buy(test, 'gacha', { draws: 1 });
    expect(await h.quantities(live.id)).toEqual({});
    expect(await h.core.ledgerBalance(`game:${game.id}:unallocated`)).toBe(0);
  });

  test('TC-GRD-08: 試し買いの返金も、お金を動かさずに品を消す', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id, undefined, LOCAL);
    const order = await h.buy(player, 'stage2');
    const before = h.provider.refundRequests.length;
    await h.core.requestRefund(order.id, by());
    expect(await h.quantities(player.id)).toEqual({});
    expect(h.provider.refundRequests).toHaveLength(before);
  });

  test('TC-GRD-09: 年齢が足りない開発者も試せるが、公開したゲームでは買えない', async () => {
    const { game } = await h.newGame();
    const user = await h.newUser({ birthDate: '2015-01-01' });
    const test = await h.newPlayer(game.id, user, LOCAL);
    expect((await h.buy(test, 'stage2')).status).toBe('paid');
    const live = await h.newPlayer(game.id, user);
    await expect(h.order(live, 'stage2')).rejects.toMatchObject({ code: 'purchase_not_allowed' });
  });

  test('TC-GRD-10: 登録済みの localhost でもテスト購入になり、公開したサービスでは本物にできない', async () => {
    const { developer, game } = await h.newGame();
    await h.core.putSites(developer, game.id, { sites: [`${LOCAL}/`, `${GAME_ORIGIN}/`] });
    const player = await h.newPlayer(game.id, undefined, LOCAL);
    expect((await h.order(player, 'stage2')).isTest).toBe(true);
    const [signingKey, proofKey] = [await generateSigningKey(), await generateProofKey()];
    const start = (issuer: string) => () =>
      createCore({
        ...{ db: h.db, providers: [h.provider], minimumAge: null, termsVersion: 'x' },
        ...{ signingKey, proofKey },
        ...{ monthlyLimit: null, allowConsumables: false, issuer, chargeOnLocalhost: true },
        mailer: { send: () => Promise.resolve() },
        support: {
          serviceName: { ja: '', en: '' },
          contact: '',
          consoleUrl: '',
          accountUrl: '',
          opsUrl: '',
        },
        operatorEmail: 'ops@pay.test',
        checks: null,
        ...{ payoutProviders: [], payoutRules, payoutHolds: [] },
        sellerRules: { newDeveloperMonthlySales: null, stopSalesAfterReports: 2 },
        purchaseGuard: () => ({ allowed: true }),
      });
    expect(start('https://pay.test')).toThrow('localhost で動かすときだけ');
    expect(start('http://localhost:8787')).not.toThrow();
  });
});

describe('4. 盗んだカードを次々に試される', () => {
  const limits = {
    ...defaultLimits,
    ordersPerMember: [{ max: 5, seconds: 600 }],
    checkoutsPerMember: [{ max: 2, seconds: 600 }],
    checkoutsPerIp: [{ max: 3, seconds: 600 }],
  };
  const tooMany = { code: 'too_many_requests' };

  test('TC-GRD-11: 会員ごとの上限を超えた注文は作られず、時間がたつと戻る', async () => {
    const t = await temporaryHarness({ limits });
    const { game } = await t.newGame();
    const player = await t.newPlayer(game.id);
    for (let i = 0; i < 5; i += 1) await t.order(player, 'potions');
    await expect(t.order(player, 'potions')).rejects.toMatchObject(tooMany);
    const orders = eq(schema.orders.userId, player.userId);
    expect(await t.db.$count(schema.orders, orders)).toBe(5);
    await t.order(await t.newPlayer(game.id), 'potions');
    travel(601_000);
    await t.order(player, 'potions');
  });

  test('TC-GRD-12: 支払いの開始は会員と接続元で数え、開き直しと試し買いは数えない', async () => {
    const t = await temporaryHarness({ limits });
    const { game } = await t.newGame();
    const ip = randomUUID();
    const start = async (player: Awaited<ReturnType<typeof t.newPlayer>>) => {
      const order = await t.order(player, 'potions');
      return t.core.startCheckout(player.userId, order.id, { ip });
    };
    const first = await t.newPlayer(game.id);
    const { orderId } = await start(first);
    await start(first);
    await t.core.startCheckout(first.userId, orderId, { ip });
    await expect(start(first)).rejects.toMatchObject(tooMany);
    const test = await t.newPlayer(game.id, undefined, LOCAL);
    for (let i = 0; i < 4; i += 1) await start(test);
    await start(await t.newPlayer(game.id));
    // 会員を作り直しても、同じ接続元なら止まる。
    await expect(start(await t.newPlayer(game.id))).rejects.toMatchObject(tooMany);
    const keys = await t.db.select({ key: schema.rateLimits.key }).from(schema.rateLimits);
    expect(JSON.stringify(keys)).not.toContain(ip);
  });

  test('TC-43-08: 1つのゲームの支払いの開始にも上限があり、ほかのゲームは止まらない', async () => {
    const t = await temporaryHarness({
      limits: { ...limits, checkoutsPerGame: [{ max: 2, seconds: 600 }] },
    });
    const [busy, quiet] = [await t.newGame(), await t.newGame()];
    const start = async ({ game }: typeof busy) => {
      const player = await t.newPlayer(game.id);
      const order = await t.order(player, 'potions');
      return t.core.startCheckout(player.userId, order.id);
    };
    await start(busy);
    await start(busy);
    await expect(start(busy)).rejects.toMatchObject(tooMany);
    await start(quiet);
    travel(601_000);
    await start(busy);
  });

  test('TC-GRD-13: 上限に達すると、HTTP では 429 を返す', async () => {
    const t = await temporaryHarness({
      limits: { ...limits, ordersPerIp: [{ max: 0, seconds: 9 }] },
    });
    const { game } = await t.newGame();
    const { userId } = await t.newPlayer(game.id);
    const limited = createApp({
      countryOf: () => 'JP',
      ...{ core: t.core, serviceOrigin: SERVICE_URL, clientIp: () => '203.0.113.9' },
      auth: { authenticate: () => userId },
    });
    const response = await limited.request('/app/orders', {
      method: 'POST',
      headers: { origin: SERVICE_URL, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ gameId: game.id, origin: GAME_ORIGIN, product: 'stage2' }),
    });
    expect(response.status).toBe(429);
  });
});

describe('5. 上限額を超えた購入', () => {
  const overLimit = { code: 'purchase_not_allowed', details: { monthlyLimit: 700 } };

  test('TC-GRD-14: 払った額が月の上限を超える注文は作られず、翌月に戻る', async () => {
    const t = await temporaryHarness({ monthlyLimit: 700 });
    const { game } = await t.newGame();
    const player = await t.newPlayer(game.id);
    await t.buy(player, 'stage2');
    await t.buy(player, 'gacha', { draws: 30 });
    await expect(t.order(player, 'gacha', { draws: 30 })).rejects.toMatchObject(overLimit);
    await t.buy(player, 'potions');
    await expect(t.order(player, 'gacha')).rejects.toMatchObject(overLimit);
    travel(32 * DAY);
    await t.order(player, 'gacha');
  });

  test('TC-GRD-15: 支払いの画面をいくつも並べても、上限は超えられない', async () => {
    const t = await temporaryHarness({ monthlyLimit: 700 });
    const { game } = await t.newGame();
    const player = await t.newPlayer(game.id);
    const orders = [];
    for (let i = 0; i < 3; i += 1) {
      orders.push(await t.order(player, 'gacha', { draws: 30 }));
    }
    const started = await Promise.allSettled(
      orders.map(({ id }) => t.core.startCheckout(player.userId, id)),
    );
    expect(started.filter(({ status }) => status === 'fulfilled')).toHaveLength(2);
  });
});

test('TC-GRD-16: 6. ログインした人の画面と API は、ほかのサイトに埋め込めない', async () => {
  const { game } = await h.newGame();
  for (const path of ['/app/me', '/auth/sign-out', `/games/${game.id}/odds`]) {
    const { headers } = await app.request(path);
    expect([path, headers.get('content-security-policy')]).toEqual([
      path,
      expect.stringContaining("frame-ancestors 'none'"),
    ]);
  }
  const { Hono } = await import('hono');
  const screen = new Hono().use(protectScreen).get('/', (c) => {
    c.header('content-security-policy', "default-src 'self'");
    return c.html('');
  });
  const { headers } = await screen.request('/');
  expect(headers.get('content-security-policy')).toBe("default-src 'self'; frame-ancestors 'none'");
  expect(headers.get('x-frame-options')).toBe('DENY');
});

describe('7. 遊ぶ人のトークンが盗まれる', () => {
  test('TC-GRD-17: 延ばし続けても、ログインから90日で切れる', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    const start = Date.now();
    let { token } = player;
    for (let day = 20; day < 90; day += 20) {
      vi.useRealTimers();
      travel(start + day * DAY - Date.now());
      const view = await h.core.renewSession(await h.core.verifySession(token, GAME_ORIGIN));
      token = view.token;
      expect(Date.parse(view.expiresAt)).toBeLessThanOrEqual(start + 90 * DAY + 60_000);
      // 延ばせなくなった後は、呼び出しのたびに取り替えさせない。
      expect(Date.parse(view.renewAfter)).toBeGreaterThan(Date.now());
    }
    vi.useRealTimers();
    travel(91 * DAY);
    await expect(h.core.verifySession(token, GAME_ORIGIN)).rejects.toMatchObject({
      code: 'unauthorized',
    });
  });

  test('TC-GRD-18: ゲームを外してつなぎ直しても、前のトークンは使えない', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    await h.core.disconnect(player.userId, game.id);
    const again = await h.newPlayer(game.id, player.userId);
    expect(again.id).toBe(player.id);
    await expect(h.core.verifySession(player.token, GAME_ORIGIN)).rejects.toMatchObject({
      code: 'unauthorized',
    });
    await expect(h.core.verifySession(again.token, GAME_ORIGIN)).resolves.toBeDefined();
  });

  test('TC-GRD-19: すべての端末でログアウトすると、どのゲームのトークンも止まり、延ばしたものも同じ', async () => {
    const [a, b] = [await h.newGame(), await h.newGame()];
    const first = await h.newPlayer(a.game.id);
    const second = await h.newPlayer(b.game.id, first.userId);
    const renewed = await h.core.renewSession(await h.core.verifySession(first.token, GAME_ORIGIN));
    await h.buy(first, 'stage2');
    const signOut = await app.request('/app/me/sign-out-everywhere', {
      ...{ method: 'POST', headers: { origin: SERVICE_URL, 'x-user': first.userId } },
    });
    expect(signOut.status).toBe(204);
    for (const token of [first.token, second.token, renewed.token]) {
      await expect(h.core.verifySession(token, GAME_ORIGIN)).rejects.toMatchObject({
        code: 'unauthorized',
      });
    }
    const again = await h.newPlayer(a.game.id, first.userId);
    expect(await h.quantities(again.id)).toEqual({ stage2: 1 });
  });
});

test('TC-GRD-20: 8. 購入画面との通信を切る設定のサイトを、登録のときに見分ける', async () => {
  const { developer, game } = await h.newGame();
  const modeWith = async (openerPolicy: string | null) => {
    h.setPages(() => Promise.resolve({ html: sdkTag(game.id), openerPolicy }));
    await h.core.putSites(developer, game.id, { sites: [`${GAME_ORIGIN}/`] });
    const response = await app.request(`/v1/games/${game.id}/checkout-mode`, {
      headers: { origin: GAME_ORIGIN },
    });
    return ((await response.json()) as { mode: string }).mode;
  };
  expect(await modeWith('same-origin')).toBe('page');
  expect(await modeWith('Same-Origin; report-to="x"')).toBe('page');
  expect(await modeWith('same-origin-allow-popups')).toBe('popup');
  expect(await modeWith('unsafe-none')).toBe('popup');
  await modeWith('same-origin');
  // 開けなかったときは、前に分かったことを残す。
  h.setPages(() => Promise.reject(new Error('down')));
  await h.core.putSites(developer, game.id, { sites: [`${GAME_ORIGIN}/`] });
  const [row] = await h.db
    .select()
    .from(schema.gameOrigins)
    .where(and(eq(schema.gameOrigins.gameId, game.id)));
  expect(row?.checkoutMode).toBe('page');
});

test('TC-GRD-21: 9. SDK の住所には版の番号が入り、番号のない行は確かめたことにしない', () => {
  expect(SDK_PATH).toMatch(/^\/v\d+\/sdk\.js$/);
  const url = [`${SERVICE_URL}${SDK_PATH}`];
  expect(hasSdkTag(sdkTag('g1'), url, 'g1')).toBe(true);
  expect(hasSdkTag(sdkTag('g1', `${SERVICE_URL}/sdk.js`), url, 'g1')).toBe(false);
});

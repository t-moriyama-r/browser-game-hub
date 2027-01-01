import { Hono } from 'hono';
import { expect, test } from 'vitest';
import { createApp, SHARED_FOREVER, shareOnlyMarked } from '@game-api/api';
import { SDK_PATH } from '@game-api/contracts';
import { schema } from '@game-api/db';
import { SERVICE_NAMES } from '@game-api/sdk/service';
import { windowPages } from '@game-api/window';
import { and, eq } from 'drizzle-orm';
import { GAME_ORIGIN, sdkTag, SERVICE_URL, useHarness } from './support/harness.ts';

const h = await useHarness();
const links = { terms: '/terms', privacy: '/privacy', seller: '/seller' };
const pages = (script: string) =>
  windowPages({
    sdk: () => 'sdk',
    script,
    config: { serviceName: SERVICE_NAMES, providers: [], links },
  });
const api = createApp({
  ...{ core: h.core, serviceOrigin: SERVICE_URL, countryOf: () => 'JP' },
  auth: { authenticate: (request) => request.headers.get('x-user') },
});
const app = new Hono();
app.use(shareOnlyMarked);
app.route('/', pages('いまの版'));
app.route('/', api);
const cacheOf = (response: Response) => response.headers.get('cache-control');
const site = (gameId: string, origin: string) =>
  `/v1/games/${gameId}/checkout-mode?${new URLSearchParams({ origin }).toString()}`;

test('TC-91-01: 開き方は、サイトを住所に入れて聞くと控えられ、だれが聞いても同じ答えになる', async () => {
  const { developer, game } = await h.newGame();
  const cut = 'https://cut.example';
  h.setPages((url) =>
    Promise.resolve({
      html: sdkTag(game.id),
      openerPolicy: url.startsWith(cut) ? 'same-origin' : null,
    }),
  );
  await h.core.putSites(developer, game.id, { sites: [`${GAME_ORIGIN}/`, `${cut}/`] });
  const ask = async (path: string, origin?: string) => {
    const response = await app.request(path, origin ? { headers: { origin } } : {});
    return { ...((await response.json()) as { mode: string }), response };
  };
  // 聞いたページが違っても、答えは住所だけで決まる。
  for (const asker of [undefined, cut, GAME_ORIGIN, 'https://other.example']) {
    const page = await ask(site(game.id, cut), asker);
    expect(page.mode).toBe('page');
    expect(cacheOf(page.response)).toMatch(/^public, max-age=300,/);
    expect(page.response.headers.get('vary')).toBeNull();
    expect(page.response.headers.get('access-control-allow-origin')).toBe('*');
    expect((await ask(site(game.id, GAME_ORIGIN), asker)).mode).toBe('popup');
  }
  expect((await ask(site(game.id, 'https://unknown.example'))).mode).toBe('popup');

  for (const origin of ['', 'null', 'x', `${cut}/`, `${cut}\u0000`]) {
    expect((await ask(site(game.id, origin))).mode, origin).toBe('popup');
  }

  // もう読み込まれている、前の sdk.js の聞き方。
  const path = site(game.id, '').split('?')[0] ?? '';
  const old = await ask(path, cut);
  expect(old.mode).toBe('page');
  expect(cacheOf(old.response)).toBe('no-store');
  expect((await ask(path, GAME_ORIGIN)).mode).toBe('popup');
});

test('TC-91-02: 誤りの返事と、Cookie を入れる返事は、控えてよいと書いてあっても控えさせない', async () => {
  const broken = await app.request(site('not-a-game', GAME_ORIGIN));
  expect(broken.status).toBe(404);
  expect(cacheOf(broken)).toBe('no-store');

  const marked = new Hono();
  marked.use(shareOnlyMarked);
  const shared = { 'cache-control': SHARED_FOREVER };
  marked.get('/ok', (c) => c.text('ok', 200, shared));
  marked.get('/cookie', (c) => c.text('ok', 200, { ...shared, 'set-cookie': 'a=1' }));
  marked.get('/gone', (c) => c.text('no', 404, shared));
  marked.get('/private', (c) => c.text('ok', 200, { 'cache-control': 'private, max-age=60' }));
  marked.get('/throws', (c) => {
    c.header('cache-control', SHARED_FOREVER);
    throw new Error('途中で失敗');
  });
  marked.onError((_error, c) => c.text('error', 500));
  expect(cacheOf(await marked.request('/ok'))).toBe(SHARED_FOREVER);
  for (const path of ['/cookie', '/gone', '/private', '/throws', '/missing']) {
    expect(cacheOf(await marked.request(path)), path).toBe('no-store');
  }
});

test('TC-91-07: API だけを別の組み立ての中で使っても、会員ごとの答えは控えさせない', async () => {
  const { game } = await h.newGame();
  const player = await h.newPlayer(game.id);
  const order = await h.buy(player, 'stage2');
  const ask = (path: string) =>
    api.request(path, {
      headers: {
        ...{ origin: GAME_ORIGIN, authorization: `Bearer ${player.token}` },
        'x-user': player.userId,
      },
    });
  for (const [path, status] of [
    [`/v1/orders/${order.id}`, 200] as const,
    ['/app/me', 200] as const,
    ['/nowhere', 404] as const,
  ]) {
    const response = await ask(path);
    expect(response.status, path).toBe(status);
    expect(cacheOf(response), path).toBe('no-store');
  }
});

test('TC-91-03: 事前の確認の答えを、ブラウザが覚えておける', async () => {
  const response = await app.request('/v1/me/proof', {
    method: 'OPTIONS',
    headers: { origin: GAME_ORIGIN, 'access-control-request-method': 'POST' },
  });
  expect(response.status).toBe(204);
  expect(response.headers.get('access-control-max-age')).toBe('7200');
});

test('TC-91-04: 購入画面の部品は長く控えられ、版を上げると住所が変わる。版が合わなければ控えさせない', async () => {
  const partsOf = async (service: Hono) => {
    const page = await service.request('/pay');
    expect(cacheOf(page)).toBe('no-store');
    return [...(await page.text()).matchAll(/(?:src|href)="(\/pay\/[^"]+)"/g)].map(([, at]) => at);
  };
  const now = (await partsOf(app)) as string[];
  expect(now).toHaveLength(2);
  for (const path of now) expect(cacheOf(await app.request(path)), path).toBe(SHARED_FOREVER);

  const next = new Hono();
  next.use(shareOnlyMarked);
  next.route('/', pages('次の版'));
  const [style, script = ''] = (await partsOf(next)) as string[];
  expect(style).toBe(now[0]);
  expect(script).not.toBe(now[1]);
  // 入れ替えの途中で、新しいページの続きが、前の版のサーバーに届いた。
  const mixed = await app.request(script);
  expect(await mixed.text()).toBe('いまの版');
  expect(cacheOf(mixed)).toBe('no-store');
});

test('TC-91-05: 読み取りの入口をすべて呼び、控えてよいのは、全員に同じ答えだけ', async () => {
  const { developer, game } = await h.newGame();
  const player = await h.newPlayer(game.id);
  const order = await h.buy(player, 'stage2');
  const owner = await h.db.query.developers.findFirst({
    where: and(eq(schema.developers.id, developer.developerId)),
  });
  const guide = await h.core.viewGuide(developer.developerId, game.id);
  const values: Record<string, string> = {
    ...{ gameId: game.id, orderId: order.id, product: 'stage2', playerId: player.id },
    file: guide.url.split('/').at(-1) ?? '',
  };
  const text = await (await app.request(new URL(guide.url).pathname)).text();
  const trialKey = /\?tameshi=(\w{22})/.exec(text)?.[1] ?? '';
  const paths = new Set(
    app.routes
      .filter(({ method, path }) => method === 'GET' && !path.includes('*'))
      .map(({ path }) => path),
  );
  expect(paths).toContain('/v1/orders/:orderId');
  expect(paths).toContain('/app/orders/:orderId');
  const shared: string[] = [];
  const answered: string[] = [];
  for (const path of paths) {
    const url = path
      .replace('/ai/t/:file', `/ai/t/${trialKey}.json`)
      .replaceAll(/:(\w+)/g, (_all, name: string) => values[name] ?? 'x');
    const response = await app.request(
      `${url}?${new URLSearchParams({ origin: GAME_ORIGIN }).toString()}`,
      {
        headers: {
          ...{ origin: GAME_ORIGIN, authorization: `Bearer ${player.token}` },
          'x-user': path.startsWith('/app/developer') ? (owner?.userId ?? '') : player.userId,
        },
      },
    );
    if (response.ok) answered.push(path);
    if (cacheOf(response) !== 'no-store') shared.push(path);
  }
  expect(shared.map((path) => path.replace(/\/[0-9a-f]{16}\//, '/(版)/')).sort()).toEqual(
    [
      ...[SDK_PATH, '/v1/games/:gameId/checkout-mode', '/v1/games/:gameId/name'],
      ...['/v1/games/:gameId/item-data/version', '/ai/:file', '/ai/t/:file'],
      ...['/pay/(版)/window.js', '/pay/(版)/style.css'],
    ].sort(),
  );
  // 断られて控えられなかっただけのものが、混ざらないようにする。残りは、開発者のサーバーの鍵で呼ぶ入口。
  expect([...paths].filter((path) => !answered.includes(path))).toEqual([
    '/v1/players/:playerId/items',
  ]);
});

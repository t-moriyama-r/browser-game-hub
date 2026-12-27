/** 手元で一通り動かす。データベース、API、開発用のハブの画面、見本のゲームを起動する。 */
import { readFile } from 'node:fs/promises';
import { serve } from '@hono/node-server';
import { build } from 'esbuild';
import { Hono } from 'hono';
import { createApp } from '@hub/api';
import type { CatalogInput } from '@hub/contracts';
import { createCore, generateSigningKey } from '@hub/core';
import { connect, migrateDatabase } from '@hub/db';
import { FakePaymentProvider } from '@hub/payments';
import { startPostgres } from './postgres.ts';

const HUB_PORT = 8787;
const GAME_PORT = 8788;
const hubOrigin = `http://localhost:${HUB_PORT}`;
// 開発者が自分のサイトに置いたゲームの代わり。ハブとは別のオリジンになる。
const gameOrigin = `http://game.localhost:${GAME_PORT}`;
const DEV_USER = 'dev-user';

const root = new URL('../', import.meta.url);
const text = (path: string) => readFile(new URL(path, root), 'utf8');

const postgres = await startPostgres();
const { db, close } = connect(postgres.url);
await migrateDatabase(db);

const provider = new FakePaymentProvider({ secret: 'dev-only', minimumAmount: 50 });
const core = createCore({
  db,
  providers: [provider],
  issuer: hubOrigin,
  signingKey: await generateSigningKey(),
  purchaseGuard: () => ({ allowed: true }),
  allowLocalhost: true,
  // 設計案の値。まだ決まっていない。maxBalance は仮に置いた。
  coins: {
    yenPerCoin: 1,
    packs: [300, 500, 1000],
    validMonths: 6,
    maxBalance: 10_000,
    scope: 'hub',
  },
  allowConsumables: false,
});

const developer = await core.createDeveloper('見本の開発者');
const game = await core.createGame(developer.id, { name: '見本のゲーム' });
await core.putSites(developer.id, game.id, { sites: [], listingUrl: `${gameOrigin}/` });
const catalog = JSON.parse(await text('examples/gacha-game/hub.json')) as CatalogInput;
await core.putCatalog(developer.id, game.id, catalog);

const bundle = async (entry: string, format: 'iife' | 'esm') => {
  const result = await build({
    entryPoints: [new URL(entry, root).pathname],
    ...{ bundle: true, write: false, minify: true, format, target: 'es2022' },
  });
  return result.outputFiles[0]?.text ?? '';
};
const sdk = await bundle('packages/sdk/src/browser.ts', 'iife');
const host = await bundle('packages/sdk/src/host.ts', 'esm');
const page = (await text('scripts/dev-hub.html'))
  .replaceAll('%GAME_URL%', `${gameOrigin}/`)
  .replaceAll('%GAME_ID%', game.id);

const hub = new Hono();
const javascript = { 'content-type': 'text/javascript; charset=utf-8' };
// ほかのサイトに埋め込まれて、上から別の絵を重ねられないようにする。本番の画面にも必ず付ける。
hub.use(async (c, next) => {
  await next();
  c.header('content-security-policy', "frame-ancestors 'none'");
});
hub.get('/', (c) => c.html(page));
hub.get('/pay', async (c) => c.html(await text('scripts/dev-pay.html')));
hub.get('/screen.js', async (c) => c.body(await text('scripts/dev-screen.js'), 200, javascript));
hub.get('/sdk.js', (c) => c.body(sdk, 200, javascript));
hub.get('/host.js', (c) => c.body(host, 200, javascript));
// 決済会社の代わり。本物と同じく、署名付きの通知を受け口に送る。
hub.post('/dev/pay/:orderId', async (c) => {
  const orderId = c.req.param('orderId');
  const { amount } = await core.getHubOrder(DEV_USER, orderId);
  const { headers, body } = provider.signedEvent({ type: 'payment.succeeded', orderId, amount });
  return api.request('/webhooks/payments/fake', { method: 'POST', headers, body });
});
const api = createApp({ core, authenticateHubUser: () => DEV_USER, hubOrigin });
hub.route('/', api);

const games = new Hono();
games.get('/', async (c) =>
  c.html((await text('examples/gacha-game/index.html')).replace('YOUR_GAME_ID', game.id)),
);

const servers = [
  serve({ fetch: hub.fetch, port: HUB_PORT, hostname: '127.0.0.1' }),
  serve({ fetch: games.fetch, port: GAME_PORT, hostname: '127.0.0.1' }),
];
console.log(
  [
    `ハブ           ${hubOrigin}`,
    `ゲームのサイト ${gameOrigin}`,
    `AIに貼る説明   ${hubOrigin}/v1/games/${game.id}/guide.md`,
    `ゲームのID     ${game.id}`,
    `秘密鍵         ${developer.secretKey}`,
  ].join('\n'),
);

const stop = () => {
  for (const server of servers) server.close();
  void close().finally(() => {
    postgres.stop();
    process.exit();
  });
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

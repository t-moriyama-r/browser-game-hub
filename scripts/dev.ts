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
// 本番と同じく、ゲームはハブと別のオリジンに置く。
const gameOrigin = `http://g1.localhost:${GAME_PORT}`;
const DEV_USER = 'dev-user';

const root = new URL('../', import.meta.url);
const text = (path: string) => readFile(new URL(path, root), 'utf8');

const postgres = await startPostgres();
const { db, close } = connect(postgres.url);
await migrateDatabase(db);

const provider = new FakePaymentProvider({ secret: 'dev-only' });
const core = createCore({
  db,
  providers: [provider],
  issuer: hubOrigin,
  signingKey: await generateSigningKey(),
  purchaseGuard: () => ({ allowed: true }),
  allowConsumables: true,
});

const developer = await core.createDeveloper('見本の開発者');
const game = await core.createGame(developer.id, { name: '見本のゲーム' });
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
  .replaceAll('%GAME_ORIGIN%', gameOrigin)
  .replaceAll('%GAME_ID%', game.id);

const hub = new Hono();
const javascript = { 'content-type': 'text/javascript; charset=utf-8' };
hub.get('/', (c) => c.html(page));
hub.get('/sdk.js', (c) => c.body(sdk, 200, javascript));
hub.get('/host.js', (c) => c.body(host, 200, javascript));
// 決済会社の代わり。本物と同じく、署名付きの通知を受け口に送る。
hub.post('/dev/pay/:orderId', async (c) => {
  const orderId = c.req.param('orderId');
  const { amount } = await core.getOrder(orderId, { userId: DEV_USER });
  const { headers, body } = provider.signedEvent({ type: 'payment.succeeded', orderId, amount });
  return api.request('/webhooks/payments/fake', { method: 'POST', headers, body });
});
const api = createApp({ core, authenticateHubUser: () => DEV_USER, hubOrigin });
hub.route('/', api);

const games = new Hono();
games.get('/', async (c) => c.html(await text('examples/gacha-game/index.html')));

const servers = [
  serve({ fetch: hub.fetch, port: HUB_PORT, hostname: '127.0.0.1' }),
  serve({ fetch: games.fetch, port: GAME_PORT, hostname: '127.0.0.1' }),
];
console.log(`ハブ      ${hubOrigin}\nゲームID  ${game.id}\n秘密鍵    ${developer.secretKey}`);

const stop = () => {
  for (const server of servers) server.close();
  void close().finally(() => {
    postgres.stop();
    process.exit();
  });
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

/** 手元で一通り動かす。データベース、API、開発用の購入画面、見本のゲームを起動する。 */
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { serve } from '@hono/node-server';
import { build } from 'esbuild';
import { Hono } from 'hono';
import { createApp } from '@game-api/api';
import { createMemberAuth } from '@game-api/auth';
import type { CatalogInput } from '@game-api/contracts';
import { createCore, generateSigningKey } from '@game-api/core';
import { connect, migrateDatabase } from '@game-api/db';
import { FakePaymentProvider, StripePaymentProvider } from '@game-api/payments';
import { startPostgres } from './postgres.ts';

const SERVICE_PORT = 8787;
const GAME_PORT = 8788;
const serviceOrigin = `http://localhost:${SERVICE_PORT}`;
// 開発者が自分のサイトに置いたゲームの代わり。購入画面とは別のオリジンになる。
const gameOrigin = `http://game.localhost:${GAME_PORT}`;

const root = new URL('../', import.meta.url);
const text = (path: string) => readFile(new URL(path, root), 'utf8');

// テスト用の鍵を渡すと、疑似の決済の代わりに Stripe のテスト環境で払える。
const { STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY, STRIPE_WEBHOOK_SECRET } = process.env;
const stripe =
  STRIPE_SECRET_KEY && STRIPE_PUBLISHABLE_KEY && STRIPE_WEBHOOK_SECRET
    ? new StripePaymentProvider({
        secretKey: STRIPE_SECRET_KEY,
        publishableKey: STRIPE_PUBLISHABLE_KEY,
        webhookSecret: STRIPE_WEBHOOK_SECRET,
      })
    : null;
if (STRIPE_SECRET_KEY && !/^(sk|rk)_test_/.test(STRIPE_SECRET_KEY)) {
  throw new Error('開発では、Stripe のテスト用の鍵だけを使ってください');
}
const postgres = await startPostgres();
const { db, close } = connect(postgres.url);
await migrateDatabase(db);

const provider = new FakePaymentProvider({ secret: 'dev-only', minimumAmount: 50 });
const core = createCore({
  db,
  providers: stripe ? [stripe, provider] : [provider],
  issuer: serviceOrigin,
  signingKey: await generateSigningKey(),
  purchaseGuard: () => ({ allowed: true }),
  allowLocalhost: true,
  // 設計案の値。まだ決まっていない。maxBalance は仮に置いた。
  coins: {
    yenPerCoin: 1,
    packs: [300, 500, 1000],
    validMonths: 6,
    maxBalance: 10_000,
    scope: 'shared',
  },
  minimumAge: 18,
  allowConsumables: false,
});

const developer = await core.createDeveloper('見本の開発者');
const game = await core.createGame(developer.id, { name: '見本のゲーム' });
await core.putSites(developer.id, game.id, { sites: [], listingUrl: `${gameOrigin}/` });
const catalog = JSON.parse(await text('examples/gacha-game/catalog.json')) as CatalogInput;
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
const page = (await text('scripts/dev-listing.html'))
  .replaceAll('%GAME_URL%', `${gameOrigin}/`)
  .replaceAll('%GAME_ID%', game.id);

const service = new Hono();
const javascript = { 'content-type': 'text/javascript; charset=utf-8' };
// ほかのサイトに埋め込まれて、上から別の絵を重ねられないようにする。本番の画面にも必ず付ける。
service.use(async (c, next) => {
  await next();
  c.header('content-security-policy', "frame-ancestors 'none'");
});
service.get('/', (c) => c.html(page));
service.get('/pay', async (c) => c.html(await text('scripts/dev-pay.html')));
service.get('/screen.js', async (c) =>
  c.body(await text('scripts/dev-screen.js'), 200, javascript),
);
service.get('/sdk.js', (c) => c.body(sdk, 200, javascript));
service.get('/host.js', (c) => c.body(host, 200, javascript));
// 決済会社の代わり。本物と同じく、署名付きの通知を受け口に送る。
service.post('/dev/pay/:orderId', async (c) => {
  const orderId = c.req.param('orderId');
  const userId = await auth.authenticate(c.req.raw);
  if (!userId) return c.text('ログインしてください', 401);
  const { amount } = await core.getOwnOrder(userId, orderId);
  const { headers, body } = provider.signedEvent({ type: 'payment.succeeded', orderId, amount });
  return api.request('/webhooks/payments/fake', { method: 'POST', headers, body });
});
const auth = createMemberAuth({
  ...{ db, serviceOrigin, secret: randomBytes(32).toString('hex') },
  // メールの代わりに、この画面に出す。
  sendCode: ({ email, code }) => {
    console.log(`ログインの番号 ${code} (${email})`);
    return Promise.resolve();
  },
});
const api = createApp({ core, auth, serviceOrigin });
service.route('/', api);

const games = new Hono();
games.get('/', async (c) =>
  c.html((await text('examples/gacha-game/index.html')).replace('YOUR_GAME_ID', game.id)),
);

const servers = [
  serve({ fetch: service.fetch, port: SERVICE_PORT, hostname: '127.0.0.1' }),
  serve({ fetch: games.fetch, port: GAME_PORT, hostname: '127.0.0.1' }),
];
console.log(
  [
    `購入画面       ${serviceOrigin}`,
    `ゲームのサイト ${gameOrigin}`,
    `AIに貼る説明   ${serviceOrigin}/v1/games/${game.id}/guide.md`,
    `ゲームのID     ${game.id}`,
    `提供割合       ${serviceOrigin}/games/${game.id}/odds`,
    `決済           ${stripe ? 'Stripe のテスト環境' : '疑似(お金は動かない)'}`,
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

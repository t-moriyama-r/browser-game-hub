import { readFile } from 'node:fs/promises';
import { Hono } from 'hono';
import { html } from 'hono/html';
import { protectScreen } from '@game-api/api';
import { pageLanguage, SDK_PATH, type Lang } from '@game-api/contracts';
import type { WindowConfig } from './stage.ts';

export type { WindowConfig } from './stage.ts';

/** このページで動かしてよいものの一覧。カードの入力欄に要る、Stripe の住所だけを足している。 */
const POLICY = [
  "default-src 'none'",
  "script-src 'self' https://js.stripe.com https://*.js.stripe.com",
  "style-src 'self'",
  "img-src 'self' data: https://*.stripe.com",
  "connect-src 'self' https://api.stripe.com https://checkout.stripe.com",
  'frame-src https://js.stripe.com https://*.js.stripe.com https://hooks.stripe.com https://checkout.stripe.com',
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

const JAVASCRIPT = { 'content-type': 'text/javascript; charset=utf-8' };

export const stylesheet = () => readFile(new URL('style.css', import.meta.url), 'utf8');

/**
 * 購入画面のページと、ゲームが読み込む SDK。script と sdk は、それぞれの browser.ts をまとめたもの。
 * Cross-Origin-Opener-Policy は付けない。付けると、開いたゲームとの通信が切れる。
 */
export function windowPages({
  config,
  script,
  sdk,
}: {
  config: WindowConfig;
  script: string;
  sdk: string;
}) {
  const app = new Hono();
  app.get(SDK_PATH, (c) =>
    c.body(sdk, 200, {
      ...JAVASCRIPT,
      'cache-control': 'public, max-age=300',
      // 他サイトの部品を絞る設定(Cross-Origin-Embedder-Policy)のゲームでも、読み込めるようにする。
      'cross-origin-resource-policy': 'cross-origin',
      'x-content-type-options': 'nosniff',
    }),
  );
  app.use('/pay/*', protectScreen);
  const page = (lang: Lang) =>
    html`<!doctype html>
      <html lang="${lang}" data-config="${JSON.stringify(config)}">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width" />
          <title>${config.serviceName[lang]}</title>
          <link rel="stylesheet" href="/pay/style.css" />
        </head>
        <body>
          <header>${config.serviceName[lang]}</header>
          <main></main>
          <script src="/pay/window.js"></script>
        </body>
      </html>`;
  for (const path of ['/pay', '/pay/google', '/pay/signed-in']) {
    app.get(path, (c) => {
      c.header('content-security-policy', POLICY);
      c.header('cache-control', 'no-store');
      return c.html(page(pageLanguage(c.req.raw.headers)));
    });
  }
  app.get('/pay/window.js', (c) => c.body(script, 200, JAVASCRIPT));
  app.get('/pay/style.css', async (c) =>
    c.body(await stylesheet(), 200, { 'content-type': 'text/css; charset=utf-8' }),
  );
  return app;
}

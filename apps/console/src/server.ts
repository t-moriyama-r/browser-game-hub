import { readFile } from 'node:fs/promises';
import { Hono } from 'hono';
import { html } from 'hono/html';
import { protectScreen } from '@game-api/api';
import type { WindowConfig } from '@game-api/window';

/** 自分のサーバーと、振込先の入力欄を出す Stripe のもの以外は、何も動かさず、どこにも送らない。 */
const POLICY = [
  "default-src 'none'",
  "script-src 'self' https://connect-js.stripe.com https://js.stripe.com",
  'frame-src https://connect-js.stripe.com https://js.stripe.com',
  // Stripe の部品が足す、空の style だけを許す。
  "style-src 'self' 'sha256-0hAheEzaMe6uXIKV4EehS9pu1am1lj/KnnzrOYqckXk='",
  "img-src 'self' data: https://*.stripe.com",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

/** 開発者の管理画面のページ。script は browser.ts をまとめたもの。 */
export function consolePages({ config, script }: { config: WindowConfig; script: string }) {
  const app = new Hono();
  app.use('/console/*', protectScreen);
  app.get('/console', (c) => {
    c.header('content-security-policy', POLICY);
    c.header('cache-control', 'no-store');
    return c.html(
      html`<!doctype html>
        <html lang="ja" data-config="${JSON.stringify(config)}">
          <head>
            <meta charset="utf-8" />
            <meta name="viewport" content="width=device-width" />
            <title>${config.serviceName}の管理画面</title>
            <link rel="stylesheet" href="/console/style.css" />
          </head>
          <body>
            <main></main>
            <script src="/console/console.js"></script>
          </body>
        </html>`,
    );
  });
  app.get('/console/console.js', (c) =>
    c.body(script, 200, { 'content-type': 'text/javascript; charset=utf-8' }),
  );
  app.get('/console/style.css', async (c) =>
    c.body(await readFile(new URL('style.css', import.meta.url), 'utf8'), 200, {
      'content-type': 'text/css; charset=utf-8',
    }),
  );
  return app;
}

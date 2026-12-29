import { readFile } from 'node:fs/promises';
import { Hono } from 'hono';
import { html } from 'hono/html';
import { protectScreen } from '@game-api/api';
import { pageLanguage, type Lang } from '@game-api/contracts';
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

/** カードも振込先も扱わないので、自分のサーバーのほかは何も要らない。 */
const ACCOUNT_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

const JAVASCRIPT = { 'content-type': 'text/javascript; charset=utf-8' };

/** ログインして使う、1つのスクリプトだけのページ。 */
const shell = (title: string, script: string, config: WindowConfig, lang: Lang = 'ja') =>
  html`<!doctype html>
    <html lang="${lang}" data-config="${JSON.stringify(config)}">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width" />
        <title>${title}</title>
        <link rel="stylesheet" href="/console/style.css" />
      </head>
      <body>
        <main></main>
        <script src="${script}"></script>
      </body>
    </html>`;

/** 開発者の管理画面のページ。script は browser.ts をまとめたもの。 */
export function consolePages({ config, script }: { config: WindowConfig; script: string }) {
  const app = new Hono();
  app.use('/console/*', protectScreen);
  app.get('/console', (c) => {
    c.header('content-security-policy', POLICY);
    c.header('cache-control', 'no-store');
    return c.html(shell(`${config.serviceName.ja}の管理画面`, '/console/console.js', config));
  });
  app.get('/console/console.js', (c) => c.body(script, 200, JAVASCRIPT));
  app.get('/console/style.css', async (c) =>
    c.body(await readFile(new URL('style.css', import.meta.url), 'utf8'), 200, {
      'content-type': 'text/css; charset=utf-8',
    }),
  );
  return app;
}

/** 買った人のマイページ。script は account-browser.ts をまとめたもの。見た目は管理画面と同じものを使う。 */
export function accountPages({ config, script }: { config: WindowConfig; script: string }) {
  const app = new Hono();
  app.use('/account/*', protectScreen);
  app.get('/account', (c) => {
    c.header('content-security-policy', ACCOUNT_POLICY);
    c.header('cache-control', 'no-store');
    const lang = pageLanguage(c.req.raw.headers);
    const { ja, en } = config.serviceName;
    const title = { ja: `${ja}のマイページ`, en: `Your ${en} account` }[lang];
    return c.html(shell(title, '/account/account.js', config, lang));
  });
  app.get('/account/account.js', (c) => c.body(script, 200, JAVASCRIPT));
  return app;
}

import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { html } from 'hono/html';
import { protectScreen, serveParts, versionedPart, type Part } from '@game-api/api';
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
  // ログインのボタンのロゴ。
  'img-src data:',
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

const stylesheet = readFileSync(new URL('style.css', import.meta.url), 'utf8');

/** 管理画面とマイページが読み込むファイル。見た目は、2つで同じものを使う。 */
export const consoleParts = (script: string) => ({
  script: versionedPart('console', 'console.js', script),
  style: versionedPart('console', 'style.css', stylesheet),
});
export const accountParts = (script: string) => ({
  script: versionedPart('account', 'account.js', script),
  style: versionedPart('console', 'style.css', stylesheet),
});

/** ログインして使う、1つのスクリプトだけのページ。 */
const shell = (
  title: string,
  { script, style }: { script: Part; style: Part },
  config: WindowConfig,
  lang: Lang = 'ja',
) =>
  html`<!doctype html>
    <html lang="${lang}" data-config="${JSON.stringify(config)}">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width" />
        <title>${title}</title>
        <link rel="stylesheet" href="${style.path}" />
      </head>
      <body>
        <main></main>
        <script src="${script.path}"></script>
      </body>
    </html>`;

/** 開発者の管理画面のページ。script は browser.ts をまとめたもの。 */
export function consolePages({ config, script }: { config: WindowConfig; script: string }) {
  const app = new Hono();
  app.use('/console/*', protectScreen);
  const parts = consoleParts(script);
  serveParts(app, Object.values(parts));
  app.get('/console', (c) => {
    c.header('content-security-policy', POLICY);
    c.header('cache-control', 'no-store');
    return c.html(shell(`${config.serviceName.ja}の管理画面`, parts, config));
  });
  return app;
}

/** 買った人のマイページ。script は account-browser.ts をまとめたもの。見た目は管理画面と同じものを使う。 */
export function accountPages({ config, script }: { config: WindowConfig; script: string }) {
  const app = new Hono();
  app.use('/account/*', protectScreen);
  const parts = accountParts(script);
  // 見た目は、管理画面の側が出している。
  serveParts(app, [parts.script]);
  app.get('/account', (c) => {
    c.header('content-security-policy', ACCOUNT_POLICY);
    c.header('cache-control', 'no-store');
    const lang = pageLanguage(c.req.raw.headers);
    const { ja, en } = config.serviceName;
    const title = { ja: `${ja}のマイページ`, en: `Your ${en} account` }[lang];
    return c.html(shell(title, parts, config, lang));
  });
  return app;
}

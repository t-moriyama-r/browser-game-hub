import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { html } from 'hono/html';
import {
  FILE_TYPES,
  protectScreen,
  serveParts,
  sharedFor,
  versionedPart,
  type Part,
} from '@game-api/api';
import { pageLanguage, SDK_PATH, signInProviders, type Lang } from '@game-api/contracts';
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

/** Google Pay などの支払いの機能を使わせる相手。Android の Chrome は、自分のページも書かないと使わせない。 */
const PERMISSIONS = 'payment=(self "https://js.stripe.com" "https://checkout.stripe.com")';

const stylesheet = readFileSync(new URL('style.css', import.meta.url), 'utf8');

/** ゲームに組み込んだ1行が読み込む SDK。住所を変えられないので、短い間だけ控えさせる。 */
export const sdkPart = (body: string): Part => ({
  ...{ path: SDK_PATH, body },
  headers: {
    ...{ 'content-type': FILE_TYPES.js, 'cache-control': sharedFor(300) },
    // 他サイトの部品を絞る設定(Cross-Origin-Embedder-Policy)のゲームでも、読み込めるようにする。
    'cross-origin-resource-policy': 'cross-origin',
    'x-content-type-options': 'nosniff',
  },
});

/** 購入画面が読み込むファイル。 */
export const windowParts = (script: string) => ({
  script: versionedPart('pay', 'window.js', script),
  style: versionedPart('pay', 'style.css', stylesheet),
});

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
  /** SDK には日付が入るので、配るときに組み立てる。 */
  sdk: () => string | Promise<string>;
}) {
  const app = new Hono();
  let ready = { script: '', part: sdkPart('') };
  app.get(SDK_PATH, async (c) => {
    const script = await sdk();
    if (ready.script !== script) ready = { script, part: sdkPart(script) };
    return c.body(ready.part.body, 200, ready.part.headers);
  });
  app.use('/pay/*', protectScreen);
  const parts = windowParts(script);
  serveParts(app, Object.values(parts));
  const page = (lang: Lang) =>
    html`<!doctype html>
      <html lang="${lang}" data-config="${JSON.stringify(config)}">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width" />
          <title>${config.serviceName[lang]}</title>
          <link rel="stylesheet" href="${parts.style.path}" />
        </head>
        <body>
          <header>${config.serviceName[lang]}</header>
          <main></main>
          <script src="${parts.script.path}"></script>
        </body>
      </html>`;
  for (const path of [
    '/pay',
    ...signInProviders.map((provider) => `/pay/${provider}`),
    '/pay/signed-in',
  ]) {
    app.get(path, (c) => {
      c.header('content-security-policy', POLICY);
      c.header('permissions-policy', PERMISSIONS);
      c.header('cache-control', 'no-store');
      return c.html(page(pageLanguage(c.req.raw.headers)));
    });
  }
  return app;
}

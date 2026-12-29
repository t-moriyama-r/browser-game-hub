import { createHash } from 'node:crypto';
import type { Hono } from 'hono';
import { SHARED_FOREVER } from './caching.ts';

/** だれが開いても同じファイル。サーバーが答えるほかに、このまま別の置き場所からも配れる。 */
export interface Part {
  path: string;
  body: string;
  headers: Record<string, string>;
}

export const FILE_TYPES = {
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
} as const;

/** 中身から決まる版を、住所に入れる。中身が同じなら、どこで作っても同じ住所になり、いつまでも控えられる。 */
export function versionedPart(folder: string, name: string, body: string): Part {
  const version = createHash('sha256').update(body).digest('hex').slice(0, 16);
  return {
    ...{ path: `/${folder}/${version}/${name}`, body },
    headers: {
      'content-type': name.endsWith('.css') ? FILE_TYPES.css : FILE_TYPES.js,
      'cache-control': SHARED_FOREVER,
      'x-content-type-options': 'nosniff',
    },
  };
}

/** 版を入れたファイルを、このサーバーからも出す。 */
export function serveParts(app: Hono, parts: Part[]): void {
  for (const { path, body, headers } of parts) {
    app.get(path, (c) => c.body(body, 200, headers));
    // 版を上げている途中は、新しいページの続きが、前の版のサーバーに届くことがある。いまのもので答え、控えさせない。
    app.get(path.replace(/^(\/[^/]+)\/[^/]+/, '$1/:version'), (c) =>
      c.body(body, 200, { ...headers, 'cache-control': 'no-store' }),
    );
  }
}

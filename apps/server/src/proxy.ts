import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { MiddlewareHandler } from 'hono';
import type { Settings } from './settings.ts';

/** プロキシが付ける合言葉のヘッダー。 */
export const PROXY_SECRET_HEADER = 'x-proxy-secret';

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * 前に置いたプロキシを通った依頼だけを受ける。サーバーへ直接つながれると、接続元と国を好きに書かれてしまう。
 */
export function requireProxy({ secret }: Settings['proxy']): MiddlewareHandler {
  const expected = digest(secret);
  return async (c, next) => {
    const given = c.req.header(PROXY_SECRET_HEADER) ?? '';
    if (!timingSafeEqual(digest(given), expected)) return c.text('Forbidden', 403);
    await next();
  };
}

/** 接続元。中継を重ねて書くヘッダーでは、いちばん近いプロキシが書いた、最後の1つだけを使う。 */
export const clientIpFrom = (
  { ipHeader }: Settings['proxy'],
  warn: (message: string) => void = console.error,
) => {
  let isWarned = false;
  return (request: Request): string | null => {
    const last = request.headers.get(ipHeader)?.split(',').at(-1)?.trim() ?? '';
    // 番号(ポート)まで書くプロキシもある。
    const ip = /^\[?([^\]]+?)\]?(?::\d+)?$/.exec(isIP(last) ? '' : last)?.[1] ?? last;
    if (isIP(ip)) return ip;
    // 読めないと、接続元ごとの回数の上限が黙って効かなくなる。
    if (!isWarned)
      warn('接続元を読めません。CLIENT_IP_HEADER と、プロキシの設定を確かめてください');
    isWarned = true;
    return null;
  };
};

/** 分からない国(XX)や、国を隠す通信(T1)は、分からないものとして売らない。 */
export const countryFrom =
  ({ countryHeader }: Settings['proxy']) =>
  (request: Request): string | null => {
    const country = request.headers.get(countryHeader)?.trim() ?? '';
    return /^[A-Z]{2}$/.test(country) && country !== 'XX' ? country : null;
  };

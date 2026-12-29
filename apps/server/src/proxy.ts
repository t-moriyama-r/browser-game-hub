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

/**
 * 開かれた住所を、プロキシが書いたヘッダーから元に戻す。
 * CloudFront の後ろの Lambda のように、Host が置き場所の住所でないと届かない所で使う。requireProxy のあとに置く。
 */
export function restoreHost({ hostHeader }: Settings['proxy']): MiddlewareHandler {
  return async (c, next) => {
    const host = hostHeader === null ? undefined : c.req.header(hostHeader);
    // 形は合っていても、999.999.999.999 のように住所として読めないものがある。
    if (
      host !== undefined &&
      /^[a-z0-9.-]+(:\d{1,5})?$/i.test(host) &&
      URL.canParse(`https://${host}`)
    ) {
      const { pathname, search } = new URL(c.req.url);
      c.req.raw = new Request(`https://${host}${pathname}${search}`, c.req.raw);
    }
    await next();
  };
}

/** CloudFront が接続元を書くヘッダー。いつも終わりに番号(ポート)が付き、IPv6 でも [ ] で囲まない。 */
const CLOUDFRONT_ADDRESS = 'cloudfront-viewer-address';

const groupsIn = (part: string) => (part === '' ? [] : part.split(':'));

/**
 * IPv6 では、1つの回線が先頭の64ビットの下の住所をすべて使える。同じ回線を1つの接続元として扱う。
 * IPv4 を IPv6 の形で書いたものは、IPv4 に戻す。
 */
function lineOf(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  // 省いた書き方や大文字の違いを、URL の決まりでそろえる。%eth0 のような後ろの名前は読めないので外す。
  const { hostname } = new URL(`http://[${ip.replace(/%.*$/, '')}]`);
  const [head = '', tail] = hostname.slice(1, -1).split('::');
  const [front, back] = [groupsIn(head), groupsIn(tail ?? '')];
  const groups = [...front, ...Array<string>(8 - front.length - back.length).fill('0'), ...back];
  if (groups.slice(0, 6).join(':') === '0:0:0:0:0:ffff') {
    const bytes = groups.slice(6).flatMap((group) => {
      const value = parseInt(group, 16);
      return [value >> 8, value & 255];
    });
    return bytes.join('.');
  }
  return `${groups.slice(0, 4).join(':')}::/64`;
}

/** 接続元。中継を重ねて書くヘッダーでは、いちばん近いプロキシが書いた、最後の1つだけを使う。 */
export const clientIpFrom = (
  { ipHeader }: Settings['proxy'],
  warn: (message: string) => void = console.error,
) => {
  let isWarned = false;
  return (request: Request): string | null => {
    let last = request.headers.get(ipHeader)?.split(',').at(-1)?.trim() ?? '';
    // 「2001:db8::1:4321」は、番号が付いたままでも IPv6 として読めてしまう。つなぐたびに別の人に見え、回数の上限が効かなくなる。
    if (ipHeader === CLOUDFRONT_ADDRESS) last = last.slice(0, Math.max(last.lastIndexOf(':'), 0));
    // 番号(ポート)まで書くプロキシもある。
    const ip = /^\[?([^\]]+?)\]?(?::\d+)?$/.exec(isIP(last) ? '' : last)?.[1] ?? last;
    if (isIP(ip)) return lineOf(ip);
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

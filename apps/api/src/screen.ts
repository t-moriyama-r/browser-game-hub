import type { MiddlewareHandler } from 'hono';

/**
 * ログインした人が使う画面と、その API に必ず付ける。
 * ほかのサイトに埋め込まれると、上に別の絵を重ねて、買うボタンを押させることができてしまう。
 * ページが自分で決めた CSP があれば、そこに足す。
 */
export const protectScreen: MiddlewareHandler = async (c, next) => {
  await next();
  const own = c.res.headers.get('content-security-policy');
  if (!own?.includes('frame-ancestors')) {
    c.header('content-security-policy', [own, "frame-ancestors 'none'"].filter(Boolean).join('; '));
  }
  c.header('x-frame-options', 'DENY');
  c.header('x-content-type-options', 'nosniff');
  c.header('referrer-policy', 'strict-origin-when-cross-origin');
};

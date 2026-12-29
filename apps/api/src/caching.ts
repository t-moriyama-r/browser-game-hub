import type { MiddlewareHandler } from 'hono';

/**
 * 全員に同じ答えに付ける。前に置いた配信網とブラウザが、しばらく作り直さずに返せる。
 * サーバーが止まっている間も、前の答えで、ゲームを動かし続けられる。
 */
export const sharedFor = (seconds: number) =>
  `public, max-age=${seconds}, stale-while-revalidate=${seconds}, stale-if-error=86400`;

/** 配信網には長く、ブラウザには短く控えさせる。急いで直すときは、配信網の分だけを消せば済む。 */
export const sharedLonger = ({ browser, cdn }: { browser: number; cdn: number }) =>
  `${sharedFor(browser)}, s-maxage=${cdn}`;

/** 中身を変えたら住所も変わるもの。 */
export const SHARED_FOREVER = 'public, max-age=31536000, immutable';

/**
 * 控えてよいと書いたもののほかは、どこにも控えさせない。
 * 書いていない答えを、自分の決まりで控える配信網がある。会員の持ち物が、ほかの人に見えてしまう。
 */
export const shareOnlyMarked: MiddlewareHandler = async (c, next) => {
  await next();
  const isMarked = c.res.headers.get('cache-control')?.startsWith('public') ?? false;
  if (isMarked && c.res.ok && !c.res.headers.has('set-cookie')) return;
  c.header('cache-control', 'no-store');
};

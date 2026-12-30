export { signLink, signedLink } from './links.ts';

/** 置くときに、運営の画面の住所と入れ替える。署名を持って戻る先は、ここで決め、開く側からは変えられない。 */
export const SERVICE_ORIGIN_MARK = '__SERVICE_ORIGIN__';

/** 承認の画面に付けるヘッダー。どこにも通信させず、ほかの画面にも埋め込ませない。 */
export const APPROVE_HEADERS = {
  'content-security-policy': [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

const HTML = `<!doctype html>
<html lang="ja">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width" />
    <meta name="robots" content="noindex" />
    <title>振込の承認</title>
    <link rel="stylesheet" href="/style.css" />
  </head>
  <body>
    <main data-service="${SERVICE_ORIGIN_MARK}"></main>
    <script src="/approve.js"></script>
  </body>
</html>
`;

/** 承認の画面のファイル。住所ごとの違いは、index.html の1か所だけ。 */
export const approveFiles = (script: string, style: string) => ({
  'index.html': { type: 'text/html; charset=utf-8', body: HTML },
  'approve.js': { type: 'text/javascript; charset=utf-8', body: script },
  'style.css': { type: 'text/css; charset=utf-8', body: style },
});

export const withServiceOrigin = (html: string, serviceOrigin: string) =>
  html.replaceAll(SERVICE_ORIGIN_MARK, serviceOrigin);

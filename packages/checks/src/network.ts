import type { RunRequest } from './runner.ts';

/** 部品の配布に広く使われていて、送った内容を受け取らない所。ゲームのサイトのほかは、ここだけを読ませる。 */
const LIBRARY_HOSTS = new Set([
  ...['cdn.jsdelivr.net', 'unpkg.com', 'cdnjs.cloudflare.com', 'esm.sh', 'code.jquery.com'],
  ...['ajax.googleapis.com', 'fonts.googleapis.com', 'fonts.gstatic.com'],
  ...['cdn.babylonjs.com', 'pixijs.download', 'cdn.tailwindcss.com', 'cdn.skypack.dev'],
  ...['ga.jspm.io', 'use.fontawesome.com'],
]);

/** 広告、訪れた人の計測、エラーの記録。つながらなくても、品の動きには関係がない。 */
const SIDE_HOSTS = [
  ...['google-analytics.com', 'googletagmanager.com', 'googlesyndication.com', 'doubleclick.net'],
  ...['googleadservices.com', 'googletagservices.com', 'cloudflareinsights.com', 'clarity.ms'],
  ...['analytics.google.com', 'connect.facebook.net', 'hotjar.com', 'hotjar.io', 'mixpanel.com'],
  ...['amplitude.com', 'segment.com', 'segment.io', 'sentry.io', 'sentry-cdn.com'],
  ...['plausible.io', 'umami.is', 'usefathom.com', 'goatcounter.com'],
];

/** ignore への返事。スクリプトとしても JSON としても読めて、何もしない。 */
export const NOTHING = '{}';

export type Decision = 'sdk' | 'fetch' | 'ignore' | 'refuse';

/**
 * ゲームが頼んできた通信を、どうするか。読むだけの頼みを、ゲームのサイトと部品の配布元にだけ許す。
 * ignore は、外へは出さずに、空の返事をする。断ると、返事を待つゲームが、本物の画面では出ないエラーを出す。
 */
export function decide(
  { method, url: asked }: { method: string; url: string },
  { url, sdkUrls }: Pick<RunRequest, 'url' | 'sdkUrls'>,
): Decision {
  if (!URL.canParse(asked)) return 'refuse';
  if (isAside(asked)) return 'ignore';
  if (method !== 'GET') return 'refuse';
  if (sdkUrls.includes(asked)) return 'sdk';
  const { origin, protocol, hostname, port } = new URL(asked);
  if (origin === new URL(url).origin) return 'fetch';
  return protocol === 'https:' && port === '' && LIBRARY_HOSTS.has(hostname) ? 'fetch' : 'refuse';
}

const isAside = (asked: string) => {
  const { hostname } = new URL(asked);
  return SIDE_HOSTS.some((host) => hostname === host || hostname.endsWith(`.${host}`));
};

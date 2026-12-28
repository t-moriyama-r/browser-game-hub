import type { RunRequest } from './runner.ts';

/** 部品の配布に広く使われていて、送った内容を受け取らない所。ゲームのサイトのほかは、ここだけを読ませる。 */
const LIBRARY_HOSTS = new Set([
  ...['cdn.jsdelivr.net', 'unpkg.com', 'cdnjs.cloudflare.com', 'esm.sh', 'code.jquery.com'],
  ...['ajax.googleapis.com', 'fonts.googleapis.com', 'fonts.gstatic.com'],
  ...['cdn.babylonjs.com', 'pixijs.download', 'cdn.tailwindcss.com', 'cdn.skypack.dev'],
  ...['ga.jspm.io', 'use.fontawesome.com'],
]);

/** 広告と、訪れた人を数えるもの。読めなくても、品の動きには関係がない。 */
const SIDE_HOSTS = [
  ...['google-analytics.com', 'googletagmanager.com', 'googlesyndication.com', 'doubleclick.net'],
  ...['cloudflareinsights.com', 'clarity.ms'],
];

export type Decision = 'sdk' | 'fetch' | 'refuse';

/** ゲームが頼んできた通信を、どうするか。読むだけの頼みを、ゲームのサイトと部品の配布元にだけ許す。 */
export function decide(
  { method, url: asked }: { method: string; url: string },
  { url, sdkUrl }: Pick<RunRequest, 'url' | 'sdkUrl'>,
): Decision {
  if (method !== 'GET' || !URL.canParse(asked)) return 'refuse';
  if (asked === sdkUrl) return 'sdk';
  const { origin, protocol, hostname, port } = new URL(asked);
  if (origin === new URL(url).origin) return 'fetch';
  return protocol === 'https:' && port === '' && LIBRARY_HOSTS.has(hostname) ? 'fetch' : 'refuse';
}

/** 断ったせいで、ゲームが本当の動きをしなかったかもしれないか。 */
export function mayMatter(asked: string): boolean {
  if (!URL.canParse(asked)) return false;
  const { hostname } = new URL(asked);
  return !SIDE_HOSTS.some((host) => hostname === host || hostname.endsWith(`.${host}`));
}

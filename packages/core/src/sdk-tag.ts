import { scriptTags } from '@game-api/checks';
import { PLAN_ID, SDK_PATH } from '@game-api/contracts';
import type { CoreContext } from './context.ts';

/** ゲームが SDK を読み込んでよい住所。最初の1つが、いま案内しているもの。 */
export const sdkUrlsOf = ({
  issuer,
  formerOrigins,
}: Pick<CoreContext, 'issuer' | 'formerOrigins'>): [string, ...string[]] => [
  `${issuer}${SDK_PATH}`,
  ...formerOrigins.map((origin) => `${origin}${SDK_PATH}`),
];

/** HTML に書いてある、売る内容。なければ null。 */
export function planTextOf(html: string): string | null {
  for (const { attributes, bodyStart } of scriptTags(html)) {
    if (attributes.get('id') !== PLAN_ID) continue;
    const length = html.slice(bodyStart).search(/<\/script/i);
    return length < 0 ? null : html.slice(bodyStart, bodyStart + length);
  }
  return null;
}

/** HTML に、このゲームの SDK を読み込む行だけがあるか。1つのページで動くゲームは1つなので、ほかのゲームの行があれば使わない。 */
export function sdkTagProblem(
  html: string,
  sdkUrls: string[],
  gameId: string,
): 'no_tag' | 'other_game' | null {
  const found = new Set<string>();
  for (const { attributes } of scriptTags(html)) {
    const game = attributes.get('data-game');
    if (game && sdkUrls.includes(attributes.get('src') ?? '')) found.add(game);
  }
  if (!found.has(gameId)) return 'no_tag';
  return found.size > 1 ? 'other_game' : null;
}

export const hasSdkTag = (html: string, sdkUrls: string[], gameId: string): boolean =>
  sdkTagProblem(html, sdkUrls, gameId) === null;

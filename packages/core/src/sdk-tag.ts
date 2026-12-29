import { scriptTags } from '@game-api/checks';
import { SDK_PATH } from '@game-api/sdk/service';
import type { CoreContext } from './context.ts';

/** ゲームが SDK を読み込んでよい住所。最初の1つが、いま案内しているもの。 */
export const sdkUrlsOf = ({
  issuer,
  formerOrigins,
}: Pick<CoreContext, 'issuer' | 'formerOrigins'>): [string, ...string[]] => [
  `${issuer}${SDK_PATH}`,
  ...formerOrigins.map((origin) => `${origin}${SDK_PATH}`),
];

/** HTML に、このゲームの SDK を読み込む行があるか。 */
export function hasSdkTag(html: string, sdkUrls: string[], gameId: string): boolean {
  for (const { attributes } of scriptTags(html)) {
    if (sdkUrls.includes(attributes.get('src') ?? '') && attributes.get('data-game') === gameId)
      return true;
  }
  return false;
}

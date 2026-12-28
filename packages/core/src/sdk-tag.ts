import { scriptTags } from '@game-api/checks';

/** HTML に、このゲームの SDK を読み込む行があるか。 */
export function hasSdkTag(html: string, sdkUrl: string, gameId: string): boolean {
  for (const { attributes } of scriptTags(html)) {
    if (attributes.get('src') === sdkUrl && attributes.get('data-game') === gameId) return true;
  }
  return false;
}

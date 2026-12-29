/** <script src="https://(サービス)/v1/sdk.js" data-game="(ゲームのID)"></script> で読み込む形。window に SDK_GLOBAL の名前で入る。 */
import { createSdk } from './index.ts';
import { readSettings, SETTINGS_PLACE } from './proof.ts';
import { SDK_GLOBAL } from './service.ts';

const { src, dataset } = document.currentScript as HTMLScriptElement;
const sdk = createSdk({
  ...{ serviceOrigin: new URL(src).origin, gameId: dataset.game ?? '', window },
  settings: readSettings(SETTINGS_PLACE),
});
// 2回読み込まれても、あとの分は使わない。
Reflect.defineProperty(window, SDK_GLOBAL, { value: Object.freeze(sdk), enumerable: true });

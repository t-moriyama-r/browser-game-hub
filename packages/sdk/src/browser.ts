/** <script src="https://(サービス)/v1/sdk.js" data-game="(ゲームのID)"></script> で読み込む形。window に SDK_GLOBAL の名前で入る。 */
import { createSdk } from './index.ts';
import { SDK_GLOBAL } from './service.ts';

const { src, dataset } = document.currentScript as HTMLScriptElement;
Object.assign(window, {
  [SDK_GLOBAL]: createSdk({
    ...{ serviceOrigin: new URL(src).origin, gameId: dataset.game ?? '', window },
  }),
});

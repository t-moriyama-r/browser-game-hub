/** <script src="https://(ハブ)/sdk.js" data-game="(ゲームのID)"></script> で読み込む形。window.hub が使えるようになる。 */
import { createHub, type Hub } from './index.ts';

declare global {
  interface Window {
    hub: Hub;
  }
}

const { src, dataset } = document.currentScript as HTMLScriptElement;
window.hub = createHub({
  ...{ hubOrigin: new URL(src).origin, gameId: dataset.game ?? '', window },
});

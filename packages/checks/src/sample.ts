import type { FetchFile, GameFiles } from './files.ts';
import { tryAgain } from './inspect.ts';
import type { CheckedProduct, Steps } from './reviewer.ts';
import type { Camera } from './pictures.ts';
import type { Runner } from './runner.ts';

/** 見本のゲームの住所。つながらない名前なので、ほかのサイトを読むことはない。 */
export const SAMPLE_URL = 'https://sample.invalid/';

const PRODUCTS: CheckedProduct[] = [
  {
    ...{ id: 'sample-stage', name: 'ステージ', kind: 'grant', hint: null, effect: null },
    items: [{ id: 'sample-stage', name: 'ステージ', count: 1 }],
  },
  {
    ...{ id: 'sample-gacha', name: 'ガチャ', kind: 'gacha', hint: null, effect: null },
    items: [{ id: 'sample-prize', name: '景品', count: 1 }],
  },
];

/** 見本の商品の ID。 */
export const SAMPLE_IDS = PRODUCTS.map(({ id }) => id);

const pageFor = (sdkUrl: string) => `<!doctype html><html lang="ja"><head><meta charset="utf-8">
<script src="${sdkUrl}" data-game="sample"></script></head><body>
<p id="stage"></p><p id="prize"></p><button id="buy">買う</button><button id="draw">引く</button>
<script>
const show = (items) => {
  const has = (id) => items.some((item) => item.id === id);
  document.getElementById('stage').textContent = has('sample-stage') ? 'ステージで遊べます' : 'ステージはありません';
  document.getElementById('prize').textContent = has('sample-prize') ? '景品を持っています' : '景品はありません';
};
document.getElementById('buy').onclick = async () => { if (await gameShop.buy('sample-stage')) show(await gameShop.items()); };
document.getElementById('draw').onclick = async () => { await gameShop.gacha('sample-gacha'); show(await gameShop.items()); };
show([]);
gameShop.items().then(show);
</script></body></html>`;

/**
 * 決まって動く小さなゲームを動かす。動かなければ、壊れているのは他人のゲームではなく、こちらの仕組み。
 * ファイルはこの中にあり、外のサイトは読まない。
 */
export async function trySample(
  runner: Runner,
  sdkUrls: string[],
  camera?: Camera,
): Promise<boolean> {
  const page = pageFor(sdkUrls[0] ?? SAMPLE_URL);
  const fetchFile: FetchFile = (url) =>
    Promise.resolve(
      url === SAMPLE_URL
        ? { body: new TextEncoder().encode(page), contentType: 'text/html; charset=utf-8' }
        : null,
    );
  const files: GameFiles = {
    ...{ hash: '', urls: [SAMPLE_URL], isBare: false, code: [] },
    ...{ addressesReviewer: false, isTooLarge: false },
  };
  const steps = new Map<string, Steps>(PRODUCTS.map(({ id }) => [id, { open: [], use: [] }]));
  try {
    const { tried } = await tryAgain(
      { runner, fetchFile, ...(camera && { camera }) },
      {
        ...{ url: SAMPLE_URL, sdkUrls, files, steps, before: new Map() },
        ...{ products: PRODUCTS, known: PRODUCTS.map(({ id }) => id) },
      },
    );
    const results = tried.flatMap((one) => one.results);
    return (
      results.length === PRODUCTS.length && results.every(({ verdict }) => verdict === 'works')
    );
  } catch {
    return false;
  }
}

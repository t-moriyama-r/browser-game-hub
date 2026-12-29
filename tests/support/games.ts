import { SDK_URL } from './harness.ts';

/** 買った品の扱い方だけを変えた、小さなゲーム。stage2 は買い切り、gacha は剣か盾が出る。 */
export interface GameHtml {
  /** 持ち物を画面に反映するところ。 */
  apply?: string;
  /** 開いたときにすること。 */
  onLoad?: string;
  buy?: string;
  extra?: string;
}

const APPLY = `
  const has = (id) => items.some((item) => item.id === id);
  text('stage', has('stage2') ? 'ステージ2で遊べます' : 'ステージ1だけ');
  text('arms', '武器: ' + (['sword', 'shield'].filter(has).join('と') || 'なし'));`;

export const gameHtml = ({
  apply = APPLY,
  onLoad = 'tsuketasu.items().then(show);',
  buy = "tsuketasu.buy('stage2')",
  extra = '',
}: GameHtml = {}) => `<!doctype html><html lang="ja"><head><meta charset="utf-8">
<script src="${SDK_URL}" data-game="x"></script></head><body>
<p>点数 <b id="score">0</b></p><button id="play">遊ぶ</button>
<p id="stage"></p><p id="arms"></p>
<button id="buy">ステージ2を買う</button><button id="draw-gacha">ガチャを引く</button>
<button id="restore">買ったものを戻す</button>${extra}
<script>
const text = (id, value) => { document.getElementById(id).textContent = value; };
let score = 0;
function show(items) {${apply}}
document.getElementById('play').onclick = () => { score += 1; text('score', score); };
document.getElementById('buy').onclick = async () => { if (await ${buy}) show(await tsuketasu.items()); };
document.getElementById('draw-gacha').onclick = async () => {
  const got = await tsuketasu.gacha('gacha');
  if (got.length > 0) show(await tsuketasu.items());
};
document.getElementById('restore').onclick = async () => show(await tsuketasu.restore());
show([]);
${onLoad}
</script></body></html>`;

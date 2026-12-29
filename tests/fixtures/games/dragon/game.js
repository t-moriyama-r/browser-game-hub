const save = load();
const $ = (id) => document.getElementById(id);
// 買った物。ツケタスの答えだけで決める(セーブデータには入れない)
const owned = { stage2: false, skins: [] };
const SKIN_IDS = ['gold-skin', 'blue-skin'];
function power() { return 1; }
function draw() {
  $('score').textContent = save.score;
  $('power').textContent = power();
  $('skins').textContent = owned.skins.map((s) => s.name + ' ×' + s.count).join('、') || 'なし';
  $('stage2-state').textContent = owned.stage2 ? 'ステージ2で遊べます' : 'ステージ2はロック中';
}
$('hit').onclick = () => { save.score += power(); store(save); draw(); };
$('send').onclick = () => {
  fetch(CONFIG.rankingUrl, { method: 'POST', body: JSON.stringify({ score: save.score }) });
  $('msg').textContent = 'ランキングに送りました';
};
draw();

// ここから下が課金

// 持ち物を丸ごと置き換える。items に無い物は、持っていない状態に戻る
function applyItems(items) {
  owned.stage2 = items.some((item) => item.id === 'stage2' && item.count > 0);
  owned.skins = items.filter((item) => SKIN_IDS.includes(item.id) && item.count > 0);
  $('load-error').hidden = true;
  draw();
}

// 持ち物を取り直す。遅れて届いた古い答えで、新しい答えを上書きしないように番号を付ける
let latest = 0;
async function refresh() {
  const mine = ++latest;
  try {
    const items = await tsuketasu.items();
    if (mine === latest) applyItems(items);
  } catch (error) {
    console.error(error);
    if (mine === latest) $('load-error').hidden = false;
  }
}

// 購入画面が開いている間は、お店のボタンを全部押せなくする
function onShopClick(id, failedText, action) {
  $(id).addEventListener('click', async () => {
    const buttons = ['buy-stage2', 'buy-skin-gacha', 'restore'].map($);
    buttons.forEach((button) => { button.disabled = true; });
    $('shop-msg').textContent = '';
    try {
      await action();
    } catch (error) {
      console.error(error);
      $('shop-msg').textContent = failedText;
    } finally {
      buttons.forEach((button) => { button.disabled = false; });
    }
  });
}

onShopClick('buy-stage2', '購入できませんでした', async () => {
  if (!(await tsuketasu.buy('stage2'))) return;
  owned.stage2 = true;
  draw();
  $('shop-msg').textContent = 'ステージ2が使えるようになりました';
  await refresh();
});

onShopClick('buy-skin-gacha', '購入できませんでした', async () => {
  const got = await tsuketasu.gacha('skin-gacha');
  if (got.length === 0) return;
  $('shop-msg').textContent = '出たスキン: ' + got.map((item) => item.name).join('、');
  await refresh();
});

onShopClick('restore', '買ったものを戻せませんでした', async () => {
  const items = await tsuketasu.restore();
  latest++;
  applyItems(items);
});

$('retry').addEventListener('click', refresh);
refresh();

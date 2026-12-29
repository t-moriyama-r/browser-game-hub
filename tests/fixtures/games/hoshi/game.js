// ほしひろい。進み具合はブラウザに保存する
const places = [
  { id: 'nohara', name: 'のはら', gain: 1, free: true },
  { id: 'umi', name: 'うみ', gain: 5, free: false },
];
const hats = [
  { id: 'none', name: 'なし', free: true },
  { id: 'aka', name: 'あかいぼうし', free: false },
  { id: 'kin', name: 'きんのぼうし', free: false },
];
const save = JSON.parse(localStorage.getItem('hoshi') || '{"stars":0,"place":"nohara","hat":"none"}');
const $ = (id) => document.getElementById(id);
const store = () => localStorage.setItem('hoshi', JSON.stringify(save));

// 有料の物を持っているかどうかは、課金のサービスの答えだけで決める。ブラウザには保存しない
let owned = new Map(); // ID → 個数
if ('opened' in save) { delete save.opened; store(); } // 前の版が保存していた「開放した物」の記録を消す
const isOpen = (thing) => thing.free || owned.has(thing.id);
// 選んでいる物。有料の物は、持っていると確かめられるまで無料の物として扱う
const current = (list, kind) => list.find((t) => t.id === save[kind] && isOpen(t)) || list.find((t) => t.free);

function draw() {
  $('stars').textContent = save.stars;
  $('place').textContent = current(places, 'place').name;
  $('hat').textContent = current(hats, 'hat').name;
  $('places').replaceChildren(...places.map((p) => choice(p, 'place')));
  $('hats').replaceChildren(...hats.map((h) => choice(h, 'hat')));
}
function choice(thing, kind) {
  const b = document.createElement('button');
  const count = owned.get(thing.id) || 0;
  b.textContent = !isOpen(thing) ? `${thing.name} まだ使えません` : count > 1 ? `${thing.name} ${count}こ` : thing.name;
  b.disabled = !isOpen(thing);
  b.onclick = () => { save[kind] = thing.id; store(); draw(); };
  return b;
}
$('pick').onclick = () => { save.stars += current(places, 'place').gain; store(); draw(); };
draw();

// ---- 課金(支払い・価格・割合・抽選・購入の記録は、すべて課金のサービスがする) ----
let ready = false; // 起動したときの持ち物の読み込みが終わったか
let busy = false; // 購入画面を開いているか
const say = (text) => { $('msg').textContent = text; };

function drawShop() {
  const stop = !ready || busy;
  $('buy-umi').disabled = stop || owned.has('umi');
  $('buy-umi').textContent = owned.has('umi') ? '「うみ」は購入済み' : '「うみ」を買う';
  $('buy-boushi').disabled = stop;
  $('restore').disabled = stop;
}

// 持ち物をゲームに反映する。いつも丸ごと置き換えるので、返金された物は使えなくなる
function applyItems(items) {
  owned = new Map(items.filter((item) => item.count > 0).map((item) => [item.id, item.count]));
  // 選んでいた有料の物を持っていなければ、無料の物に替えて保存する
  const place = current(places, 'place').id;
  const hat = current(hats, 'hat').id;
  if (place !== save.place || hat !== save.hat) {
    save.place = place;
    save.hat = hat;
    store();
  }
  $('load-error').hidden = true;
  draw();
  drawShop();
}

// 持ち物を課金のサービスから取り直す
let latest = 0;
async function refresh() {
  const mine = ++latest; // あとから届いた古い答えでは、置き換えない
  try {
    const items = await gameShop.items();
    if (mine === latest) applyItems(items);
  } catch (error) {
    console.error(error);
    if (mine === latest) $('load-error').hidden = false;
  } finally {
    if (mine === latest) { ready = true; drawShop(); }
  }
}

// 購入画面を開く。その間は、おみせのボタンをすべて止める。
// open は、クリックの中ですぐに呼ぶ(遅れると、購入画面がブラウザに止められる)
async function visit(open, failed) {
  busy = true;
  drawShop();
  say('');
  try {
    store(); // ページごと購入画面へ移ることがあるので、進み具合を保存しておく
    await open();
  } catch (error) {
    console.error(error);
    say(failed);
  } finally {
    busy = false;
    drawShop();
  }
}

$('buy-umi').onclick = () => visit(async () => {
  if (!(await gameShop.buy('umi'))) return; // やめた
  owned.set('umi', 1);
  draw();
  say('「うみ」が使えるようになりました');
  await refresh();
}, '購入できませんでした');

$('buy-boushi').onclick = () => visit(async () => {
  const got = await gameShop.gacha('boushi');
  if (got.length === 0) return; // やめた
  say(`${got.map((item) => item.name).join('、')} が出ました！`);
  await refresh();
}, '購入できませんでした');

$('restore').onclick = () => visit(async () => {
  const items = await gameShop.restore();
  latest++; // 先に始めた取り直しの古い答えで、置き換えない
  applyItems(items);
  say('持ち物を読み込みました');
}, '買ったものを戻せませんでした');

$('retry').onclick = () => {
  if (typeof gameShop === 'undefined') location.reload(); // 課金のサービスそのものを読み込めていない
  else refresh();
};

// 起動したときと、ゲームの画面に戻ったときに、持ち物を取り直す
drawShop();
refresh();
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh();
});
// 購入画面からブラウザの「戻る」で戻ると、ボタンが止まったままになることがあるので、開き直す
window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload();
});

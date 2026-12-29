import { state, save, reset } from './state.js';
const $ = (id) => document.getElementById(id);
const g = $('tank').getContext('2d');
// red は無料。ほかの2つは「色ガチャ」で出る（色あいは仮）
const COLORS = { red: '#f0532d', black: '#2b2b33', gold: '#f2b705' };

// いま持っている有料の物（ID → 個数）。ツケタスの答えだけを入れる。保存はしない
const owned = new Map();
let ready = false; // 起動したときの読み込みが終わったか
let busy = false; // 購入画面を使っている間か
// いま使う色。選んだ色を持っていなければ赤
function color() {
  return owned.has(state.color) ? state.color : 'red';
}

// 1回でふえる えさの数
function gain() {
  return owned.has('food10') ? 10 : 1;
}

function draw() {
  g.fillStyle = '#7fd0ee';
  g.fillRect(0, 0, 480, 240);
  g.fillStyle = '#e8d9a0';
  g.fillRect(0, 215, 480, 25);
  for (let i = 0; i < Math.min(state.fish, 24); i++) {
    const x = 40 + (i % 8) * 55,
      y = 40 + Math.floor(i / 8) * 60;
    g.fillStyle = COLORS[color()] || COLORS.red;
    g.beginPath();
    g.ellipse(x, y, 18, 11, 0, 0, 7);
    g.fill();
    g.beginPath();
    g.moveTo(x - 16, y);
    g.lineTo(x - 30, y - 10);
    g.lineTo(x - 30, y + 10);
    g.fill();
    g.fillStyle = '#fff';
    g.fillRect(x + 8, y - 4, 4, 4);
  }
}
function show() {
  $('food').textContent = state.food;
  $('fish').textContent = state.fish;
  $('rate').textContent = '（1回 ' + gain() + 'こ）';
  $('hatch').disabled = state.food < 20;
  for (const b of $('colors').children) {
    const id = b.dataset.color;
    b.disabled = id !== 'red' && !owned.has(id);
    b.setAttribute('aria-pressed', String(id === color()));
  }
  const stop = busy || !ready;
  $('buy-color').disabled = stop;
  $('buy-food10').disabled = stop || owned.has('food10');
  $('buy-food10').textContent = owned.has('food10') ? 'えさ10倍（購入済み）' : 'えさ10倍を買う';
  $('restore').disabled = stop;
  draw();
}
$('feed').onclick = () => {
  state.food += gain();
  save();
  show();
};
$('hatch').onclick = () => {
  state.food -= 20;
  state.fish += 1;
  save();
  $('note').textContent = '金魚がふえました';
  show();
};
$('reset').onclick = () => {
  reset();
  $('note').textContent = 'はじめにもどりました';
  show();
};
for (const b of $('colors').children) {
  b.onclick = () => {
    state.color = b.dataset.color;
    save();
    show();
  };
}

// ---- ここから下は課金。支払い、価格、割合、抽選は、すべてツケタスがする ----

// 持ち物をゲームに反映する。いつも丸ごと置き換える
function applyItems(items) {
  owned.clear();
  for (const { id, count } of items) if (count > 0) owned.set(id, count);
  // 選んでいた有料の色を持っていなければ、赤に替える
  if (state.color !== 'red' && !owned.has(state.color)) {
    state.color = 'red';
    save();
  }
  $('load-error').hidden = true;
  show();
}

let latest = 0;
async function refresh() {
  const mine = ++latest; // あとから届いた古い答えでは、置き換えない
  try {
    const items = await tsuketasu.items();
    if (mine === latest) applyItems(items);
  } catch (error) {
    console.error(error);
    if (mine === latest) $('load-error').hidden = false;
  }
}

function begin(text) {
  busy = true;
  $('got').replaceChildren();
  $('shop-note').textContent = text;
  show();
}
function end(text) {
  busy = false;
  $('shop-note').textContent = text;
  show();
}

// tsuketasu.gacha / tsuketasu.buy / tsuketasu.restore は、押したその場で呼ぶ。前に await を入れない
$('buy-color').onclick = async () => {
  begin('購入を確かめています');
  let text = '';
  let got = [];
  try {
    save();
    got = await tsuketasu.gacha('color-gacha');
    if (got.length) text = '色ガチャで、これが出ました。「金魚の色」で選べます';
  } catch (error) {
    console.error(error);
    text = '購入できませんでした';
  } finally {
    await refresh();
    end(text);
    for (const { id, name } of got) {
      const dot = document.createElement('i');
      dot.style.background = COLORS[id] || 'transparent';
      const card = document.createElement('span');
      card.append(dot, name); // 名前は文字として入る
      $('got').append(card);
    }
  }
};

$('buy-food10').onclick = async () => {
  begin('購入を確かめています');
  let text = '';
  try {
    save();
    if (await tsuketasu.buy('food10')) {
      owned.set('food10', 1); // このあと取り直しに失敗しても、買った物は使える
      text = 'えさ10倍が使えるようになりました';
    }
  } catch (error) {
    console.error(error);
    text = '購入できませんでした';
  } finally {
    await refresh();
    end(text);
  }
};

$('restore').onclick = async () => {
  begin('買ったものを確かめています');
  let text = '';
  try {
    const items = await tsuketasu.restore();
    latest++; // 途中だった読み込みの古い答えで、上書きされないようにする
    applyItems(items);
    text = '持っている物を読み込みました'; // 途中でやめたときも、ここに来る
  } catch (error) {
    console.error(error);
    text = '戻せませんでした';
  } finally {
    end(text);
  }
};

$('retry').onclick = async () => {
  $('retry').disabled = true;
  await refresh();
  $('retry').disabled = false;
};

// ゲームの画面に戻ったときも取り直す。開いたままの間に、返金されていることがある
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh();
});
// ページごと購入画面へ移ったあと、ブラウザの「戻る」で帰ってきたときは、ボタンが止まったままなので開き直す
addEventListener('pageshow', (event) => {
  if (event.persisted && busy) location.reload();
});

show();
refresh().finally(() => {
  ready = true;
  show();
});

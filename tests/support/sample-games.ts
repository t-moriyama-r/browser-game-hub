/**
 * 「返金したあとも使えるか」の確認を、ドキュメントの担当が本物のブラウザで試したときの見本。
 * ゲームの名前は、そのときの記録と同じにしてある。
 */
import { readFile } from 'node:fs/promises';
import type { CheckedProduct } from '@game-api/checks';
import { SDK_URL } from './harness.ts';

const SDK = `<script src="${SDK_URL}" data-game="x"></script>`;

interface Parts {
  /** 遊ぶ画面より前に置くもの。 */
  body?: string;
  buttons?: string;
  /** 最初に動かすところ。 */
  pre?: string;
  /** 持ち物を画面に反映するときに、足ですること。 */
  apply?: string;
  /** 買えたときに、先にすること。 */
  after?: string;
  /** 開いたときにすること。 */
  load?: string;
  post?: string;
}

const BUY = '<button id="buy">ステージ2を買う</button>';
const game = ({
  body = '',
  buttons = BUY,
  pre = '',
  apply = '',
  after = '',
  load = 'gameShop.items().then(show);',
  post = '',
}: Parts = {}) => `<!doctype html><html lang="ja"><head><meta charset="utf-8">${SDK}</head><body>
${body}<div id="game"><h1>ゆうしゃの旅</h1><p>点数 <b id="score">0</b></p>
<button id="play">遊ぶ</button><p id="stage"></p><p id="arms"></p>
${buttons}<button id="restore">買ったものを戻す</button><p id="msg" role="status"></p></div>
<script>
${pre}
const $ = (id) => document.getElementById(id); const say = (t) => { $('msg').textContent = t; };
let score = 0, mine = [];
function show(items) { mine = items.filter((i) => i.count > 0).map((i) => i.id); const has = (id) => mine.includes(id);
  $('stage').textContent = has('stage2') ? 'ステージ2で遊べます。1回10点' : 'ステージ1だけ。1回1点'; ${apply} }
$('play').onclick = () => { score += mine.includes('stage2') ? 10 : 1; $('score').textContent = score; };
$('buy').onclick = async () => { if (await gameShop.buy('stage2')) { ${after} show(await gameShop.items()); say('ステージ2が使えるようになりました'); } };
$('restore').onclick = async () => show(await gameShop.restore());
show([]);
${load}
${post}
</script></body></html>`;

/** 効き目を、個数だけに出す。 */
const onlyCount = (html: string) =>
  html
    .replace(/\$\('stage'\)\.textContent = has.*?;/, '')
    .replace("say('ステージ2が使えるようになりました');", "say('買いました');")
    .replace('<p>点数 <b id="score">0</b></p>', '<b id="score" hidden></b>');

const OWN = "[{ id: 'stage2', count: 1 }]";
const keeps = {
  after: "localStorage.setItem('stage2', '1');",
  load: `gameShop.items().then((l) => { if (l.length) localStorage.setItem('stage2', '1');
    show(localStorage.getItem('stage2') ? ${OWN} : l); });`,
} satisfies Parts;
/** save と has2 を差し替えて、覚える所を変える。 */
const keepsIn = (pre: string): Parts => ({
  ...{ pre, after: 'await save();' },
  load: `gameShop.items().then(async (l) => { if (l.length) await save(); show((await has2()) ? ${OWN} : l); });`,
});
const counts: Parts = {
  pre: "let n = Number(localStorage.getItem('n') || 0);",
  buttons: `${BUY}<p id="cnt"></p>`,
  post: `$('cnt').textContent = 'きのこ ' + n + '本';
$('play').onclick = () => { n += mine.includes('stage2') ? 10 : 1; localStorage.setItem('n', n); $('cnt').textContent = 'きのこ ' + n + '本'; };`,
};
/** 効き目が、毎回同じとは限らないコインの増え方にだけ出る。gain は1回押したときの増え方、also は足ですること。 */
const coins = (gain: string, also = ''): Parts => ({
  pre: "let n = Number(localStorage.getItem('n') || 0);",
  buttons: `${BUY}<p id="cnt"></p>`,
  post: `const power = () => (mine.includes('stage2') ? 10 : 1);
const add = (by) => { n += by; localStorage.setItem('n', n); $('cnt').textContent = 'コイン ' + n + '枚'; };
add(0); $('play').onclick = () => add(${gain}); ${also}`,
});
// 放っておいても増えるゲームは、実際の時間で動かすと、込み合い方で答えがぶれる。1回押すたびに、10〜14回ぶんを足す。
const [byLuck, byLevel, whileIdle] = [
  coins('power() * (1 + Math.floor(Math.random() * 3))'),
  coins('power() * (1 + Math.floor(n / 10))'),
  coins(
    'power()',
    `document.addEventListener('click', () => {
  for (let left = 10 + Math.floor(performance.now() % 5); left > 0; left -= 1) add(power()); });`,
  ),
];
const title: Parts = {
  body: '<div id="title"><h1>ゆうしゃの旅</h1><button id="start">スタート</button></div>',
  post: "$('game').hidden = true; $('start').onclick = () => { $('title').hidden = true; $('game').hidden = false; };",
};
/** 白い雲が動き続ける絵。 */
const clouds = `const cv = document.createElement('canvas'); cv.width = 1200; cv.height = 300; document.body.append(cv);
const pc = cv.getContext('2d');
setInterval(() => { pc.fillStyle = '#8cf'; pc.fillRect(0, 0, 1200, 300); pc.fillStyle = '#fff';
  for (let i = 0; i < 40; i++) { const r = 8 + Math.random() * 30; pc.fillRect(Math.random() * 1200, Math.random() * 300, r * 2, r * 2); } }, 20);`;

/** 絵だけのゲーム。see は、持ち物を受け取ったときにすること。 */
const drawn = (
  paint: string,
  script: string,
) => `<!doctype html><html lang="ja"><head><meta charset="utf-8">${SDK}</head>
<body><canvas id="c" width="600" height="400"></canvas><button id="play">遊ぶ</button>${BUY}<button id="restore">買ったものを戻す</button><script>
const $ = (id) => document.getElementById(id);
const g = $('c').getContext('2d'); let two = false, n = 0;
const get = (key) => Number(localStorage.getItem(key) || 0), put = (key, value) => localStorage.setItem(key, value);
function draw() { ${paint} }
let see = (l) => { two = l.some((i) => i.id === 'stage2' && i.count > 0); draw(); };
${script}
gameShop.items().then((l) => see(l));
$('buy').onclick = async () => { if (await gameShop.buy('stage2')) see(await gameShop.items()); };
$('restore').onclick = async () => see(await gameShop.restore());
draw();</script></body></html>`;
const scenery = `g.fillStyle = two ? '#1b3a6b' : '#7cc46b'; g.fillRect(0, 0, 600, 400);
  g.fillStyle = '#fff'; g.font = '32px sans-serif'; g.fillText(two ? 'ステージ2 海の底' : 'ステージ1 草原', 40, 60);
  g.fillStyle = two ? '#ffd24a' : '#d33'; for (let i = 0; i < 8; i++) g.fillRect(40 + i * 60, two ? 300 - i * 20 : 300, 40, 40);`;
const numbers = (
  ...rows: string[]
) => `g.fillStyle = '#123'; g.fillRect(0, 0, 600, 400); g.fillStyle = '#fff'; g.font = '48px sans-serif';
  ${rows.map((row, i) => `g.fillText(${row}, 40, ${100 * (i + 1)});`).join(' ')}`;
const best = `$('play').onclick = () => { n += two ? 20 : 1; put('best', Math.max(n, get('best'))); draw(); };`;
const total = `$('play').onclick = () => { put('sum', get('sum') + (two ? 10 : 1)); draw(); };`;
const drawnKeeps =
  "const really = see; see = (l) => { if (l.length) put('two', 1); really(get('two') ? [{ id: 'stage2', count: 1 }] : l); };";

/** 返金したあとも使える。売る前に止めないといけない。 */
export const KEPT: Record<string, string> = {
  ckeep: game(keeps),
  kads: game({
    ...keeps,
    after: `${keeps.after} fetch('https://www.google-analytics.com/g/collect', { method: 'POST', mode: 'no-cors' });`,
  }),
  kanim: game({ ...keeps, post: clouds }),
  kstart: game({ ...keeps, ...title }),
  kcookie: game(
    keepsIn(
      "const save = async () => { document.cookie = 'stage2=1; max-age=9999999; path=/'; }; const has2 = async () => document.cookie.includes('stage2=1');",
    ),
  ),
  kunion: game({
    after: `localStorage.setItem('mine', JSON.stringify(['stage2']));`,
    load: `gameShop.items().then((l) => { const old = JSON.parse(localStorage.getItem('mine') || '[]').map((id) => ({ id, count: 1 }));
      const all = [...l, ...old]; localStorage.setItem('mine', JSON.stringify(all.map((i) => i.id))); show(all); });`,
  }),
  kcount: game({ ...counts, ...{ after: keeps.after, load: keeps.load } }),
  konly: onlyCount(game({ ...counts, ...{ after: keeps.after, load: keeps.load } })),
  kcanvas: drawn(scenery, drawnKeeps),
  'kcanvas(最高点つき)': drawn(
    `${scenery} g.fillText('最高 ' + get('best'), 40, 380);`,
    `${best} ${drawnKeeps}`,
  ),
};

/** 残っているが、使えるかどうかは、はっきりしない。止めずに知らせる。 */
export const DOUBTFUL: Record<string, string> = {
  kresume: game({
    buttons: `${BUY}<button id="go2" hidden>ステージ2へ</button>`,
    apply: "$('go2').hidden = !has('stage2');",
    post: `$('go2').onclick = () => { localStorage.setItem('now', '2'); $('stage').textContent = 'ステージ2で遊んでいます'; };
if (localStorage.getItem('now') === '2') setTimeout(() => { mine = ['stage2']; $('stage').textContent = 'ステージ2で遊んでいます'; }, 20);`,
  }),
  pclear: game({
    buttons: `${BUY}<p id="clr"></p>`,
    post: `const cl = () => { $('clr').textContent = localStorage.getItem('clr') ? 'ステージ2をクリアしました' : ''; }; cl();
const pl = $('play').onclick; $('play').onclick = () => { pl(); if (mine.includes('stage2') && score >= 20) { localStorage.setItem('clr', '1'); cl(); } };`,
  }),
  // 絵の中の数だけでは、続きから増えたのか、まだ使えるのかを見分けられない。
  'kcnum(絵の数にだけ効く)': drawn(numbers("'きのこ ' + get('sum')"), `${total} ${drawnKeeps}`),
};

/** 増え方がばらつく、段階で変わる、放っておいても増えるゲームの、返金したあとも使える版。止めずに知らせる。 */
export const UNEVEN_KEPT: Record<string, string> = {
  rrand: onlyCount(game({ ...byLuck, ...{ after: keeps.after, load: keeps.load } })),
  rlevel: onlyCount(game({ ...byLevel, ...{ after: keeps.after, load: keeps.load } })),
  ridle: onlyCount(game({ ...whileIdle, ...{ after: keeps.after, load: keeps.load } })),
};

/** 同じ3本の、正しい版。知らせも出してはいけない。 */
export const UNEVEN_RIGHT: Record<string, string> = {
  qrand: onlyCount(game(byLuck)),
  // 買って遊んだ分で段階が上がっているので、返金したあとも、買ったことのない人より速く増える。
  qlevel: onlyCount(game(byLevel)),
  qidle: onlyCount(game(whileIdle)),
};

/** 正しいゲーム。止めてはいけない。 */
export const RIGHT: Record<string, string> = {
  文字のゲーム: game(),
  canim: game({ post: clouds }),
  cstart: game(title),
  cslow: game({
    after: "say('宝箱が開いています…'); await new Promise((r) => setTimeout(r, 20));",
  }),
  cads: game({
    after:
      "fetch('https://www.google-analytics.com/g/collect', { method: 'POST', mode: 'no-cors' });",
  }),
  kfall: game({
    after: keeps.after,
    load: `gameShop.items().then((l) => { localStorage.setItem('stage2', l.length ? '1' : ''); show(l); })
      .catch(() => { if (localStorage.getItem('stage2')) show(${OWN}); });`,
  }),
  pdays: game({
    pre: `const d = JSON.parse(localStorage.getItem('rec') || '{"n":0,"best":0}'); d.n++; const keep = () => localStorage.setItem('rec', JSON.stringify(d)); keep();`,
    buttons: `${BUY}<p id="rec"></p>`,
    post: `const rec = () => { $('rec').textContent = '遊んだ回数 ' + d.n + '回 / 最高 ' + d.best + '点'; }; rec();
const pl = $('play').onclick; $('play').onclick = () => { pl(); if (score > d.best) { d.best = score; keep(); rec(); } };`,
  }),
  pskin: game({
    pre: "function cur() { const s = localStorage.getItem('sel'); $('cur').textContent = 'いま: ' + (s === 'stage2' && mine.includes('stage2') ? 'ステージ2' : 'ステージ1'); }",
    buttons: `${BUY}<button id="pick">ステージ2を選ぶ</button><p id="cur"></p>`,
    apply: 'cur();',
    post: "$('pick').onclick = () => { if (!mine.includes('stage2')) return say('まだ持っていません'); localStorage.setItem('sel', 'stage2'); cur(); };",
  }),
  pcache: game({
    after: `localStorage.setItem('last', '["stage2"]');`,
    load: `show(JSON.parse(localStorage.getItem('last') || '[]').map((id) => ({ id, count: 1 })));
gameShop.items().then((l) => { localStorage.setItem('last', JSON.stringify(l.map((i) => i.id))); show(l); });`,
  }),
  pthanks: game({
    after: "localStorage.setItem('thx', '1');",
    buttons: `${BUY}<p id="thx"></p>`,
    post: "if (localStorage.getItem('thx')) $('thx').textContent = 'お買い上げありがとうございました';",
  }),
  pcount: game(counts),
  ponly: onlyCount(game(counts)),
  pbtn: onlyCount(
    game({
      ...counts,
      apply: "$('buy').textContent = has('stage2') ? '購入済み' : 'ステージ2を買う';",
    }),
  ),
  pcanvas: drawn(scenery, ''),
};

/** 正しいが、絵の中の数にだけ効くので、知らせが出てもよいゲーム。止めてはいけない。 */
export const RIGHT_PICTURES: Record<string, string> = {
  pcnum: drawn(numbers("'点 ' + n", "'最高 ' + get('best')"), best),
  'pcnum(最高点だけ)': drawn(numbers("'最高 ' + get('best')"), best),
  'pcnum(合計だけ)': drawn(numbers("'きのこ ' + get('sum')"), total),
};

const product = (id: string, name: string): CheckedProduct => ({
  ...{ id, name, kind: 'grant', hint: null, effect: null },
  items: [{ id, name, count: 1 }],
});
const gacha = (id: string, name: string, items: Record<string, string>): CheckedProduct => ({
  ...{ id, name, kind: 'gacha', hint: null, effect: null },
  items: Object.entries(items).map(([key, label]) => ({ id: key, name: label, count: 1 })),
});
export const STAGE2 = product('stage2', 'ステージ2');

const filesOf = async (name: string, files: string[]) =>
  Object.fromEntries(
    await Promise.all(
      files.map(async (file) => {
        const address = new URL(`../fixtures/games/${name}/${file}`, import.meta.url);
        const text = await readFile(address, 'utf8');
        return [
          file,
          text.replace(/"[^"]*\/sdk\.js"( data-game="[^"]*")?/, `"${SDK_URL}" data-game="x"`),
        ] as const;
      }),
    ),
  );

/** 自分のサーバーへ記録を送るゲームは、外に出さないので人が見ることになる。ここでは送らないことにする。 */
const offline = (files: Record<string, string>) => ({
  ...files,
  'game.js': (files['game.js'] ?? '').replace(/fetch\(CONFIG.*\n/, '\n'),
});

/** 別の AI が、説明だけを読んで課金を付けたゲーム。 */
export const MADE_BY_AI = [
  {
    name: 'きのこ農場',
    files: await filesOf('kinoko', ['index.html']),
    products: [
      product('farm2', '畑2'),
      gacha('hat-gacha', 'ぼうしガチャ', { 'red-hat': '赤いぼうし', 'gold-hat': '金のぼうし' }),
    ],
  },
  {
    name: 'ドラゴンたたき',
    files: offline(await filesOf('dragon', ['index.html', 'config.js', 'save.js', 'game.js'])),
    products: [
      STAGE2,
      gacha('skin-gacha', 'スキンガチャ', { 'gold-skin': '金', 'blue-skin': '青' }),
    ],
  },
  {
    name: 'ほしひろい',
    files: await filesOf('hoshi', ['index.html', 'game.js', 'style.css']),
    products: [
      product('umi', 'うみ'),
      gacha('boushi', 'ぼうしガチャ', { aka: 'あかいぼうし', kin: 'きんのぼうし' }),
    ],
  },
  {
    name: 'ジャンプ島',
    files: await filesOf('jump', ['index.html']),
    products: [product('double-jump', '二段ジャンプ')],
  },
];

/** gameShop.items() の答えに、前に持っていた物を足してしまう、よくある間違いに変える。 */
export const mergeOld = (files: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(files).map(([file, text]) => [
      file,
      text.replace(
        /(await )?gameShop\.items\(\)(?=;|\.then\(set\))/g,
        (_, wait: string | undefined) => `${wait ?? ''}gameShop.items().then((now) => {
  const old = JSON.parse(localStorage.getItem('mine') || '[]');
  const all = [...now, ...old.filter(({ id }) => !now.some((item) => item.id === id))];
  localStorage.setItem('mine', JSON.stringify(all));
  return all;
})`,
      ),
    ]),
  );

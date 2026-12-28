/**
 * README の画像と動画を撮り直す。練習用の環境を立ち上げ、実際のブラウザで操作して docs/images に書き出す。
 *
 * 撮影は evidence-capture(https://github.com/t-moriyama-r/evidence-capture)に任せる。
 * EVIDENCE_CAPTURE に、その中の evidence-capture フォルダの場所を渡す。
 */
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const skill = process.env.EVIDENCE_CAPTURE;
if (!skill) throw new Error('EVIDENCE_CAPTURE に、evidence-capture の場所を入れてください');
const capture = resolve(skill, 'scripts/capture.js');

const path = (relative: string) => fileURLToPath(new URL(`../${relative}`, import.meta.url));
const images = path('docs/images');
const work = mkdtempSync(join(tmpdir(), 'shots-'));

const service = 'http://localhost:8787';
const goldfish = 'http://goldfish.localhost:8788';
/** 見本の開発者。この人が買うと、必ずテスト購入になる。 */
const email = 'developer@example.com';

// 画面に出たものを集める。ログインの番号も、運営の招待も、ここにしか出ない。
let output = '';
const dev = spawn(process.execPath, [path('scripts/dev.ts')], { cwd: path('') });
dev.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
dev.stderr.pipe(process.stderr);

/** 書き出されるまで待つ。書いた中身のうち、最後に合ったものを返す。 */
async function printed(pattern: RegExp): Promise<string> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const found = [...output.matchAll(pattern)].at(-1)?.[1];
    if (found) return found;
    if (dev.exitCode !== null) throw new Error('練習用の環境が止まりました');
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Error(`${String(pattern)} が出ませんでした`);
}

// 撮影の道具は端末を読めないので、届いたログインの番号を画面へ渡す口を作る。
const codes = createServer((_, response) => {
  void printed(/ログインの番号 (\d{6})/g).then((code) =>
    response.setHeader('access-control-allow-origin', service).end(code),
  );
});

type Step = Record<string, unknown>;
interface Page {
  name: string;
  /** 省くと、前の画面から続ける。 */
  url?: string;
  title?: string;
  caption?: string;
  prepare?: string;
  waitFor?: string;
  actions?: Step[];
  hold?: number;
  settle?: number;
}

async function shoot(label: string, config: { viewport: Size; pages: Page[] } & Step) {
  const file = join(work, `${label}.json`);
  // 帯に「修正前」「修正後」の札は出さない。
  const common = { label, outDir: work, port: 9341, banner: null, profile: join(work, 'profile') };
  writeFileSync(file, JSON.stringify({ ...common, ...config }));
  // 撮影の道具は、動かした場所の依存から playwright-core を探す。
  const run = spawn(process.execPath, [capture, file], {
    ...{ cwd: path('packages/checks'), stdio: ['ignore', 'ignore', 'inherit'] },
    // 道具が見る名前は CHROME_PATH。
    env: { CHROME_PATH: process.env.CHROMIUM_PATH, ...process.env },
  });
  const [status] = (await once(run, 'exit')) as [number | null];
  if (status !== 0) throw new Error(`${label} を撮れませんでした`);
}

interface Size {
  width: number;
  height: number;
}
const phone: Size = { width: 390, height: 760 };
/** SDK が開く小窓と同じ大きさ。 */
const popup: Size = { width: 480, height: 720 };
const desktop: Size = { width: 1200, height: 800 };

const press = (name: string | RegExp): Step => ({
  click: `role=button[name=${typeof name === 'string' ? `"${name}"` : String(name)}]`,
});
const until = (text: string): Step => ({ waitText: text, cut: true });

/** 撮った画像と、README での名前。 */
const STILLS = {
  window_purchase: 'gacha',
  window_result: 'gacha-result',
  window_unlock: 'unlock',
  console_products: 'console',
  console_attach: 'console-attach',
  ops_orders: 'ops',
};
const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);

/** 確かめ終わって売り始めるまで、商品の一覧を読み直して待つ。 */
const RELOAD_UNTIL_SELLING = `new Promise((done) => {
  const timer = setInterval(() => {
    if ((document.body.innerText.match(/販売中/g) ?? []).length >= 2) { clearInterval(timer); done(); }
    else dispatchEvent(new HashChangeEvent('hashchange'));
  }, 1000);
})`;

try {
  await printed(/決済 +(\S+)/g);
  await new Promise<void>((done) => codes.listen(0, '127.0.0.1', done));
  const { port } = codes.address() as AddressInfo;
  const login = {
    url: `${service}/console`,
    actions: [
      { fill: ['input[name=email]', email] },
      press('続ける'),
      { waitFor: 'input[name=code]' },
      {
        eval: `fetch('http://127.0.0.1:${port}').then((r) => r.text()).then((code) => {
          document.querySelector('input[name=code]').value = code;
        })`,
      },
      press('ログイン'),
    ],
    waitText: 'もぐもぐ金魚',
  };
  const ready = '#buy-color:not([disabled])';
  const game = { url: `${goldfish}/`, waitFor: ready };

  await shoot('flow', {
    ...{ login, viewport: phone, hold: 1_800 },
    pages: [
      {
        ...{ ...game, name: 'game', caption: 'ゲームの中のボタンを押す' },
        actions: [{ click: '#feed' }, { click: '#buy-color' }, until('提供割合')],
      },
      {
        ...{ name: 'purchase', caption: '値段と割合を見て買う' },
        actions: [{ click: 'label:has-text("10回")' }, press(/10回引く/), until('10回の結果')],
      },
      {
        ...{ name: 'result', caption: '出たものを確かめて、ゲームに戻る' },
        actions: [press('ゲームに戻る'), { waitFor: ready, cut: true }],
      },
      {
        ...{ name: 'after', caption: '買ったものが、すぐ使える' },
        actions: [{ click: '[data-color=black]' }, { scrollY: 0, wait: 800 }],
      },
    ],
  });

  const still = { video: false, hold: 0 };
  await shoot('window', {
    ...{ ...still, viewport: popup },
    pages: [
      { ...game, name: 'purchase', actions: [{ click: '#buy-color' }, until('提供割合')] },
      { name: 'result', actions: [press(/5回引く/), until('5回の結果')] },
      {
        name: 'unlock',
        actions: [
          press('ゲームに戻る'),
          { waitFor: ready },
          { click: '#buy-food10' },
          until('300円で買う'),
        ],
      },
      { name: 'done', actions: [press('300円で買う'), press('ゲームに戻る'), { waitFor: ready }] },
    ],
  });
  await shoot('ops', {
    ...{ ...still, viewport: desktop, webauthn: true },
    pages: [
      {
        ...{ name: 'orders', url: await printed(/運営の画面 +(\S+)/g) },
        actions: [
          press('この端末を登録する'),
          until('要対応'),
          { click: 'text=注文と返金' },
          until('支払い済み'),
        ],
      },
    ],
  });
  await shoot('console', {
    ...{ ...still, viewport: desktop },
    pages: [
      {
        ...{ name: 'products', url: `${service}/console` },
        // 買った品は、少し待つと自動で確かめられる。
        actions: [
          { click: 'text=もぐもぐ金魚' },
          { eval: RELOAD_UNTIL_SELLING },
          until('AIに渡す説明'),
        ],
      },
      { name: 'attach', actions: [{ click: 'text=ゲームに付ける' }, { wait: 500 }] },
    ],
  });

  mkdirSync(images, { recursive: true });
  for (const [from, to] of Object.entries(STILLS)) {
    copyFileSync(join(work, `${from}.png`), join(images, `${to}.png`));
  }
  // GitHub の README で、その場で動くのは GIF だけ。きれいに見たい人のために、動画も置く。
  const video = join(work, 'flow.webm');
  const palette =
    'fps=10,scale=300:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=none';
  ffmpeg('-i', video, '-vf', palette, join(images, 'purchase.gif'));
  ffmpeg(
    ...['-i', video, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '24'],
    ...['-movflags', '+faststart', join(images, 'purchase.mp4')],
  );
  rmSync(work, { recursive: true, force: true });
} finally {
  codes.close();
  dev.kill('SIGTERM');
}

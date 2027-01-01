/**
 * 使い方のページの画像を撮り直す。登録から返金までを、実際のブラウザで順番に操作して docs/guide/img に書き出す。
 * お金は動かない。決済、振込、商品の確認は代わりの物を使い、公開したゲームのサイトは、ブラウザの中だけで見せる。
 */
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import {
  chromium,
  type BrowserContext,
  type Locator,
  type Page,
  type Route,
} from 'playwright-core';
import type { Reviewer, Runner } from '@game-api/checks';
import { createCore, generateProofKey, generateSigningKey } from '@game-api/core';
import { connect, migrateDatabase } from '@game-api/db';
import {
  FakePaymentProvider,
  FakePayoutProvider,
  type Checkout,
  type CheckoutInput,
  type SettlementEvent,
} from '@game-api/payments';
import { SERVICE_NAMES } from '@game-api/sdk/service';
import { createService, practiceRules } from '@game-api/server';
import { startPostgres } from './postgres.ts';

const PORT = 8787;
const SERVICE = `http://localhost:${PORT}`;
/** 開発者が公開しているサイトと、自分のパソコンで開いたとき。どちらも、ブラウザの中だけで答える。 */
const SITE = 'https://kingyo.example';
const LOCAL = 'http://localhost:3000';
const DEVELOPER = 'you@example.com';
const PLAYER = 'asobu@example.com';
const images = fileURLToPath(new URL('../docs/guide/img/', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'guide-shots-'));

/** 立ち上げたものを片付ける。どこで失敗しても、途中で止められても、作った分だけを新しい順に片付ける。 */
const cleanups: (() => unknown)[] = [() => rmSync(work, { recursive: true, force: true })];
let isStopping = false;
async function stop(code: number): Promise<never> {
  if (isStopping) return new Promise<never>(() => undefined);
  isStopping = true;
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup();
    } catch (error) {
      console.error(error);
    }
  }
  process.exit(code);
}
// 待っていない所の失敗も、ここに来る。
process.on('uncaughtException', (error) => {
  if (!isStopping) console.error(error);
  void stop(1);
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => void stop(1));
}

/** 買うとすぐに支払いが済む決済。 */
class QuickPayments extends FakePaymentProvider {
  settle: (event: { headers: Record<string, string>; body: string }) => Promise<void> = () =>
    Promise.resolve();

  override createCheckout(input: CheckoutInput): Promise<Checkout> {
    const { orderId, amount } = input;
    setTimeout(() => {
      const held = { orderId, amount, cardCountry: 'JP', cardId: 'card' };
      void this.settle(this.signedAuthorization(held)).then(() =>
        this.#happened('payment.succeeded', orderId, amount),
      );
    }, 300);
    return super.createCheckout(input);
  }

  /** 返金の処理は1日に1回なので、ここでは、済んだことにする。 */
  refunded = (orderId: string, amount: number) =>
    this.#happened('payment.refunded', orderId, amount);

  #happened = (type: SettlementEvent['type'], orderId: string, amount: number) =>
    this.settle(this.signedEvent({ type, orderId, amount }));
}

/** 正しく動かないことにする商品。 */
const broken = new Set<string>();
const reviewer: Reviewer = {
  name: 'sample',
  plan: ({ products }) =>
    Promise.resolve({
      answer: products.map(({ id }) => ({ product: id, open: [], use: [] })),
      cost: 0,
    }),
  judge: ({ products }) =>
    Promise.resolve({
      answer: products.map(({ id }) => ({
        ...{ product: id, forbidden: null },
        ...(broken.has(id)
          ? { verdict: 'broken' as const, reason: 'lost_on_reload' as const }
          : { verdict: 'works' as const, reason: null }),
      })),
      cost: 0,
    }),
};
const runner: Runner = {
  name: 'sample',
  run: ({ trials }) => {
    let product = '';
    return Promise.resolve(
      trials.map((trial, index) => {
        const isFirst = !trial.buys && trial.owned.length === 0 && trial.seed === 1;
        if (isFirst && !trial.takenBack) product = trials[index + 2]?.buys?.product ?? '';
        const own = trial.takenBack ? [] : (trial.buys?.gives ?? trial.owned);
        const line = own.length > 0 && !broken.has(product) ? '使えます' : '使えません';
        const called = trial.buys ? [product] : [];
        return {
          ...{ called, errors: [], refused: [], asked: [], screen: null },
          moments: [{ lines: [line], cells: [] }],
        };
      }),
    );
  },
};

const example = (file: string) =>
  readFile(new URL(`../examples/goldfish/${file}`, import.meta.url), 'utf8');
/** 管理画面が最初に入れる ID に、見本のゲームの側を合わせる。 */
const withConsoleIds = (text: string) =>
  text
    .replaceAll("'food10'", "'grant-1'")
    .replaceAll("'color-gacha'", "'gacha-1'")
    .replaceAll(/(data-color=")black"/g, '$1gacha-1-1"')
    .replaceAll(/(data-color=")gold"/g, '$1gacha-1-2"')
    .replaceAll('black:', "'gacha-1-1':")
    .replaceAll('gold:', "'gacha-1-2':");

// 大事なデータベースに見本を書き込まないように、つなぐ先が決めてあっても、いつも使い捨てのものを立てる。
delete process.env.DATABASE_URL;
const postgres = await startPostgres();
cleanups.push(postgres.stop);
const { db, close } = connect(postgres.url);
cleanups.push(close);
await migrateDatabase(db);
const provider = new QuickPayments({ secret: 'shots-only', minimumAmount: 50 });
/** 公開したサイトに、読み込みの1行がもう入っているか。 */
let isPublished = false;
let gameId = '';
/** AI が決めて、ゲームに書いておくこと。 */
const plan = {
  v: 1,
  products: [
    { id: 'food', kind: 'grant', name: 'えさ10倍', price: 100, effect: 'えさが10倍ふえる' },
    {
      ...{ id: 'color', kind: 'gacha', name: '色ガチャ', price: 10 },
      effect: '金魚の新しい色が1つもらえる',
      prizes: [
        { id: 'black', name: '黒い金魚', percent: 80 },
        { id: 'gold', name: '金色の金魚', percent: 20 },
      ],
    },
  ],
};
const page = () =>
  isPublished
    ? `<script src="${SERVICE}/v1/sdk.js" data-game="${gameId}"></script>
       <script type="application/json" id="game-shop-plan">${JSON.stringify(plan)}</script>`
    : '<h1></h1>';
const core = createCore({
  ...{ db, providers: [provider], issuer: SERVICE, termsVersion: 'shots' },
  signingKey: await generateSigningKey(),
  proofKey: await generateProofKey(),
  itemSecret: randomBytes(32).toString('base64url'),
  mailer: { send: () => Promise.resolve() },
  support: {
    ...{ serviceName: SERVICE_NAMES, contact: 'help@example.com' },
    consoleUrl: `${SERVICE}/console`,
    accountUrl: `${SERVICE}/account`,
    opsUrl: `${SERVICE}/ops`,
  },
  operatorEmail: null,
  payoutProviders: [new FakePayoutProvider({ secret: 'shots-only' })],
  ...practiceRules,
  checks: {
    ...practiceRules.checks,
    ...{ reviewer, runner, gatherMs: 0, includeLocalhost: true },
    fetchFile: () =>
      Promise.resolve({
        body: new TextEncoder().encode(`${page()}<p>${broken.size}</p>`),
        contentType: 'text/html',
      }),
  },
  fetchPage: () => Promise.resolve({ html: page(), openerPolicy: null }),
  // ガチャは、いつも最初の景品が出る。
  random: () => 0,
  purchaseGuard: () => ({ allowed: true }),
  allowConsumables: false,
});
provider.settle = async ({ headers, body }) => {
  const input = { headers: new Headers(headers), rawBody: body };
  const job = await core.readWebhook('payments', 'fake', input);
  if (job) await core.runJob(JSON.parse(JSON.stringify(job)) as typeof job);
};
const codes = new Map<string, string>();
const { app } = await createService({
  ...{ db, core, serviceOrigin: SERVICE, authSecret: randomBytes(32).toString('hex') },
  approveOrigin: SERVICE,
  sendCode: ({ email, code }) => Promise.resolve(void codes.set(email, code)),
  codeLimits: practiceRules.codes,
  termsVersion: 'shots',
  links: { terms: '/not-yet', privacy: '/not-yet', seller: '/not-yet' },
  countryOf: () => 'JP',
  onError: (error) => console.error(error),
});
const server = serve({ fetch: app.fetch, port: PORT, hostname: '127.0.0.1' });
cleanups.push(() => server.close());
await once(server, 'listening');

const { CHROMIUM_PATH, CHROMIUM_NO_SANDBOX } = process.env;
const browser = await chromium.launch({
  ...(CHROMIUM_PATH ? { executablePath: CHROMIUM_PATH } : {}),
  chromiumSandbox: CHROMIUM_NO_SANDBOX !== '1',
  // 止められたときは、ここで順に片付ける。
  ...{ handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false },
  // 公開したサイトから、手元のサービスを読む。
  args: ['--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests'],
});
cleanups.push(() => browser.close());

const answerGame = async (route: Route) => {
  const file = new URL(route.request().url()).pathname.slice(1) || 'index.html';
  const body = await example(file).catch(() => null);
  if (body === null) return route.fulfill({ status: 404 });
  const type = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : null;
  return route.fulfill({
    contentType: `${type ?? 'text/html'}; charset=utf-8`,
    body: withConsoleIds(body).replaceAll('YOUR_GAME_ID', gameId),
  });
};

/** 何も覚えていない、新しい端末。 */
async function newDevice(viewport: { width: number; height: number }) {
  const device = await browser.newContext({
    ...{ viewport, locale: 'ja-JP', deviceScaleFactor: 2, timezoneId: 'Asia/Tokyo' },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  device.setDefaultTimeout(15_000);
  for (const origin of [SITE, LOCAL]) await device.route(`${origin}/**`, answerGame);
  return device;
}

interface Clip {
  /** 赤で囲む所。 */
  marks?: Locator[];
  /** 写す範囲。並べると、すべてが入る大きさになる。省くと、見えている画面の全部。 */
  around?: Locator[];
  pad?: number;
  /** 長い部品の、上から何ピクセルまでを写すか。 */
  tall?: number;
}
const RED = { outline: '3px solid #d9251c', 'outline-offset': '0px' };

async function shoot(on: Page, name: string, { marks = [], around = [], pad = 14, tall }: Clip) {
  await on.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  for (const mark of marks) {
    // 画面の決まりで、style 属性は効かない。
    await mark.evaluate((node, css) => {
      for (const [name, value] of Object.entries(css))
        (node as HTMLElement).style.setProperty(name, value, 'important');
    }, RED);
  }
  const png = join(work, `${name}.png`);
  if (around.length === 0) {
    await on.screenshot({ path: png, animations: 'disabled' });
  } else {
    // 画面の外にはみ出した所も写るように、ページの端からの位置で切り取る。
    const boxes = await Promise.all(
      around.map((one) =>
        one.evaluate((node) => {
          const { left, top, right, bottom } = node.getBoundingClientRect();
          const { scrollX: x, scrollY: y } = window;
          return { left: left + x, top: top + y, right: right + x, bottom: bottom + y };
        }),
      ),
    );
    const left = Math.max(0, Math.min(...boxes.map((box) => box.left)) - pad);
    const top = Math.max(0, Math.min(...boxes.map((box) => box.top)) - pad);
    const width = Math.max(...boxes.map((box) => box.right)) + pad - left;
    const height = Math.max(...boxes.map((box) => box.bottom)) + pad - top;
    await on.screenshot({
      ...{ path: png, fullPage: true, animations: 'disabled' },
      clip: { x: left, y: top, width, height: tall ? Math.min(height, tall) : height },
    });
  }
  for (const mark of marks) {
    await mark.evaluate((node, names) => {
      for (const name of names) (node as HTMLElement).style.removeProperty(name);
    }, Object.keys(RED));
  }
  const quality = ['-c:v', 'libwebp', '-quality', '82', '-compression_level', '6'];
  execFileSync('ffmpeg', [
    ...['-v', 'error', '-y', '-i', png],
    ...[...quality, join(work, `${name}.webp`)],
  ]);
  console.log(name);
}

const button = (on: Page | Locator, name: string | RegExp) =>
  on.getByRole('button', typeof name === 'string' ? { name, exact: true } : { name });
const see = (on: Page, text: string | RegExp) => on.getByText(text).first().waitFor();

async function enterCode(on: Page, email: string) {
  await on.locator('input[name=code]').waitFor();
  await on.locator('input[name=code]').fill(codes.get(email) ?? '');
  await button(on, 'ログイン').click();
}

/** 確認が終わって、商品の状態が変わるまで進める。 */
const check = () => core.runChecks();

async function develop(device: BrowserContext) {
  const on = await device.newPage();
  const main = on.locator('main');
  const menu = (name: string) => on.locator('nav').getByRole('link', { name, exact: true });
  const wide = { width: 1120, height: 1100 };
  const narrow = { width: 440, height: 1100 };
  const withNav = { width: 1120, height: 560 };
  /** 管理画面の、メニューを除いた中身。 */
  const body = main.locator('.page');
  /** 見出しから、その部品まで。 */
  const upTo = (part: string) => [body.locator('h1'), body.locator(part).first()];

  await on.setViewportSize({ width: 600, height: 420 });
  await on.goto(`${SERVICE}/console`);
  await on.locator('input[name=email]').fill(DEVELOPER);
  await shoot(on, 'login', { marks: [button(on, '続ける')], around: [main], pad: 0 });
  await button(on, '続ける').click();
  await enterCode(on, DEVELOPER);
  await on.locator('input[name=name]').waitFor();
  await on.setViewportSize(wide);
  await on.locator('input[name=name]').fill('きんぎょや');
  await shoot(on, 'name', {
    marks: [button(on, '登録する')],
    around: [body.locator('h1'), body.locator('form')],
  });
  await button(on, '登録する').click();
  await see(on, 'ゲームを登録');
  if (!(await on.locator('input[name=url]').isVisible())) {
    await on.getByRole('link', { name: 'ゲームを登録' }).first().click();
  }
  await on.locator('input[name=name]').fill('もぐもぐ金魚');
  await shoot(on, 'game', {
    marks: [button(on, 'ゲームを登録する')],
    around: [body.locator('h1'), body.locator('form')],
  });
  await button(on, 'ゲームを登録する').click();

  // 売るものがまだないので、いちばん大きく出る。
  const code = on.locator('.code.ai');
  await code.waitFor();
  [gameId = ''] = /[0-9a-f-]{36}/.exec(on.url()) ?? [];
  const copy = { marks: [button(code, 'コピー')], around: upTo('.code.ai') };
  await shoot(on, 'copy', { ...copy, tall: 400 });
  await on.setViewportSize(narrow);
  await shoot(on, 'card-copy', { ...copy, tall: 425 });
  await on.setViewportSize(wide);

  // AI の報告にあるリンクを押したところ。ここでは、まだ売り始めない。
  const owner = await db.query.developers.findFirst();
  const { text } = await core.viewGuide(owner?.id ?? '', gameId);
  const [, key = ''] = /sell\?k=(\w+)/.exec(text.ja) ?? [];
  const site = encodeURIComponent(`${SITE}/`);
  isPublished = true;
  await on.goto(`${SERVICE}/console#/${gameId}/sell?k=${key}&site=${site}`);
  const sell = button(on, 'この内容で売る');
  await sell.waitFor();
  const sale = { marks: [sell], around: [body.locator('h1'), sell] };
  await shoot(on, 'sale', sale);
  await on.setViewportSize(narrow);
  await shoot(on, 'card-sale', sale);
  await on.setViewportSize(wide);
  isPublished = false;

  await menu('商品').click();
  await on.getByRole('link', { name: '自分で商品を登録する' }).click();

  await on.locator('label.card', { hasText: '買い切り' }).click();
  await on.locator('input[name=name]').fill('えさ10倍');
  await on.locator('input[name=price]').fill('100');
  const save = button(on, '保存して、組み込み方を見る');
  await shoot(on, 'unlock', { marks: [save], around: upTo('.columns') });
  await save.click();
  await code.waitFor();

  await menu('商品').click();
  await on.getByRole('link', { name: '追加' }).click();
  await on.locator('label.card', { hasText: 'ガチャ' }).click();
  await on.locator('input[name=name]').fill('色ガチャ');
  for (const [index, name] of ['黒い金魚', '金色の金魚'].entries()) {
    await on.locator('input[name=content-name]').nth(index).fill(name);
  }
  await shoot(on, 'gacha', { marks: [save], around: upTo('.columns') });
  await save.click();
  await code.waitFor();

  const row = (name: string) => on.locator('tbody tr', { hasText: name });
  await menu('商品').click();
  await row('えさ10倍').getByRole('link', { name: 'ゲームに組み込む' }).click();
  const lock = on.locator('.code.lock');
  await lock.locator('summary').click();
  await lock.locator('input[name=locked-files]').setInputFiles({
    ...{ name: 'stage2.json', mimeType: 'application/json', buffer: Buffer.from('{}') },
  });
  await button(lock, '買った人だけが開けるファイルに変換').click();
  await lock.locator('.locked-result ol').waitFor();
  await shoot(on, 'lock', { around: [lock] });

  await menu('商品').click();
  await row('えさ10倍').getByRole('link', { name: '編集' }).click();
  const data = on.locator('form .item-data');
  await button(data, '2. AIの回答を貼り付ける').click();
  await data.locator('textarea').fill('{ "grant-1": { "power": 10, "seconds": 60 } }');
  await button(data, 'この回答を使う').click();
  await see(on, '1個の性能を読み取りました');
  await on.setViewportSize({ width: 620, height: 1100 });
  await shoot(on, 'data', {
    marks: [button(data, '1. プロンプトをコピー'), button(data, '2. AIの回答を貼り付ける')],
    around: [data],
  });
  await on.setViewportSize(wide);

  await menu('販売と振込').click();
  await on.setViewportSize(withNav);
  await button(on, '振込先を登録する').waitFor();
  await shoot(on, 'bank', {
    marks: [menu('販売と振込'), button(on, '振込先を登録する')],
    around: [on.locator('.frame nav b'), body.locator('.status').first(), menu('販売と振込')],
  });

  await menu('ゲームの一覧').click();
  await on.getByRole('link', { name: 'もぐもぐ金魚' }).click();
  await menu('ゲームのサイト').click();
  await on.locator('input[name=url]').fill(`${SITE}/`);
  await on.locator('input[name=terms]').check();
  const send = button(on, '保存して確認する');
  await shoot(on, 'site', {
    marks: [menu('ゲームのサイト'), send],
    around: [on.locator('.frame nav b'), body.locator('.columns')],
  });
  await on.setViewportSize(wide);
  await send.click();
  const copyProblem = button(on, 'この文をAIに渡す（コピー）');
  await copyProblem.waitFor();
  const result = [body.locator('h1'), body.locator('.columns')];
  await shoot(on, 'site-waiting', { marks: [copyProblem], around: result });
  isPublished = true;
  await send.click();
  await see(on, 'このサイトで購入できます');
  await shoot(on, 'site-ok', { around: result });
  return { on, menu, body, upTo, narrow, wide };
}

/** ゲームのボタンを押し、開いた購入画面を返す。 */
async function openWindow(game: Page, press: string) {
  const [opened] = await Promise.all([game.waitForEvent('popup'), game.locator(press).click()]);
  await opened.setViewportSize({ width: 480, height: 480 });
  return opened;
}
const READY = '#buy-color:not([disabled])';
/** 購入画面のボタンは、出てから1秒たつと押せる。灰色のまま撮らない。 */
const PRESSABLE = 'button[type=submit]:enabled';

const developer = await newDevice({ width: 1000, height: 1100 });
const own = await develop(developer);

// 開発者が、自分のパソコンで試しに買う。
const trial = await developer.newPage();
await trial.goto(`${LOCAL}/`);
await trial.locator(READY).waitFor();
let popup = await openWindow(trial, '#buy-food10');
await popup.setViewportSize({ width: 480, height: 440 });
const code = popup.locator('input[name=email]');
const buy = button(popup, '100円で買う');
await buy.or(code).first().waitFor();
if (await code.isVisible()) {
  await code.fill(DEVELOPER);
  await button(popup, '続ける').click();
  await enterCode(popup, DEVELOPER);
}
await popup.locator(PRESSABLE).waitFor();
await shoot(popup, 'test', { marks: [buy] });
await buy.click();
const back = button(popup, 'ゲームに戻る');
await back.waitFor();
await shoot(popup, 'test-done', { marks: [back] });
await back.click();
await trial.locator(READY).waitFor();
popup = await openWindow(trial, '#buy-color');
await button(popup, /5回引く/).click();
await button(popup, 'ゲームに戻る').click();
await trial.locator(READY).waitFor();
await trial.close();

const seller = await db.query.developers.findFirst();
if (!seller) throw new Error('開発者が登録されていません');
await core.startSelling({ developerId: seller.id }, 'JP');
await check();
await own.on.reload();
await own.menu('商品').click();
await own.on.reload();
await own.on.locator('tbody tr', { hasText: '販売中' }).nth(1).waitFor();
await shoot(own.on, 'selling', { around: own.upTo('table') });

// 遊ぶ人が、公開したサイトで買う。
const player = await newDevice({ width: 520, height: 520 });
const game = await player.newPage();
await game.goto(`${SITE}/`);
await game.locator(READY).waitFor();
const all = game.locator('html');
await game.addStyleTag({
  content: 'html.old :is(h2, h2 ~ *):not(#reset) { display: none !important; }',
});
await all.evaluate((node) => node.classList.add('old'));
await shoot(game, 'before', { around: [all], pad: 0 });
await all.evaluate((node) => node.classList.remove('old'));
await shoot(game, 'after', { around: [all], pad: 0 });
const shop = game.locator('#buy-color');
await shoot(game, 'after-mark', {
  marks: [shop, game.locator('#buy-food10')],
  around: [game.locator('h2').nth(1), game.locator('#buy-food10').locator('..')],
});
await shop.scrollIntoViewIfNeeded();
await shoot(game, 'buy-game', { marks: [shop] });

popup = await openWindow(game, '#buy-color');
await popup.locator('input[name=email]').fill(PLAYER);
await shoot(popup, 'buy-login', {});
await button(popup, '続ける').click();
await enterCode(popup, PLAYER);
const draw = button(popup, /5回引く/);
await draw.waitFor();
await popup.locator(PRESSABLE).waitFor();
await shoot(popup, 'buy-gacha', {});
await draw.click();
await popup.locator('input[name=birth-date], input[type=date]').waitFor();
await shoot(popup, 'buy-birth', {});
await popup.locator('input[type=date]').fill('1990-01-01');
await button(popup, '続ける').click();
await see(popup, '5回の結果');
await shoot(popup, 'buy-result', {});
await button(popup, 'ゲームに戻る').click();
await game.locator(READY).waitFor();
await game.locator('[data-color=gacha-1-1]').click();
await game.evaluate(() => scrollTo(0, 0));
await shoot(game, 'buy-used', {});
popup = await openWindow(game, '#buy-food10');
await button(popup, '100円で買う').click();
await button(popup, 'ゲームに戻る').click();
await game.locator(READY).waitFor();

await own.menu('販売と振込').click();
await own.on.reload();
await see(own.on, '今月の売上');
await shoot(own.on, 'sales', { around: own.upTo('table') });

// 買ったものが使えないと連絡し、返金される。
const account = await player.newPage();
await account.setViewportSize({ width: 660, height: 900 });
await account.goto(`${SERVICE}/account`);
const history = account.locator('.history');
await history.waitFor();
const heading = account.getByRole('heading', { name: '購入履歴' });
const item = history.locator('> *').filter({ hasText: 'えさ10倍' });
const report = button(item, '使えないとき');
await shoot(account, 'report', { marks: [report], around: [heading, history] });
await report.click();
await button(account, '使えないと連絡する').click();
await see(account, '自動で確認しています');
broken.add('grant-1');
await check();
await see(account, '返金の手続き中です');
for (const { id, amount, refundRequestedAt } of await db.query.orders.findMany())
  if (refundRequestedAt) await provider.refunded(id, amount);
await account.reload();
await see(account, '返金済み');
await shoot(account, 'refunded', { around: [heading, history] });

await own.menu('ゲームの一覧').click();
await own.on.getByRole('link', { name: 'もぐもぐ金魚' }).click();
const fix = button(own.on, 'AIに渡す修正の指示をコピー');
await fix.waitFor();
await shoot(own.on, 'stopped', {
  marks: [fix],
  around: [own.body.locator('h1'), own.on.locator('.trouble').first()],
});

// すべて撮れてから、まとめて置き換える。途中で失敗しても、新しい画像と古い画像が混ざらない。
for (const file of readdirSync(work).filter((name) => name.endsWith('.webp'))) {
  copyFileSync(join(work, file), join(images, file));
}
await stop(0);

import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium, type Browser, type Page, type Route } from 'playwright-core';
import type { FetchFile } from './files.ts';
import { stillCells } from './evidence.ts';
import { decide, NOTHING } from './network.ts';
import type { Step } from './reviewer.ts';
import {
  lastOf,
  visitsOf,
  type Moment,
  type Runner,
  type RunRequest,
  type Trace,
  type Trial,
} from './runner.ts';
import { standInScript } from './stand-in.ts';
import { steadyScript } from './steady.ts';

const VIEW = { width: 1280, height: 800 };
const GRID = { columns: 64, rows: 40 };
const SETTLE_MS = 150;
const MAX_BUTTONS = 30;
/** 動いている所を見分けるために、続けて撮る枚数と間隔。 */
const FRAMES = 3;
const FRAME_MS = 70;
const BUTTONS = 'button, [role=button], input[type=button], a';

export interface ChromiumOptions {
  /** window に置く SDK の名前。 */
  globalName: string;
  /** Chromium の置き場所。 */
  executablePath: string;
  /** Chromium 自身の隔離。切ってよいのは、使い捨ての入れ物ごと隔離しているときだけ。 */
  sandbox?: boolean;
  /** 1回の確認の全体に使ってよい時間。 */
  timeoutMs?: number;
  /** ゲームを1回開いて動かすのに使ってよい時間。終わらない処理に入ったゲームは、ここで止まる。 */
  trialMs?: number;
  /** 同時に開く数。 */
  parallel?: number;
  /** 1回の確認で取りに行けるファイルの数。 */
  maxRequests?: number;
}

/**
 * 本物のブラウザで動かす。
 * ブラウザは自分では通信できず、頼まれたファイルをこちらが取って渡す。取りに行く先は decide が決める。
 * 確認のたびに新しく立ち上げ、鍵や設定の入った環境変数は渡さない。
 */
export class ChromiumRunner implements Runner {
  readonly name = 'chromium';
  readonly #options: Required<ChromiumOptions>;

  constructor(options: ChromiumOptions) {
    this.#options = {
      ...{ sandbox: true, timeoutMs: 600_000, trialMs: 60_000, parallel: 3, maxRequests: 2_000 },
      ...options,
    };
  }

  /** ブラウザを、閉じ込めたまま立ち上げる。 */
  #launch() {
    const { executablePath, sandbox } = this.#options;
    return chromium.launch({
      ...{ executablePath, chromiumSandbox: sandbox, headless: true },
      env: { PATH: '/usr/bin:/bin', LANG: 'ja_JP.UTF-8' },
      args: LAUNCH_ARGS,
      proxy: { server: DEAD_END, bypass: '<-loopback>' },
    });
  }

  /** この置き場所で立ち上げられるかを、起動のときに確かめる。閉じ込める仕組みを止めている置き場所では、失敗する。 */
  async probe(): Promise<void> {
    await (await this.#launch()).close();
  }

  async run(request: RunRequest): Promise<Trace[]> {
    const { timeoutMs, trialMs, parallel, maxRequests } = this.#options;
    const browser = await this.#launch();
    // 終わらないゲームでも、時間が来たらブラウザごと閉じる。
    const timer = setTimeout(() => void browser.close(), timeoutMs);
    const budget = { left: maxRequests };
    const { trials } = request;
    const traces: Trace[] = [];
    let next = 0;
    const runNext = async () => {
      for (let index = next++; index < trials.length; index = next++) {
        const trial = trials[index];
        if (!trial) return;
        const [search = null] = trial.buys
          ? await within(trialMs, this.#open(browser, request, [trial], budget, scout))
          : [];
        const visits = visitsOf(trial);
        const played = await within(
          trialMs * visits.length,
          this.#open(browser, request, visits, budget, (game, visit) =>
            play(game, visit, visit.buys && search),
          ),
        );
        traces[index] = lastOf(played);
      }
    };
    try {
      await Promise.all(Array.from({ length: parallel }, runNext));
      return traces;
    } finally {
      clearTimeout(timer);
      // 1つが失敗したら、残りも閉じる。
      next = trials.length;
      await browser.close();
    }
  }

  /**
   * Cookie も保存も無い、まっさらなブラウザで、visits を順に開いて work をする。
   * 2回目からは、ゲームが保存したものが残っている。
   */
  async #open<T>(
    browser: Browser,
    { url, sdkUrl, fetchFile }: RunRequest,
    visits: Trial[],
    budget: { left: number },
    work: (game: Game, visit: Trial) => Promise<T>,
  ): Promise<T[]> {
    const [first] = visits;
    if (!first) return [];
    const context = await browser.newContext({
      ...{ viewport: VIEW, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' },
      ...{ serviceWorkers: 'block', acceptDownloads: false, permissions: [] },
    });
    let sdk = '';
    let refused: string[] = [];
    let isOpening = false;
    try {
      await context.addInitScript(steadyScript(first.seed, first.now));
      await context.route('**/*', (route) =>
        answer(route, { url, sdkUrl, sdk, fetchFile, budget, refused }),
      );
      // ゲームが開いた別のページは使わない。
      context.on('page', (page) => void (isOpening ? null : page.close()));
      const results: T[] = [];
      for (const [index, visit] of visits.entries()) {
        const log = `log${randomBytes(8).toString('hex')}`;
        sdk = standInScript(this.#options.globalName, log, visit);
        refused = [];
        const errors: string[] = [];
        isOpening = true;
        const page = await context.newPage();
        isOpening = false;
        page.setDefaultTimeout(5_000);
        page.on('pageerror', ({ message }) => void errors.push(message.slice(0, 300)));
        page.on('dialog', (dialog) => void dialog.accept().catch(() => undefined));
        await page.goto(url, { waitUntil: 'load', timeout: 20_000 });
        await sleep(SETTLE_MS * 4);
        for (const step of visit.open) await take(page, step);
        const called = () =>
          page.evaluate(
            (name) => [...((globalThis as unknown as Record<string, string[]>)[name] ?? [])],
            log,
          );
        const product = visit.buys?.product ?? null;
        results.push(await work({ page, called, errors, refused, product }, visit));
        if (index === visits.length - 1) break;
        // 離れるときに保存するゲームもあるので、別のページへ移ってから閉じる。
        await page.goto('about:blank').catch(() => undefined);
        await page.close();
      }
      return results;
    } finally {
      await context.close();
    }
  }
}

interface Game {
  page: Page;
  called: () => Promise<string[]>;
  errors: string[];
  refused: string[];
  product: string | null;
}

/** ここへは、誰もつながらない。ファイルを渡す仕組みを通らない通信(WebSocket、WebRTC など)の行き先にする。 */
const DEAD_END = 'http://127.0.0.1:9';
const LAUNCH_ARGS = [
  '--host-resolver-rules=MAP * ~NOTFOUND',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-domain-reliability',
  '--disable-features=WebRtcHideLocalIpsWithMdns,OptimizationHints,MediaRouter',
  '--no-first-run',
  // 自動で動かしている印を出さない。確認のときだけ正しく動くゲームを、作りにくくする。
  '--disable-blink-features=AutomationControlled',
];

/** ms のうちに終わらなければ失敗にする。止まったページは、ブラウザを閉じて片付ける。 */
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('the game did not finish')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function answer(
  route: Route,
  {
    url,
    sdkUrl,
    sdk,
    fetchFile,
    budget,
    refused,
  }: Pick<RunRequest, 'url' | 'sdkUrl'> & {
    sdk: string;
    fetchFile: FetchFile;
    budget: { left: number };
    refused: string[];
  },
): Promise<void> {
  const request = route.request();
  const headers = {
    // Cookie 付きの頼みでも、本物の画面と同じように読めるようにする。
    'access-control-allow-origin': (await request.headerValue('origin')) ?? '*',
    'access-control-allow-credentials': 'true',
    'access-control-allow-headers': 'content-type',
  };
  const decision = decide({ method: request.method(), url: request.url() }, { url, sdkUrl });
  try {
    if (decision === 'sdk') {
      return await route.fulfill({ headers, contentType: 'text/javascript', body: sdk });
    }
    if (decision === 'ignore') {
      const isScript = request.resourceType() === 'script';
      const contentType = isScript ? 'text/javascript' : 'application/json';
      return await route.fulfill({ headers, contentType, body: NOTHING });
    }
    budget.left -= 1;
    if (decision === 'refuse' || budget.left < 0) {
      refused.push(request.url());
      return await route.abort('blockedbyclient');
    }
    const file = await fetchFile(request.url());
    if (!file) return await route.fulfill({ headers, status: 404 });
    await route.fulfill({
      ...{ headers, contentType: file.contentType, body: Buffer.from(file.body) },
    });
  } catch {
    await route.abort('failed').catch(() => undefined);
  }
}

const buttons = (page: Page) => page.locator(BUTTONS).filter({ visible: true });

/** 買うボタンの場所。見つからなければ index は null、もう買っていたら -1。called は、探す間に頼まれた商品。 */
interface Search {
  index: number | null;
  called: string[];
}

/** 買うボタンが上から何番目かを調べる。ほかのボタンも押すので、調べたページは捨てる。 */
async function scout({ page, called, product }: Game): Promise<Search> {
  const bought = async () => product !== null && (await called()).includes(product);
  if (await bought()) return { index: -1, called: await called() };
  const count = Math.min(await buttons(page).count(), MAX_BUTTONS);
  for (let index = 0; index < count; index += 1) {
    await buttons(page)
      .nth(index)
      .click({ timeout: 1_000 })
      .catch(() => undefined);
    await sleep(SETTLE_MS);
    if (await bought()) return { index, called: await called() };
  }
  return { index: null, called: await called() };
}

async function play(
  { page, called, errors, refused }: Game,
  { use }: Trial,
  search: Search | null,
): Promise<Trace> {
  const index = search?.index ?? null;
  if (index !== null && index >= 0) {
    await buttons(page)
      .nth(index)
      .click()
      .catch(() => undefined);
  }
  // 買わない回も同じだけ待ち、時間で動く絵の場所をそろえる。
  await sleep(SETTLE_MS * 2);
  const moments: Moment[] = [];
  let screen = '';
  const look = async () => {
    await letGo(page);
    const frames: string[] = [];
    for (let i = 0; i < FRAMES; i += 1) {
      if (i > 0) await sleep(FRAME_MS);
      frames.push((await page.screenshot({ type: 'png' })).toString('base64'));
    }
    screen = frames[0] ?? '';
    moments.push({
      lines: await visibleLines(page),
      cells: stillCells(await cellsOf(page, frames)),
    });
  };
  await look();
  for (const step of use) {
    await take(page, step);
    await look();
  }
  return {
    called: search?.index === null ? search.called : await called(),
    ...{ moments, errors: [...errors], refused: [...refused], screen },
  };
}

/** 押したボタンの色や枠の変わりを、品の効き目に数えないように、ボタンから離れる。 */
async function letGo(page: Page): Promise<void> {
  await page.mouse.move(0, 0);
  await page.evaluate(() => {
    const { activeElement } = document;
    if (activeElement instanceof HTMLElement && activeElement.matches('button, a, [role=button]')) {
      activeElement.blur();
    }
  });
}

const visibleLines = async (page: Page) =>
  (await page.locator('body').innerText())
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line !== '')
    .slice(0, 500);

/** 絵を升目に分け、それぞれの明るさを読む。ゲームのページに触れさせないように、別の空のページで数える。 */
async function cellsOf(page: Page, frames: string[]): Promise<number[][]> {
  const context = await page.context().browser()?.newContext();
  if (!context) return [];
  try {
    const blank = await context.newPage();
    return await blank.evaluate(
      async ({ sources, columns, rows }) =>
        Promise.all(
          sources.map(async (source) => {
            const image = new Image();
            image.src = `data:image/png;base64,${source}`;
            await image.decode();
            const canvas = new OffscreenCanvas(columns * 3, rows);
            const paint = canvas.getContext('2d');
            if (!paint) return [];
            // 3倍の幅に縮めて、横に並ぶ3つの点の R、G、B を1つずつ使う。色だけの違いも残る。
            paint.imageSmoothingQuality = 'high';
            paint.drawImage(image, 0, 0, columns * 3, rows);
            const { data } = paint.getImageData(0, 0, columns * 3, rows);
            const cells = { length: columns * 3 * rows };
            return Array.from(cells, (_, i) => data[i * 4 + (i % 3)] ?? 0);
          }),
        ),
      { sources: frames, ...GRID },
    );
  } finally {
    await context.close();
  }
}

async function take(page: Page, step: Step): Promise<void> {
  if (step.do === 'wait') return sleep(step.ms);
  for (let i = 0; i < step.times; i += 1) {
    const { width, height } = VIEW;
    if (step.do === 'click') {
      await page
        .locator(step.target)
        .first()
        .click({ timeout: 1_000 })
        .catch(() => undefined);
    } else if (step.do === 'tap') {
      await page.mouse.click(step.x * width, step.y * height);
    } else await page.keyboard.press(step.key);
    await sleep(SETTLE_MS);
  }
}

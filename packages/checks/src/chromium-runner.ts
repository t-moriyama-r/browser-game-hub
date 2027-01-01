import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Browser, Page, Route } from 'playwright-core';
import type { FetchedFile } from './files.ts';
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
import { BROWSER_SECRET_HEADER, LAUNCH_OPTIONS } from './launch.ts';
import { openedReply, openingIn, standInScript } from './stand-in.ts';
import { steadyScript } from './steady.ts';
import { readable } from './words.ts';

export { BROWSER_SECRET_HEADER };

const VIEW = { width: 1280, height: 800 };
const GRID = { columns: 64, rows: 40 };
const SETTLE_MS = 150;
const MAX_BUTTONS = 30;
/** 動いている所を見分けるために、続けて撮る枚数と間隔。 */
const FRAMES = 3;
const FRAME_MS = 70;
/** 残す写真のきれいさ(0〜1)。文字が読めて、1枚が100KBほどになる。 */
const JPEG_QUALITY = 0.7;
/** 同時にゲームへ返すファイルの数。大きいファイルを一度に頼まれても、場所を使いすぎないようにする。 */
const MAX_SENDING = 8;
const BUTTONS = 'button, [role=button], input[type=button], a';

/** 確認のために借りた、1回だけのブラウザ。 */
export interface BorrowedBrowser {
  /** ブラウザの住所(wss://)と、つなぐときに要るヘッダー。 */
  endpoint: string;
  headers: Record<string, string>;
  /** 機械ごと捨てる。 */
  discard: () => Promise<void>;
}

export interface ChromiumOptions {
  /** window に置く SDK の名前。 */
  globalName: string;
  /** Chromium。この機械の置き場所か、createBrowserHost を動かしている別の入れ物の住所(ws://)。 */
  browser:
    | { executablePath: string; sandbox?: boolean }
    | { endpoint: string; secret: string }
    | { borrow: () => Promise<BorrowedBrowser>; onError: (error: unknown) => void };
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
 * 確認のたびに新しく立ち上げる。本番では、鍵を持たない別の入れ物で動かし、そこへつなぐ。
 */
export class ChromiumRunner implements Runner {
  readonly name = 'chromium';
  readonly #options: Required<ChromiumOptions>;

  constructor(options: ChromiumOptions) {
    this.#options = {
      ...{ timeoutMs: 600_000, trialMs: 60_000, parallel: 3, maxRequests: 2_000 },
      ...options,
    };
  }

  /** 新しいブラウザと、その片付け。片付けは、つなげなかったときも、確認の途中で失敗したときも動かす。 */
  async #launch(): Promise<{ browser: Browser; close: () => Promise<void> }> {
    const { browser: from } = this.#options;
    if (!('borrow' in from)) {
      const browser = await this.#start(from);
      return { browser, close: () => browser.close() };
    }
    const { endpoint, headers, discard: giveBack } = await from.borrow();
    // 捨てそこねても、終わった確認や、もとの誤りは捨てない。残った機械は、置き場所の側の時間切れで止まる。
    const discard = () => giveBack().catch(from.onError);
    try {
      const { chromium } = await import('playwright-core');
      const browser = await chromium.connect(endpoint, { timeout: 60_000, headers });
      return { browser, close: () => browser.close().finally(discard) };
    } catch (error) {
      await discard();
      throw error;
    }
  }

  async #start(
    browser: Exclude<ChromiumOptions['browser'], { borrow: unknown }>,
  ): Promise<Browser> {
    // 大きいので、ブラウザを使う役だけが読む。
    const { chromium } = await import('playwright-core');
    if ('endpoint' in browser) {
      // 住所に入れると、つなげなかったときの誤りの文に出てしまう。
      const headers = { [BROWSER_SECRET_HEADER]: browser.secret };
      return chromium.connect(browser.endpoint, { timeout: 60_000, headers });
    }
    const { executablePath, sandbox = true } = browser;
    return chromium.launch({ ...LAUNCH_OPTIONS, executablePath, chromiumSandbox: sandbox });
  }

  /** ブラウザを使えるかを、起動のときに確かめる。閉じ込める仕組みを止めている置き場所では、失敗する。 */
  async probe(): Promise<void> {
    const { close } = await this.#launch();
    await close();
  }

  async run(request: RunRequest): Promise<Trace[]> {
    const { timeoutMs, trialMs, parallel, maxRequests } = this.#options;
    const { browser, close } = await this.#launch();
    // 終わらないゲームでも、時間が来たらブラウザごと閉じる。
    const timer = setTimeout(() => void browser.close(), timeoutMs);
    const budget = { left: maxRequests, send: queueOf(MAX_SENDING) };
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
      await close();
    }
  }

  /**
   * Cookie も保存も無い、まっさらなブラウザで、visits を順に開いて work をする。
   * 2回目からは、ゲームが保存したものが残っている。
   */
  async #open<T>(
    browser: Browser,
    { url, sdkUrls, fetchFile, openFile }: RunRequest,
    visits: Trial[],
    budget: Budget,
    work: (game: Game, visit: Trial) => Promise<T>,
  ): Promise<T[]> {
    const [first] = visits;
    if (!first) return [];
    const context = await browser.newContext({
      ...{ viewport: VIEW, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' },
      ...{ serviceWorkers: 'block', acceptDownloads: false, permissions: [] },
    });
    let [sdk, log] = ['', ''];
    let now = first;
    let [refused, asked, cut]: [string[], string[], string[]] = [[], [], []];
    let isOpening = false;
    try {
      await context.addInitScript(steadyScript(first.seed, first.now));
      await context.route('**/*', (route) =>
        answer(route, {
          ...{ url, sdkUrls, sdk, log, visit: now, fetchFile, openFile, budget, refused },
          ...{ files: asked, cut },
        }),
      );
      // ゲームが開いた別のページは使わない。
      context.on('page', (page) => void (isOpening ? null : page.close()));
      const results: T[] = [];
      for (const [index, visit] of visits.entries()) {
        log = `log${randomBytes(8).toString('hex')}`;
        now = visit;
        sdk = standInScript(this.#options.globalName, log, visit);
        [refused, asked, cut] = [[], [], []];
        const seen = refused;
        const errors: string[] = [];
        isOpening = true;
        const page = await context.newPage();
        isOpening = false;
        page.setDefaultTimeout(5_000);
        page.on(
          'pageerror',
          ({ message }) => void errors.push(readable(message.slice(0, 1_000), 300)),
        );
        page.on('websocket', (socket) => void seen.push(socket.url()));
        page.on('dialog', (dialog) => void dialog.accept().catch(() => undefined));
        await page.goto(url, { waitUntil: 'load', timeout: 20_000 });
        await sleep(SETTLE_MS * 4);
        const missed: Step[] = [];
        for (const step of visit.open) if (!(await take(page, step))) missed.push(step);
        const called = () =>
          page.evaluate(
            (name) => [...((globalThis as unknown as Record<string, string[]>)[name] ?? [])],
            log,
          );
        const product = visit.buys?.product ?? null;
        results.push(
          await work({ page, called, errors, refused, asked, cut, product, missed }, visit),
        );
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
  cut: string[];
  asked: string[];
  product: string | null;
  /** 押す要素が見つからなかった手順。 */
  missed: Step[];
}

interface Budget {
  /** 取りに行ける残りの数。 */
  left: number;
  send: ReturnType<typeof queueOf>;
}

/** 同時に動かす数を max までにする。あとから来たものは、頼まれた順に待つ。 */
function queueOf(max: number) {
  const waiting: (() => void)[] = [];
  let running = 0;
  return async (work: () => Promise<void>): Promise<void> => {
    if (running >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else running += 1;
    try {
      await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}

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
    sdkUrls,
    sdk,
    log,
    visit,
    fetchFile,
    openFile,
    budget,
    refused,
    cut,
    files,
  }: Omit<RunRequest, 'trials'> & {
    sdk: string;
    log: string;
    visit: Trial;
    budget: Budget;
    refused: string[];
    cut: string[];
    files: string[];
  },
): Promise<void> {
  const request = route.request();
  const headers = {
    // Cookie 付きの頼みでも、本物の画面と同じように読めるようにする。
    'access-control-allow-origin': (await request.headerValue('origin')) ?? '*',
    'access-control-allow-credentials': 'true',
    'access-control-allow-headers': 'content-type',
  };
  const opening = openingIn(request.url(), log, visit);
  const asked = opening?.url ?? request.url();
  const decision = decide({ method: request.method(), url: asked }, { url, sdkUrls });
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
      refused.push(asked);
      if (decision !== 'refuse') cut.push(asked);
      return await route.abort('blockedbyclient');
    }
    if (!opening) files.push(asked);
    const { status, file } = opening
      ? openedReply(await openFile(asked, opening.owned))
      : filed(await fetchFile(asked));
    // 場所を使うのは、返すときの写し。サイトから届くのを待つ間は、並ばせない。
    await budget.send(() =>
      route.fulfill({
        ...{ headers, status },
        ...(file && { contentType: file.contentType, body: Buffer.from(file.body) }),
      }),
    );
  } catch {
    await route.abort('failed').catch(() => undefined);
  }
}

const filed = (file: FetchedFile | null) => (file ? { status: 200, file } : { status: 404 });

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
  { page, called, errors, refused, asked, cut, missed }: Game,
  { use, onShot }: Trial,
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
  const look = async (step: number, isMissed: boolean) => {
    await letGo(page);
    const frames: string[] = [];
    for (let i = 0; i < FRAMES; i += 1) {
      if (i > 0) await sleep(FRAME_MS);
      frames.push((await page.screenshot({ type: 'png' })).toString('base64'));
    }
    screen = frames[0] ?? '';
    const lines = await visibleLines(page);
    const { cells, jpeg } = await readFrames(page, frames, onShot !== undefined);
    moments.push({ lines, cells: stillCells(cells) });
    if (jpeg) onShot?.({ step, isMissed, jpeg: Buffer.from(jpeg, 'base64') });
  };
  await look(0, false);
  for (const [index, step] of use.entries()) {
    const isThere = await take(page, step);
    if (!isThere) missed.push(step);
    await look(index + 1, !isThere);
  }
  return {
    called: search?.index === null ? search.called : await called(),
    ...{ moments, errors: [...errors], refused: [...refused], asked: [...asked], screen },
    cut: [...cut],
    missed: missed.length,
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

/**
 * 絵を升目に分け、それぞれの明るさを読む。ゲームのページに触れさせないように、別の空のページで数える。
 * isKept なら、1枚目を写真にもする。写真にできなくても、確かめるほうは続ける。
 */
async function readFrames(
  page: Page,
  frames: string[],
  isKept: boolean,
): Promise<{ cells: number[][]; jpeg: string | null }> {
  const context = await page.context().browser()?.newContext();
  if (!context) return { cells: [], jpeg: null };
  try {
    const blank = await context.newPage();
    return await blank.evaluate(
      async ({ sources, columns, rows, quality }) => {
        const photograph = async (source: string) => {
          const image = new Image();
          image.src = `data:image/png;base64,${source}`;
          await image.decode();
          const canvas = new OffscreenCanvas(image.width, image.height);
          canvas.getContext('2d')?.drawImage(image, 0, 0);
          const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
          const bytes = new Uint8Array(await blob.arrayBuffer());
          let text = '';
          for (const byte of bytes) text += String.fromCharCode(byte);
          return btoa(text);
        };
        const [first] = sources;
        const jpeg = quality > 0 && first ? await photograph(first).catch(() => null) : null;
        const cells = await Promise.all(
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
        );
        return { cells, jpeg };
      },
      { sources: frames, ...GRID, quality: isKept ? JPEG_QUALITY : 0 },
    );
  } finally {
    await context.close();
  }
}

/** 操作を1つする。押す要素が初めから見つからなければ false。 */
async function take(page: Page, step: Step): Promise<boolean> {
  if (step.do === 'wait') {
    await sleep(step.ms);
    return true;
  }
  let isThere = true;
  for (let i = 0; i < step.times; i += 1) {
    const { width, height } = VIEW;
    if (step.do === 'click') {
      await page
        .locator(step.target)
        .first()
        .click({ timeout: 1_000 })
        .catch(() => (isThere &&= i > 0));
    } else if (step.do === 'tap') {
      await page.mouse.click(step.x * width, step.y * height);
    } else await page.keyboard.press(step.key);
    await sleep(SETTLE_MS);
  }
  return isThere;
}

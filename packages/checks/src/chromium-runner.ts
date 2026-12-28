import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium, type Browser, type Page, type Route } from 'playwright-core';
import type { FetchFile } from './files.ts';
import type { Step } from './reviewer.ts';
import type { Moment, Runner, RunRequest, Trace, Trial } from './runner.ts';
import { standInScript } from './stand-in.ts';

const VIEW = { width: 1280, height: 800 };
const GRID = { columns: 64, rows: 40 };
const SETTLE_MS = 150;
const MAX_BUTTONS = 30;
const BUTTONS = 'button, [role=button], input[type=button], a';

/** 部品の配布に広く使われていて、送った内容を受け取らない所。ゲームのサイトのほかは、ここだけを読ませる。 */
const LIBRARY_HOSTS = new Set([
  ...['cdn.jsdelivr.net', 'unpkg.com', 'cdnjs.cloudflare.com', 'esm.sh', 'code.jquery.com'],
  ...['ajax.googleapis.com', 'fonts.googleapis.com', 'fonts.gstatic.com'],
]);

export interface ChromiumOptions {
  /** window に置く SDK の名前。 */
  globalName: string;
  /** Chromium の置き場所。 */
  executablePath: string;
  /** Chromium 自身の隔離。切ってよいのは、使い捨ての入れ物ごと隔離しているときだけ。 */
  sandbox?: boolean;
  /** ゲーム1本を確かめるのに使ってよい時間。 */
  timeoutMs?: number;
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
    this.#options = { sandbox: true, timeoutMs: 180_000, maxRequests: 2_000, ...options };
  }

  async run(request: RunRequest): Promise<Trace[]> {
    const { executablePath, sandbox, timeoutMs, maxRequests } = this.#options;
    const browser = await chromium.launch({
      ...{ executablePath, chromiumSandbox: sandbox, headless: true },
      env: { PATH: '/usr/bin:/bin', LANG: 'ja_JP.UTF-8' },
      args: LAUNCH_ARGS,
      proxy: { server: DEAD_END, bypass: '<-loopback>' },
    });
    // 終わらないゲームでも、時間が来たらブラウザごと閉じる。
    const timer = setTimeout(() => void browser.close(), timeoutMs);
    const budget = { left: maxRequests };
    try {
      const traces: Trace[] = [];
      for (const trial of request.trials) {
        const buyer =
          trial.buys && (await this.#open(browser, request, trial, budget, (game) => scout(game)));
        traces.push(
          await this.#open(browser, request, trial, budget, (game) => play(game, trial, buyer)),
        );
      }
      return traces;
    } finally {
      clearTimeout(timer);
      await browser.close();
    }
  }

  /** Cookie も保存も無い、まっさらなページを開いて work をする。 */
  async #open<T>(
    browser: Browser,
    { url, sdkUrl, fetchFile }: RunRequest,
    trial: Trial,
    budget: { left: number },
    work: (game: Game) => Promise<T>,
  ): Promise<T> {
    const log = `log${randomBytes(8).toString('hex')}`;
    const sdk = standInScript(this.#options.globalName, log, trial);
    const context = await browser.newContext({
      ...{ viewport: VIEW, locale: 'ja-JP', timezoneId: 'Asia/Tokyo' },
      ...{ serviceWorkers: 'block', acceptDownloads: false, permissions: [] },
    });
    const errors: string[] = [];
    try {
      await context.route('**/*', (route) =>
        answer(route, { url, sdkUrl, sdk, fetchFile, budget }),
      );
      const page = await context.newPage();
      page.setDefaultTimeout(5_000);
      page.on('pageerror', ({ message }) => void errors.push(message.slice(0, 300)));
      page.on('dialog', (dialog) => void dialog.accept().catch(() => undefined));
      // 開いた別のページは使わない。
      context.on('page', (other) => {
        if (other !== page) void other.close();
      });
      await page.goto(url, { waitUntil: 'load', timeout: 20_000 });
      await sleep(SETTLE_MS * 4);
      for (const step of trial.open) await take(page, step);
      const called = () =>
        page.evaluate(
          (name) => [...((globalThis as unknown as Record<string, string[]>)[name] ?? [])],
          log,
        );
      return await work({ page, called, errors, product: trial.buys?.product ?? null });
    } finally {
      await context.close();
    }
  }
}

interface Game {
  page: Page;
  called: () => Promise<string[]>;
  errors: string[];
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
];

export type Decision = 'sdk' | 'fetch' | 'refuse';

/** ゲームが頼んできた通信を、どうするか。読むだけの頼みを、ゲームのサイトと部品の配布元にだけ許す。 */
export function decide(
  { method, url: asked }: { method: string; url: string },
  { url, sdkUrl }: Pick<RunRequest, 'url' | 'sdkUrl'>,
): Decision {
  if (method !== 'GET' || !URL.canParse(asked)) return 'refuse';
  if (asked === sdkUrl) return 'sdk';
  const { origin, protocol, hostname, port } = new URL(asked);
  if (origin === new URL(url).origin) return 'fetch';
  return protocol === 'https:' && port === '' && LIBRARY_HOSTS.has(hostname) ? 'fetch' : 'refuse';
}

async function answer(
  route: Route,
  {
    url,
    sdkUrl,
    sdk,
    fetchFile,
    budget,
  }: Pick<RunRequest, 'url' | 'sdkUrl'> & {
    sdk: string;
    fetchFile: FetchFile;
    budget: { left: number };
  },
): Promise<void> {
  const request = route.request();
  const headers = { 'access-control-allow-origin': '*' };
  const decision = decide({ method: request.method(), url: request.url() }, { url, sdkUrl });
  try {
    if (decision === 'sdk') {
      return await route.fulfill({ headers, contentType: 'text/javascript', body: sdk });
    }
    budget.left -= 1;
    if (decision === 'refuse' || budget.left < 0) return await route.abort('blockedbyclient');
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

/** 買うボタンが上から何番目かを調べる。なければ null。ほかのボタンも押すので、調べたページは捨てる。 */
async function scout({ page, called, product }: Game): Promise<number | null> {
  const bought = async () => product !== null && (await called()).includes(product);
  if (await bought()) return -1;
  const count = Math.min(await buttons(page).count(), MAX_BUTTONS);
  for (let index = 0; index < count; index += 1) {
    await buttons(page)
      .nth(index)
      .click({ timeout: 1_000 })
      .catch(() => undefined);
    await sleep(SETTLE_MS);
    if (await bought()) return index;
  }
  return null;
}

/** buyer が -1 なら、画面を開くまでの操作の中で、もう買っている。 */
async function play(
  { page, called, errors }: Game,
  { use }: Trial,
  buyer: number | null,
): Promise<Trace> {
  if (buyer !== null && buyer >= 0) {
    await buttons(page)
      .nth(buyer)
      .click()
      .catch(() => undefined);
    await sleep(SETTLE_MS * 2);
  }
  const moments: Moment[] = [];
  let screen = '';
  const look = async () => {
    const shot = (await page.screenshot({ type: 'png' })).toString('base64');
    screen = shot;
    moments.push({ lines: await visibleLines(page), cells: await cellsOf(page, shot) });
  };
  await look();
  for (const step of use) {
    await take(page, step);
    await look();
  }
  return { called: await called(), moments, errors: [...errors], screen };
}

const visibleLines = async (page: Page) =>
  (await page.locator('body').innerText())
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line !== '')
    .slice(0, 500);

/** 絵を升目に分け、それぞれの明るさを読む。ゲームのページに触れさせないように、別の空のページで数える。 */
async function cellsOf(page: Page, png: string): Promise<number[]> {
  const context = await page.context().browser()?.newContext();
  if (!context) return [];
  try {
    const blank = await context.newPage();
    return await blank.evaluate(
      async ({ source, columns, rows }) => {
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
        return Array.from({ length: columns * 3 * rows }, (_, i) => data[i * 4 + (i % 3)] ?? 0);
      },
      { source: png, ...GRID },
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

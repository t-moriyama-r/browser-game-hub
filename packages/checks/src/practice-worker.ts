/** practice-runner.ts が、別のスレッドで動かす。 */
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { inspect as inspectValue } from 'node:util';
import { parentPort, workerData } from 'node:worker_threads';
import { CookieJar, JSDOM, VirtualConsole, requestInterceptor, type DOMWindow } from 'jsdom';
import type { FetchAsk, FetchReply, PracticeWork } from './practice-runner.ts';
import type { Step } from './reviewer.ts';
import { lastOf, visitsOf, type Moment, type Trace, type Trial } from './runner.ts';
import { decide, NOTHING } from './network.ts';
import { openingIn, standInScript } from './stand-in.ts';
import { steadyScript } from './steady.ts';

const LOAD_MS = 3_000;
const SETTLE_MS = 60;
const MAX_BUTTONS = 30;

if (!parentPort) throw new Error('this file runs in a worker');
const port = parentPort;
const { url, sdkUrls, globalName, trials } = workerData as PracticeWork;

/** 通信は、本体に頼む。 */
const waiting = new Map<number, (reply: FetchReply) => void>();
port.on('message', (reply: FetchReply) => {
  waiting.get(reply.id)?.(reply);
  waiting.delete(reply.id);
});
let asked = 0;
const ask = (request: Omit<FetchAsk, 'id'>) => {
  const id = (asked += 1);
  return new Promise<FetchReply>((resolve) => {
    waiting.set(id, resolve);
    port.postMessage({ fetch: { id, ...request } });
  });
};
const fetchFile = async (address: string) => (await ask({ url: address })).file;

/** 開いているページと、そこで出た誤り。受け止められなかった Promise は、どのページのものかを型で見分ける。 */
const pages = new Map<DOMWindow, string[]>();
process.on('unhandledRejection', (reason, promise) => {
  for (const [window, errors] of pages) {
    const { Promise: Own } = window as unknown as typeof globalThis;
    if (promise instanceof Own) errors.push(inspectValue(reason));
  }
});

async function run(): Promise<Trace[]> {
  return Promise.all(
    trials.map(async (trial) => {
      const buyer = trial.buys && (await open(trial, emptyStore(), findBuyer));
      const store = emptyStore();
      const traces: Trace[] = [];
      for (const visit of visitsOf(trial)) {
        traces.push(await open(visit, store, (page) => play(page, visit, visit.buys && buyer)));
      }
      return lastOf(traces);
    }),
  );
}

/** ブラウザが、ページを閉じても覚えているもの。 */
interface Store {
  cookieJar: CookieJar;
  local: [string, string][];
}

const emptyStore = (): Store => ({ cookieJar: new CookieJar(), local: [] });

/** 新しいページを開いて work をする。store に残っているものは、前に開いたときの続きになる。 */
async function open<T>(trial: Trial, store: Store, work: (page: Page) => Promise<T>): Promise<T> {
  const [refused, files]: [string[], string[]] = [[], []];
  const log = `log${randomBytes(8).toString('hex')}`;
  const errors: string[] = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => {
    // 用意していない機能を呼んだだけなら、ゲームの誤りではない。
    const { type } = error as Error & { type?: string };
    if (type !== 'not-implemented') errors.push(error.message);
  });
  const page = await fetchFile(url);
  if (!page) throw new Error('the page does not exist');
  const dom = new JSDOM(page.body, {
    ...{ url, contentType: 'text/html', runScripts: 'dangerously', virtualConsole },
    ...{ pretendToBeVisual: true, cookieJar: store.cookieJar },
    beforeParse: (window) => {
      window.eval(steadyScript(trial.seed, trial.now));
      for (const [key, value] of store.local) window.localStorage.setItem(key, value);
      // jsdom にはない。読むだけの頼みに答え、断ったものを書いておく。
      Object.assign(window, { fetch: fetchFor(window, { trial, log, refused, files }) });
    },
    resources: {
      interceptors: [answerWith(standInScript(globalName, log, trial), refused, files)],
    },
  });
  const { window } = dom;
  pages.set(window, errors);
  try {
    await Promise.race([
      new Promise((resolve) => window.addEventListener('load', resolve)),
      sleep(LOAD_MS),
    ]);
    await sleep(SETTLE_MS);
    const { document } = window;
    const called = () => (window as unknown as Record<string, string[]>)[log] ?? [];
    const missed: Step[] = [];
    for (const step of trial.open) if (!(await take(document, step))) missed.push(step);
    const product = trial.buys?.product ?? null;
    return await work({ document, called, errors, refused, asked: files, product, missed });
  } finally {
    pages.delete(window);
    store.local = Object.entries(window.localStorage) as Store['local'];
    window.close();
  }
}

const fetchFor = (
  window: DOMWindow,
  { trial, log, refused, files }: { trial: Trial; log: string; refused: string[]; files: string[] },
) => {
  const load = async (input: string | URL, init?: { method?: string }) => {
    const { href } = new URL(String(input), url);
    const opening = openingIn(href, log, trial);
    const address = opening?.url ?? href;
    const request = { method: init?.method?.toUpperCase() ?? 'GET', url: address };
    const decision = decide(request, { url, sdkUrls });
    if (decision === 'ignore') return new Response(NOTHING);
    if (decision !== 'fetch') {
      refused.push(address);
      throw new window.TypeError('Failed to fetch');
    }
    if (opening) {
      const { owned } = opening;
      const { status = 404, file: opened } = await ask({ url: address, owned });
      const headers = opened ? { 'content-type': opened.contentType } : {};
      return new Response(opened && new Uint8Array(opened.body), { status, headers });
    }
    files.push(address);
    const file = await fetchFile(address);
    return new Response(file && new Uint8Array(file.body), { status: file ? 200 : 404 });
  };
  // ページの Promise で返し、受け止められなかった失敗を、ページの誤りとして数えられるようにする。
  const { Promise: Own } = window as unknown as typeof globalThis;
  return (...request: Parameters<typeof load>) =>
    new Own<Response>((resolve, reject) => void load(...request).then(resolve, reject));
};

const answerWith = (sdk: string, refused: string[], files: string[]) =>
  requestInterceptor(async (request) => {
    const headers = { 'content-type': 'text/javascript' };
    const decision = decide(request, { url, sdkUrls });
    if (decision === 'sdk') return new Response(sdk, { headers });
    if (decision === 'ignore') return new Response(NOTHING, { headers });
    if (decision === 'refuse') {
      refused.push(request.url);
      return new Response('', { headers });
    }
    files.push(request.url);
    const file = await fetchFile(request.url);
    if (!file) return new Response('', { status: 404 });
    return new Response(new Uint8Array(file.body), {
      headers: { 'content-type': file.contentType },
    });
  });

interface Page {
  document: Document;
  /** これまでに購入を頼まれた商品。 */
  called: () => string[];
  errors: string[];
  refused: string[];
  asked: string[];
  product: string | null;
  /** 押す要素が見つからなかった手順。 */
  missed: Step[];
}

/** 買うボタンの場所。見つからなければ index は null。called は、探す間に頼まれた商品。 */
interface Search {
  index: number | null;
  called: string[];
}

/** 買うボタンが上から何番目かを調べる。ほかのボタンも押すので、調べたページは捨てる。 */
async function findBuyer({ document, called, product }: Page): Promise<Search> {
  for (const [index, node] of buttons(document).slice(0, MAX_BUTTONS).entries()) {
    node.click();
    await sleep(SETTLE_MS);
    if (product !== null && called().includes(product)) return { index, called: [...called()] };
  }
  return { index: null, called: [...called()] };
}

async function play(
  { document, called, errors, refused, asked, missed }: Page,
  { use }: Trial,
  search: Search | null,
): Promise<Trace> {
  if (search && search.index !== null) {
    buttons(document)[search.index]?.click();
    await sleep(SETTLE_MS);
  }
  const moments: Moment[] = [look(document)];
  for (const step of use) {
    if (!(await take(document, step))) missed.push(step);
    moments.push(look(document));
  }
  return {
    called: [...(search?.index === null ? search.called : called())],
    ...{ moments, errors: [...errors], refused: [...refused], asked: [...asked], screen: null },
    missed: missed.length,
  };
}

const buttons = (document: Document) =>
  [
    ...document.querySelectorAll<HTMLElement>('button, [role=button], input[type=button], a'),
  ].filter((node) => isVisible(node) && !node.matches(':disabled'));

/** 操作を1つする。押す要素が初めから見つからなければ false。 */
async function take(document: Document, step: Step): Promise<boolean> {
  if (step.do === 'wait') {
    await sleep(step.ms);
    return true;
  }
  const isThere = step.do !== 'click' || find(document, step.target) !== null;
  for (let i = 0; i < step.times; i += 1) {
    if (step.do === 'click') find(document, step.target)?.click();
    if (step.do === 'press' && document.defaultView) {
      const { KeyboardEvent } = document.defaultView as unknown as typeof globalThis & {
        KeyboardEvent: typeof globalThis.KeyboardEvent;
      };
      const key = step.key === 'Space' ? ' ' : step.key;
      for (const type of ['keydown', 'keyup']) {
        document.body.dispatchEvent(
          new KeyboardEvent(type, { key, code: step.key, bubbles: true }),
        );
      }
    }
    await sleep(SETTLE_MS);
  }
  return isThere;
}

function find(document: Document, target: string): HTMLElement | null {
  try {
    const node = document.querySelector<HTMLElement>(target);
    return node && isVisible(node) ? node : null;
  } catch {
    return null;
  }
}

const isVisible = (node: Element): boolean => {
  for (let at: Element | null = node; at; at = at.parentElement) {
    const { display, visibility } = node.ownerDocument.defaultView?.getComputedStyle(at) ?? {};
    if (display === 'none' || visibility === 'hidden' || at.hasAttribute('hidden')) return false;
  }
  return true;
};

const INLINE = new Set(['A', 'B', 'I', 'EM', 'STRONG', 'SPAN', 'SMALL', 'CODE', 'LABEL', 'U', 'S']);
const SILENT = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'HEAD']);

/** 画面に出ている文を、1行ずつ読む。 */
function look(document: Document): Moment {
  const lines: string[] = [];
  let line = '';
  const flush = () => {
    const text = line.replace(/\s+/g, ' ').trim();
    if (text !== '') lines.push(text);
    line = '';
  };
  const read = (node: Node) => {
    if (node.nodeType === 3) line += node.nodeValue ?? '';
    if (node.nodeType !== 1) return;
    const element = node as Element;
    if (SILENT.has(element.tagName) || !isVisible(element)) return;
    const inline = INLINE.has(element.tagName);
    if (!inline) flush();
    element.childNodes.forEach(read);
    if (!inline) flush();
  };
  read(document.body);
  flush();
  return { lines, cells: [] };
}

port.postMessage({ traces: await run() });

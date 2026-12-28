/** practice-runner.ts が、別のスレッドで動かす。 */
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { inspect as inspectValue } from 'node:util';
import { parentPort, workerData } from 'node:worker_threads';
import { JSDOM, VirtualConsole, requestInterceptor, type DOMWindow } from 'jsdom';
import type { FetchedFile } from './files.ts';
import type { FetchReply, PracticeWork } from './practice-runner.ts';
import type { Step } from './reviewer.ts';
import type { Moment, Trace, Trial } from './runner.ts';
import { standInScript } from './stand-in.ts';

const LOAD_MS = 3_000;
const SETTLE_MS = 60;
const MAX_BUTTONS = 30;

if (!parentPort) throw new Error('this file runs in a worker');
const port = parentPort;
const { url, sdkUrl, globalName, trials } = workerData as PracticeWork;

/** 通信は、本体に頼む。 */
const waiting = new Map<number, (reply: FetchReply) => void>();
port.on('message', (reply: FetchReply) => {
  waiting.get(reply.id)?.(reply);
  waiting.delete(reply.id);
});
let asked = 0;
async function fetchFile(address: string): Promise<FetchedFile | null> {
  const id = (asked += 1);
  const { file } = await new Promise<FetchReply>((resolve) => {
    waiting.set(id, resolve);
    port.postMessage({ fetch: { id, url: address } });
  });
  return file;
}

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
      const buyer = trial.buys && (await open(trial, findBuyer));
      return open(trial, (page) => play(page, trial, buyer));
    }),
  );
}

/** まっさらなページを開いて work をする。 */
async function open<T>(trial: Trial, work: (page: Page) => Promise<T>): Promise<T> {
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
    pretendToBeVisual: true,
    resources: { interceptors: [answerWith(standInScript(globalName, log, trial))] },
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
    for (const step of trial.open) await take(document, step);
    return await work({ document, called, errors, product: trial.buys?.product ?? null });
  } finally {
    pages.delete(window);
    window.close();
  }
}

const answerWith = (sdk: string) =>
  requestInterceptor(async (request) => {
    const headers = { 'content-type': 'text/javascript' };
    if (request.url === sdkUrl) return new Response(sdk, { headers });
    if (new URL(request.url).origin !== new URL(url).origin) return new Response('', { headers });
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
  product: string | null;
}

/** 買うボタンが上から何番目かを調べる。なければ null。ほかのボタンも押すので、調べたページは捨てる。 */
async function findBuyer({ document, called, product }: Page): Promise<number | null> {
  for (const [index, node] of buttons(document).slice(0, MAX_BUTTONS).entries()) {
    node.click();
    await sleep(SETTLE_MS);
    if (product !== null && called().includes(product)) return index;
  }
  return null;
}

async function play(
  { document, called, errors }: Page,
  { use }: Trial,
  buyer: number | null,
): Promise<Trace> {
  if (buyer !== null) {
    buttons(document)[buyer]?.click();
    await sleep(SETTLE_MS);
  }
  const moments: Moment[] = [look(document)];
  for (const step of use) {
    await take(document, step);
    moments.push(look(document));
  }
  return { called: [...called()], moments, errors: [...errors], screen: null };
}

const buttons = (document: Document) =>
  [
    ...document.querySelectorAll<HTMLElement>('button, [role=button], input[type=button], a'),
  ].filter((node) => isVisible(node) && !node.matches(':disabled'));

async function take(document: Document, step: Step): Promise<void> {
  if (step.do === 'wait') return void (await sleep(step.ms));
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

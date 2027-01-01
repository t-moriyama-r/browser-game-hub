/**
 * ブラウザの代わり。ゲームの HTML を jsdom で開き、script タグで本物の SDK を読み込ませる。
 * jsdom はウィンドウどうしの通信でオリジンを付けないので、そこだけを本物のブラウザの決まりに合わせて補う。
 */
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM, requestInterceptor, VirtualConsole } from 'jsdom';
import { onTestFinished } from 'vitest';
import type { createApp } from '@game-api/api';
import { SDK_PATH } from '@game-api/contracts';
import { sdkWith } from '@game-api/server';
import type { GameSdk } from '@game-api/sdk';
import { SDK_GLOBAL } from '@game-api/sdk/service';
import {
  attachGame,
  createScreenApi,
  servePage,
  servePopup,
  type HostOptions,
  type PurchaseScreen,
} from '@game-api/sdk/host';

import { giveStorage, type Devices } from './indexed-db.ts';

export const SERVICE = 'https://pay.test';

/** ゲームのページに読み込まれる、組み立てたあとの SDK。 */
export const sdkBundle = await build({
  entryPoints: [fileURLToPath(new URL('../../packages/sdk/src/browser.ts', import.meta.url))],
  ...{ bundle: true, write: false, format: 'iife', target: 'es2022' },
}).then((result) => result.outputFiles[0]?.text ?? '');

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
type FakeWindow = Window & { closed: boolean };

export interface PageOptions {
  app: ReturnType<typeof createApp>;
  html: string;
  /** ゲームのページの URL。 */
  url: string;
  /** ログインしている人。null ならログインしていない。 */
  user: { id: string | null };
  /** 購入画面の代わり。 */
  screen: PurchaseScreen;
  signIn?: HostOptions['signIn'];
  /** 「買ったものを戻す」の画面の代わり。省くと、そのまま戻す。 */
  restore?: HostOptions['restore'];
  /** 一覧に載せて開くときの、載せたゲーム。省くと、ゲームのサイトを直接開く。 */
  listed?: { gameId: string; origin: string };
  /** 遊ぶ人のブラウザの言葉。 */
  language?: string;
  /** ゲームのページが返すヘッダー。 */
  headers?: Record<string, string>;
  /** ゲームのページが、自分のヘッダーを読めないサイト。null なら通信ごと止められ、数字ならその番号で断られる。 */
  unreadable?: number | null;
  /** 小窓がブラウザに止められる回数。 */
  blockPopups?: number;
  /** ゲームのサイトに置いたファイル。場所ごとの中身。 */
  files?: Record<string, Uint8Array<ArrayBuffer>>;
  /** ページが、まだ途中までしか届いていない。finishLoading で届き終わる。 */
  isLoading?: boolean;
  /** 前に開いたときに、ブラウザに残ったもの。 */
  storage?: Storage;
  /** storage を写さずに使う。同じブラウザの、もう1つのタブ。 */
  isTab?: boolean;
  /** 保存を止めたブラウザ。 */
  noStorage?: boolean;
  wrapScreenFetch?: (fetch: Fetch) => Fetch;
}

/** ブラウザに残るもの。 */
export interface Storage {
  local: Record<string, string>;
  devices: Devices;
}
export const newStorage = (): Storage => ({ local: {}, devices: new Map() });

/** 送り主と宛先のオリジンの決まりを守る、ウィンドウの代わり。 */
function fakeWindow(origin: string): FakeWindow {
  const target = new EventTarget() as FakeWindow;
  return Object.assign(target, { closed: false, origin, close: () => (target.closed = true) });
}

function deliver(
  to: { window: EventTarget; origin: string; Event: typeof Event },
  from: { source: unknown; origin: string },
  [data, targetOrigin, ports = []]: [unknown, string, MessagePort[]?],
) {
  if (targetOrigin !== '*' && targetOrigin !== to.origin) return;
  queueMicrotask(() => {
    const event = Object.assign(new to.Event('message'), { data, ports, ...from });
    to.window.dispatchEvent(event);
  });
}

export async function openPage(options: PageOptions) {
  const { app, url, user, screen, listed } = options;
  const { origin } = new URL(url);
  const { local, devices } = options.storage ?? newStorage();
  const kept: Devices = options.isTab ? devices : new Map(devices);
  const published = await app.request('/.well-known/purchase-proof-keys.json');
  const proofKeys = (await published.json()) as { keys: JsonWebKey[] };
  const sdk = await sdkWith({ proofKeys: () => Promise.resolve(proofKeys) }, sdkBundle)();
  const requests: { method: string; path: string; token: string | null }[] = [];
  /** ゲームのサイトから読んだファイル。 */
  const files: string[] = [];
  const popups: FakeWindow[] = [];
  const cleanups: (() => void)[] = [];
  /** ゲームのページから、ページごと移動した先。 */
  const navigations: string[] = [];
  let attempts = 0;

  const gameFetch: Fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('origin', origin);
    const { origin: target, pathname, search } = new URL(input);
    if (target === origin) {
      if (options.files) {
        const file = options.files[pathname];
        files.push(pathname);
        if (pathname !== new URL(url).pathname)
          return new Response(file ?? 'なし', { status: file ? 200 : 404 });
      }
      if (options.unreadable === null) throw new TypeError('Failed to fetch');
      const status = options.unreadable ?? 200;
      // HEAD には、読み込んだときと同じヘッダーを付けないサイトがある。
      const headers = init?.method === 'HEAD' ? {} : (options.headers ?? {});
      return new Response(options.html, { status, headers });
    }
    const token = headers.get('authorization');
    requests.push({ method: init?.method ?? 'GET', path: `${pathname}${search}`, token });
    return app.request(input, { ...init, headers });
  };
  const screenFetch: Fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('origin', SERVICE);
    if (user.id) headers.set('x-user', user.id);
    return app.request(input, { ...init, headers });
  };
  const screenSide: Pick<HostOptions, 'purchase' | 'signIn' | 'restore' | 'createApi'> = {
    purchase: screen,
    signIn: options.signIn ?? (() => Promise.reject(new Error('not signed in'))),
    restore: options.restore ?? (() => Promise.resolve(true)),
    createApi: (gameId, gameOrigin) =>
      createScreenApi(
        gameId,
        gameOrigin,
        (options.wrapScreenFetch?.(screenFetch) ?? screenFetch) as typeof fetch,
      ),
  };

  let state: DocumentReadyState = 'loading';
  const errors: unknown[] = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => errors.push(error));
  virtualConsole.on('error', (...args) => errors.push(...(args as unknown[])));

  const dom = new JSDOM(options.html, {
    ...{ url, runScripts: 'dangerously', virtualConsole },
    resources: {
      interceptors: [
        requestInterceptor((request) =>
          request.url === `${SERVICE}${SDK_PATH}`
            ? new Response(sdk, { headers: { 'content-type': 'text/javascript' } })
            : new Response('', { status: 404 }),
        ),
      ],
    },
    beforeParse(window) {
      const page = { window: window as unknown as EventTarget, origin, Event: window.Event };
      const game = {
        postMessage: (...message: [unknown, string, MessagePort[]?]) => {
          deliver(page, { source: popups.at(-1), origin: SERVICE }, message);
        },
      };
      /** ゲームから購入画面へ送る。受け取る側には、ブラウザが付けるとおりのオリジンが見える。 */
      const receive =
        (to: FakeWindow) =>
        (...message: [unknown, string, MessagePort[]?]) =>
          deliver({ window: to, origin: SERVICE, Event }, { source: game, origin }, message);

      const open = (target: string, name: string) => {
        if (name === '_self') {
          navigations.push(target);
          return window;
        }
        attempts += 1;
        if (attempts <= (options.blockPopups ?? 0)) return null;
        const popup = fakeWindow(SERVICE);
        popup.postMessage = receive(popup) as Window['postMessage'];
        Object.assign(popup, { top: popup, self: popup, opener: game });
        popups.push(popup);
        // 小窓のページが読み込まれるまでの間。
        setTimeout(() => cleanups.push(servePopup({ window: popup, ...screenSide })), 5);
        return popup;
      };
      Object.assign(window, {
        ...{ fetch: gameFetch, open, MessageChannel, Response },
      });
      if (options.isLoading)
        Object.defineProperty(window.document, 'readyState', { get: () => state });
      Object.defineProperty(window.navigator, 'language', { value: options.language ?? 'ja-JP' });
      // 時刻を止めるテストで、ページの中の時計もそろえる。
      Object.defineProperty(window, 'Date', { get: () => Date });
      giveStorage(window, kept, { blocked: options.noStorage ?? false });
      for (const [key, value] of Object.entries(local)) {
        window.localStorage.setItem(key, value);
      }
      if (listed) {
        const parent = fakeWindow(SERVICE);
        parent.postMessage = receive(parent) as Window['postMessage'];
        cleanups.push(
          attachGame({
            ...{ window: parent, game: game as unknown as Window, expected: listed },
            ...screenSide,
          }),
        );
        Object.defineProperty(window, 'parent', { value: parent });
      }
    },
  });
  onTestFinished(() => {
    for (const cleanup of cleanups) cleanup();
    dom.window.close();
  });
  await new Promise((resolve) => dom.window.addEventListener('load', resolve));

  const window = dom.window as unknown as Window & Record<typeof SDK_GLOBAL, GameSdk>;
  return {
    ...{
      window,
      document: window.document,
      sdk: window[SDK_GLOBAL],
      requests,
      files,
      popups,
      errors,
      navigations,
    },
    /** 途中までしか届いていなかったページが、届き終わる。 */
    finishLoading: () => {
      state = 'interactive';
      window.document.dispatchEvent(new dom.window.Event('readystatechange'));
    },
    /** 移動した先の購入画面で用を済ませ、戻るページの URL を返す。 */
    finishPage: async () => {
      const { hash } = new URL(navigations.at(-1) ?? '');
      const visited: string[] = [];
      const location = { hash, replace: (to: string) => visited.push(to) } as unknown as Location;
      const screen = { location } as Window;
      Object.assign(screen, { top: screen, self: screen });
      await servePage({ window: screen, ...screenSide });
      return visited[0] ?? '';
    },
    /** 小窓のページが、決済会社から戻って読み込み直された状況。 */
    reloadPopup: () => {
      const popup = popups.at(-1);
      if (popup) cleanups.push(servePopup({ window: popup, ...screenSide }));
    },
    storage: (): Storage => ({
      local: { ...window.localStorage },
      devices: new Map(kept),
    }),
  };
}

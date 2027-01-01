import type {
  CheckoutMode,
  ErrorBody,
  ItemData,
  OrderView,
  ProofRefusal,
} from '@game-api/contracts';
import { languageOf, type Words } from '@game-api/contracts/language';
import { LOCKED, lockedItemOf, openedType, openLocked } from '@game-api/contracts/locked';
import { cutsPopups } from '@game-api/contracts/opener';
import { sendWhenFree } from './busy.ts';
import { connect, type Channel } from './channel.ts';
import type { ProofSettings } from './proof.ts';
import {
  SdkError,
  READY,
  RECHECK,
  fromFragment,
  toFragment,
  type PageReply,
  type PurchaseProgress,
  type PurchaseReply,
  type PurchaseRequest,
  type PopupRequest,
  type RestoreRequest,
} from './protocol.ts';
import { createTrial, loadTrial, trialKeyOf, type TrialControl } from './trial.ts';
import { createWallet, type ItemWithData, type Wallet } from './wallet.ts';

export { SdkError } from './protocol.ts';

/**
 * ゲームの開発者が覚える関数は、buy、gacha、items、restore の4つ。有料のファイルを守ったときだけ、open も使う。ログインは、買うときと戻すときに購入画面の中で済む。
 * やめた、支払えなかった、もう持っている、といった案内は購入画面が出す。
 * 例外になるのは、通信が切れたときと、商品の ID を間違えたときなどの開発中の誤りだけ。
 */
export interface GameSdk {
  /** 買い切りの商品を買う。使えるようになったら true、やめたら false。すでに持っていれば true。 */
  buy(product: string): Promise<boolean>;
  /** ガチャを引く。回数は購入画面で選ぶ。引いた順に返し、やめたら空の配列。 */
  gacha(
    product: string,
    options?: { showResult?: boolean },
  ): Promise<{ id: string; name: string; data?: ItemData }[]>;
  /** 持ち物の一覧。ゲームの起動時に呼ぶと、前に買ったものが戻る。 */
  items(): Promise<ItemWithData[]>;
  /** 管理画面で守ったファイル(.lock)を開く。使い方は fetch と同じ。その品を持っていなければ null。 */
  open(file: string): Promise<Response | null>;
  /** 「買ったものを戻す」ボタンに使う。ログインしてもらい、別の端末で買ったものも含めて返す。 */
  restore(): Promise<ItemWithData[]>;
  /** 説明にある合い鍵で開いた、お試しのときだけある。 */
  readonly trial?: TrialControl | undefined;
}

export interface SdkOptions {
  serviceOrigin: string;
  gameId: string;
  /** ゲームのページのウィンドウ。 */
  window: GameWindow;
  /** sdk.js に入れて配られた、証明の公開鍵とサーバーの日付。 */
  settings: ProofSettings;
  fetch?: typeof fetch;
}

export type GameWindow = Pick<
  Window,
  | 'parent'
  | 'open'
  | 'document'
  | 'addEventListener'
  | 'removeEventListener'
  | 'localStorage'
  | 'history'
  | 'navigator'
  | 'location'
  | 'indexedDB'
  | 'isSecureContext'
>;

/** 外側のページが掲載先の一覧なら、この時間のうちに返事が来る。 */
const EMBED_WAIT_MS = 300;
const POPUP_POLL_MS = 300;
/** 小窓を閉じられたとき、支払いの結果を待つ秒数。カードの入力が済んでいたら長く、まだなら行き違いの分だけ待つ。 */
const WAIT_SUBMITTED = 30;
const WAIT_OPEN = 3;
/** 混み合っているか、サーバーが眠っていたときに、待つ長さ。ゲームは、その間も動いている。 */
const WAIT_FREE_MS = 60_000;
/** やめたときと見分けられないので、結果は変えずに、開発者にだけ知らせる。 */
const CUT_OFF = {
  ja: '購入画面とつながる前に閉じました。閉じていないのに出るときは、このサイトの Cross-Origin-Opener-Policy を外すか、same-origin-allow-popups に変えてください',
  en: 'The purchase window closed before it was connected. If you did not close it, remove Cross-Origin-Opener-Policy from this site or change it to same-origin-allow-popups',
};

/**
 * ゲームのページで動く。ページがどこにあっても、書くコードは同じ。
 * 一覧から遊ばれていれば外側のページに頼み、そうでなければ購入画面の小窓を開く。
 */
export function createSdk({
  serviceOrigin,
  gameId,
  window,
  settings,
  fetch = globalThis.fetch,
}: SdkOptions): GameSdk {
  /** ゲームのページは、ブラウザの言葉で答える。 */
  const say = (words: Words) => words[languageOf(window.navigator.language)];
  const wrong = findProblem(gameId, window);
  const problem = wrong && new SdkError('setup', say(wrong));
  const frame =
    window.parent === window ? undefined : connect(window.parent, serviceOrigin, gameId);
  const embedded = frame ? isListing(frame) : Promise.resolve(false);
  const wallet = createWallet({
    ...{ window, gameId, settings },
    send: (path, { body, token }) => call('POST', path, { body, token }),
    // だれが聞いても同じものなので、配信網が返す。試している間は、控えを避ける。
    load: (path, isFresh) => {
      const url = new URL(`${serviceOrigin}/v1${path}`);
      if (isFresh) url.searchParams.set('at', String(Date.now()));
      return fetch(url.href, isFresh ? { cache: 'no-store' } : {});
    },
  });
  const page = pageMemory(window, gameId);
  if (!problem) receiveReturn(window, gameId, page, wallet);
  let popupOpen = false;
  let checkoutMode: CheckoutMode = 'popup';
  if (!problem && !frame) {
    // 押された後に調べると小窓を止められるので、先に確かめておく。答えがなければ小窓を使う。
    findCheckoutMode()
      .then((mode) => (checkoutMode = mode))
      .catch(() => undefined);
  }

  /**
   * 購入画面を、小窓とこのページのどちらで開くか。小窓との通信を切る設定は、このページのヘッダーに書いてある。
   * いま読み込んだばかりなので、たいていはブラウザが覚えていて、どこにも届かない。
   * 自分では読めないサイトのときだけ、サイトの登録のときに確かめた答えを、サービスに聞く。
   */
  async function findCheckoutMode(): Promise<CheckoutMode> {
    // HEAD では、読み込んだときと違うヘッダーを返すサイトがある。
    const page = await fetch(window.location.href, { cache: 'force-cache' }).catch(() => null);
    const policy = page?.headers.get('cross-origin-opener-policy') ?? null;
    // 要るのはヘッダーだけなので、中身は受け取らない。
    void page?.body?.cancel().catch(() => undefined);
    if (page?.ok) return cutsPopups(policy) ? 'page' : 'popup';
    const site = encodeURIComponent(window.location.origin);
    const answer = await sendWhenFree(
      () => fetch(`${serviceOrigin}/v1/games/${gameId}/checkout-mode?origin=${site}`),
      waiting(),
    );
    if (!answer.ok) return 'popup';
    return ((await answer.json()) as { mode: CheckoutMode }).mode === 'page' ? 'page' : 'popup';
  }

  const waiting = (forMs = WAIT_FREE_MS) => ({
    ...{ forMs, lang: () => languageOf(window.navigator.language) },
  });

  async function call<T>(
    method: 'GET' | 'POST',
    path: string,
    { token, body }: { token?: string | undefined; body?: object } = {},
  ): Promise<T> {
    const send = () =>
      fetch(`${serviceOrigin}/v1${path}`, {
        method,
        headers: {
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    // 呼ぶのは読み取りと証明の受け取りだけなので、通信が切れたら一度だけ送り直してよい。
    const response = await sendWhenFree(() => send().catch(send), waiting());
    if (!response.ok) {
      const { error } = (await response.json()) as ErrorBody;
      const { proof } = (error.details ?? {}) as { proof?: ProofRefusal };
      throw new SdkError(error.code, error.message, proof);
    }
    return (await response.json()) as T;
  }

  /** 支払いが済んだ注文を返す。購入画面の返事ではなく、サーバーに残った結果を見る。 */
  async function purchase(
    request: Omit<PurchaseRequest, 'type' | 'key'>,
  ): Promise<OrderView[] | 'already_owned'> {
    if (problem) throw problem;
    const message = { type: 'purchase' as const, ...request };
    const started: PurchaseProgress[] = [];
    const reply = await askHost(message, (progress) => started.push(progress));
    try {
      return await finish(reply, started);
    } finally {
      // 受け取れなくても、買ったことに変わりはない。次に items() を呼んだときに受け取る。
      await wallet.receive().catch(() => undefined);
    }
  }

  async function finish(
    reply: PurchaseReply | undefined,
    started: PurchaseProgress[],
  ): Promise<OrderView[] | 'already_owned'> {
    if (reply?.result === 'already_owned') return 'already_owned';
    const buyer = reply?.session ?? started.at(-1)?.session;
    if (!buyer) return [];
    const ids = new Set([
      ...(reply?.result === 'ordered' ? reply.orderIds : []),
      ...started.map(({ orderId }) => orderId),
    ]);
    // 結果を見ずに小窓を閉じられた。支払いが済んでいれば、買えたものとして返す。
    const seconds = started.some(({ submitted }) => submitted) ? WAIT_SUBMITTED : WAIT_OPEN;
    const orders = await settle([...ids], buyer.token, reply ? 0 : seconds);
    return orders.filter(({ status }) => status === 'paid');
  }

  /** 注文の結果を見る。支払いの通知は少し遅れて届くので、決まっていない注文があれば seconds まで待つ。 */
  async function settle(ids: string[], token: string, seconds: number): Promise<OrderView[]> {
    const deadline = Date.now() + seconds * 1000;
    for (;;) {
      const orders = await Promise.all(
        ids.map((id) => call<OrderView>('GET', `/orders/${id}`, { token })),
      );
      const isOpen = orders.some(({ status }) => status === 'created');
      if (!isOpen || Date.now() >= deadline) return orders;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  /** 購入画面に頼む。端末の公開鍵を添えるので、押した人の購入の証明を、この端末で受け取れる。 */
  async function askHost(
    request: Ask,
    onProgress?: (progress: PurchaseProgress) => void,
  ): Promise<PurchaseReply | undefined> {
    // 小窓は、押された処理の中ですぐに開かないとブラウザに止められる。単独のページでは待たずに開く。
    const inListing = frame !== undefined && (await embedded);
    const watch = (progress: PurchaseProgress) => {
      // 小窓もこのページも閉じられることがあるので、届いたらすぐに残す。
      void wallet.keep(progress.session);
      onProgress?.(progress);
    };
    const reply = inListing
      ? ((await frame.ask({ ...request, key: await wallet.key() }, watch)) as PurchaseReply)
      : await askPopup(request, watch);
    if (reply?.session) await wallet.keep(reply.session);
    return reply;
  }

  /** 購入画面の小窓を開いて頼む。返事の前に閉じられたら undefined。 */
  async function askPopup(
    request: Ask,
    onProgress: (progress: PurchaseProgress) => void,
  ): Promise<PurchaseReply | undefined> {
    if (popupOpen) {
      throw new SdkError(
        'conflict',
        say({ ja: '別の購入の確認中です', en: 'Another purchase is already open' }),
      );
    }
    popupOpen = true;
    if (checkoutMode === 'page') return goToPage(request);
    const open = () =>
      window.open(`${serviceOrigin}/pay`, 'purchase', 'popup,width=480,height=720');
    // 間が空いてブラウザに止められたら、もう一度押してもらう。
    const popup =
      open() ??
      (await openOnTap(
        window.document,
        say({ ja: '支払い画面を開く', en: 'Open the payment screen' }),
        open,
      ));
    if (!popup) return goToPage(request);
    let channel: Channel | undefined;
    let stop = () => {};
    try {
      return await new Promise<PurchaseReply | undefined>((resolve, reject) => {
        const onMessage = ({ source, origin, data }: MessageEvent<{ type?: unknown } | null>) => {
          if (source !== popup || origin !== serviceOrigin || data?.type !== READY) return;
          // 決済会社の画面から戻って読み込み直されたときも、同じ依頼をもう一度渡す。
          channel?.close();
          const opened = connect(popup, serviceOrigin, gameId);
          channel = opened;
          wallet
            .key()
            .then((key) => opened.ask({ ...request, key }, onProgress))
            .then((reply) => resolve(reply as PurchaseReply), reject);
        };
        const timer = setInterval(() => {
          if (!popup.closed) return;
          if (!channel) console.warn(say(CUT_OFF));
          resolve(undefined);
        }, POPUP_POLL_MS);
        window.addEventListener('message', onMessage);
        stop = () => {
          clearInterval(timer);
          window.removeEventListener('message', onMessage);
        };
      });
    } finally {
      stop();
      channel?.close();
      popup.close();
      popupOpen = false;
    }
  }

  /**
   * 小窓を使えないときに、このページごと購入画面へ移る。戻ってくるとゲームは始めからになり、
   * 買ったものは起動時の items() に入る。ページを離れるので、呼び出しの続きは実行されない。
   */
  async function goToPage(request: Ask): Promise<undefined> {
    const key = await wallet.key();
    const state = crypto.randomUUID();
    const back = new URL(window.location.href);
    if (!(await wallet.canKeep()) || !page.leave({ state, hash: back.hash })) {
      popupOpen = false;
      throw new SdkError(
        'popup_blocked',
        say({
          ja: '購入画面を開けませんでした。ブラウザの設定で、このサイトのポップアップを許可してください',
          en: 'The purchase window could not be opened. Allow pop-ups for this site in your browser settings',
        }),
      );
    }
    back.hash = '';
    // 演出を続けられないので、ガチャの結果は購入画面で見せる。
    const shown: PopupRequest =
      request.type === 'purchase' ? { ...request, key, showResult: true } : { ...request, key };
    const fragment = toFragment({ gameId, back: back.href, state, request: shown });
    window.open(`${serviceOrigin}/pay${fragment}`, '_self');
    return new Promise((resolve) => {
      // ブラウザの「戻る」では、待ったままのページがそのまま出てくることがある。買うのをやめたことにする。
      const onShow = ({ persisted }: PageTransitionEvent) => {
        if (!persisted) return;
        window.removeEventListener('pageshow', onShow);
        popupOpen = false;
        resolve(undefined);
      };
      window.addEventListener('pageshow', onShow);
    });
  }

  const real: GameSdk = {
    async buy(product) {
      // 買い切りの商品と品は、同じ ID になる。持っていれば、画面を開かない。
      if (!problem && wallet.owns(product)) return true;
      return (await purchase({ kind: 'grant', product, showResult: true })).length > 0;
    },
    async gacha(product, { showResult = true } = {}) {
      const orders = await purchase({ kind: 'gacha', product, showResult });
      if (orders === 'already_owned') return [];
      const received = orders.flatMap((order) => order.received);
      if (received.length === 0) return [];
      // 性能を読めなくても、引いた結果は返す。
      const mine = await wallet.items().catch(() => []);
      return received.map(({ id, name }) => {
        const data = mine.find((item) => item.id === id)?.data;
        // 同じ景品が2つ出ても、別の写しにする。
        return { id, name, ...(data && { data: JSON.parse(JSON.stringify(data)) as ItemData }) };
      });
    },
    async restore() {
      if (problem) throw problem;
      await askHost({ type: 'restore' });
      return wallet.items();
    },
    async items() {
      if (problem) throw problem;
      return wallet.items();
    },
    async open(file) {
      if (problem) throw problem;
      const url = new URL(file, window.document.baseURI);
      // 何も持っていない人には、取りに行くまでもない。
      if ((await wallet.items()).length === 0) return null;
      const response = await fetch(url.href);
      if (!response.ok) {
        throw new SdkError(
          'not_found',
          say({
            ja: `${url.href} を読めません（${response.status}）。守ったファイルを、ゲームと同じフォルダに置いてください`,
            en: `Could not read ${url.href} (${response.status}). Put the locked file in the same folder as the game`,
          }),
        );
      }
      const locked = new Uint8Array(await response.arrayBuffer());
      const item = lockedItemOf(locked);
      if (item !== null && !wallet.owns(item)) return null;
      const key = item === null ? undefined : wallet.keyOf(item);
      if (item !== null && key === undefined) {
        // 持っているのに鍵がないのは、開発者ではない人のテスト購入か、箱が壊れたとき。ゲームは止めずに、わけを伝える。
        console.warn(say(NO_KEY));
        return null;
      }
      const openWith = (own: string | undefined) =>
        own === undefined ? null : openLocked(locked, own).catch(() => null);
      const content =
        (await openWith(key)) ??
        (item === null || key === undefined
          ? null
          : await openWith(await wallet.newKeyOf(item, key)));
      if (!content) throw new SdkError('locked_file', say(BROKEN));
      const type = openedType(url.pathname.slice(0, -LOCKED.length));
      return new Response(content, { headers: type ? { 'content-type': type } : {} });
    },
  };
  const key = problem ? null : trialKeyOf(window);
  if (key === null) return real;
  // 合い鍵を確かめる間は待ってもらう。使えない合い鍵なら、付いていないときと同じに動く。
  let trial: ReturnType<typeof createTrial> | undefined;
  const ready = loadTrial(key, { serviceOrigin, gameId, window, fetch, waiting: waiting() })
    .then((view) => (trial = view ? createTrial(view, { gameId, window, say }) : undefined))
    .catch(() => undefined)
    .then(() => trial ?? real);
  /** 押された処理の外で呼ぶと、本物の購入画面はブラウザに止められる。待つと分からなくなるので、先に見る。 */
  const clicked = async () => {
    const isOffClick = window.navigator.userActivation?.isActive === false;
    const sdk = await ready;
    if (isOffClick) trial?.calledOffClick();
    return sdk;
  };
  return {
    get trial() {
      return trial?.trial;
    },
    buy: async (product) => (await clicked()).buy(product),
    gacha: async (product, options) => (await clicked()).gacha(product, options),
    items: async () => (await ready).items(),
    open: async (file) => (await ready).open(file),
    restore: async () => (await clicked()).restore(),
  };
}

const NO_KEY = {
  ja: '守ったファイルを開けません。テスト購入で開けるのは、このゲームの開発者がログインしているときだけです。「買ったものを戻す」を押し、管理画面と同じメールアドレスでログインしてください',
  en: 'This locked file cannot be opened. With a test purchase, only the developer of this game can open it. Press "Restore purchases" and sign in with the email address you use for the console',
};
const BROKEN = {
  ja: '守ったファイルが壊れているか、別のゲームのものです。管理画面で、もう一度作り直してください',
  en: 'This locked file is broken or belongs to another game. Make it again in the console',
};

/** 端末の公開鍵を添える前の、購入画面への依頼。 */
type Ask = Omit<PurchaseRequest, 'key'> | Omit<RestoreRequest, 'key'>;

/** 置き方の誤りを、最初の呼び出しで直し方と一緒に知らせる。 */
function findProblem(gameId: string, { location, isSecureContext }: GameWindow): Words | undefined {
  if (!gameId) {
    return {
      ja: '読み込みの script タグに data-game="ゲームのID" を付けてください',
      en: 'Add data-game="your game ID" to the script tag that loads the SDK',
    };
  }
  if (location.protocol === 'file:') {
    return {
      ja: 'ファイルを直接開くと動きません。npx serve などで http://localhost から開いてください',
      en: 'This does not work when the file is opened directly. Serve it from http://localhost, for example with npx serve',
    };
  }
  if (!isSecureContext) {
    return {
      ja: 'http:// では動きません。https:// のアドレスで開いてください。自分のパソコンで試すときは http://localhost で開けます',
      en: 'This does not work over http://. Use an https:// address, or http://localhost on your own computer',
    };
  }
  return undefined;
}

/** 購入画面から戻ってきたページなら、ログインの結果を受け取り、住所を元に戻す。 */
function receiveReturn(
  window: GameWindow,
  gameId: string,
  page: ReturnType<typeof pageMemory>,
  wallet: Wallet,
): void {
  const reply = fromFragment(window.location.hash) as PageReply | typeof RECHECK | null | undefined;
  if (reply === undefined) return;
  // 再確認の合図では、始めている購入の控えを残す。
  const left = reply === RECHECK ? null : page.comeBack();
  window.history.replaceState(null, '', left?.hash || window.location.href.split('#')[0]);
  if (reply === RECHECK) void wallet.recheck();
  // 自分が始めていない移動の戻りは使わない。ほかの人としてログインさせられるのを防ぐ。
  else if (!reply || !left || reply.state !== left.state) return;
  else if ('error' in reply) console.error(new SdkError(reply.error.code, reply.error.message));
  else if (reply.session?.gameId === gameId) void wallet.keep(reply.session);
}

/** ページに「支払い画面を開く」ボタンを出し、押されたら開く。 */
function openOnTap<T>(document: Document, label: string, open: () => T): Promise<T> {
  return new Promise((resolve) => {
    const button = document.createElement('button');
    button.textContent = label;
    button.style.cssText =
      'position:fixed;inset:auto 16px 16px;z-index:2147483647;padding:16px;font-size:16px';
    button.onclick = () => {
      button.remove();
      resolve(open());
    };
    document.body.append(button);
  });
}

async function isListing(frame: Channel): Promise<boolean> {
  const hello = frame.ask({ type: 'hello' }).then(() => true);
  const timeout = new Promise<boolean>((resolve) => setTimeout(resolve, EMBED_WAIT_MS, false));
  return Promise.race([hello, timeout]);
}

/** ページごと移動する前に、戻ったときの照合に使うものを残す。保存を止めたブラウザでは、触るだけで例外になる。 */
function pageMemory(window: GameWindow, gameId: string) {
  const key = `purchase:${gameId}:page`;
  return {
    /** 残せなければ false。 */
    leave(value: { state: string; hash: string }): boolean {
      try {
        window.localStorage.setItem(key, JSON.stringify(value));
        return true;
      } catch {
        return false;
      }
    },
    comeBack(): { state: string; hash: string } | null {
      try {
        const value = window.localStorage.getItem(key);
        window.localStorage.removeItem(key);
        return JSON.parse(value ?? 'null') as { state: string; hash: string } | null;
      } catch {
        return null;
      }
    },
  };
}

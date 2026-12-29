import type {
  CheckoutMode,
  ErrorBody,
  OrderView,
  OwnedItem,
  SessionView,
} from '@game-api/contracts';
import { languageOf, type Words } from '@game-api/contracts/language';
import { cutsPopups } from '@game-api/contracts/opener';
import { sendWhenFree } from './busy.ts';
import { connect, type Channel } from './channel.ts';
import {
  SdkError,
  READY,
  fromFragment,
  toFragment,
  type PageReply,
  type PurchaseProgress,
  type PurchaseReply,
  type PurchaseRequest,
  type PopupRequest,
} from './protocol.ts';

export { SdkError } from './protocol.ts';

/**
 * ゲームの開発者が覚える関数は、buy、gacha、items、restore の4つ。ログインは、買うときと戻すときに購入画面の中で済む。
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
  ): Promise<{ id: string; name: string }[]>;
  /** 持ち物の一覧。ゲームの起動時に呼ぶと、前に買ったものが戻る。 */
  items(): Promise<OwnedItem[]>;
  /** 「買ったものを戻す」ボタンに使う。ログインしてもらい、別の端末で買ったものも含めて返す。 */
  restore(): Promise<OwnedItem[]>;
}

export interface SdkOptions {
  serviceOrigin: string;
  gameId: string;
  /** ゲームのページのウィンドウ。 */
  window: GameWindow;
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
  ja: '購入の画面とつながる前に閉じました。閉じていないのに出るときは、このサイトの Cross-Origin-Opener-Policy を外すか、same-origin-allow-popups に替えてください',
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
  fetch = globalThis.fetch,
}: SdkOptions): GameSdk {
  /** ゲームのページは、ブラウザの言葉で答える。 */
  const say = (words: Words) => words[languageOf(window.navigator.language)];
  const wrong = findProblem(gameId, window);
  const problem = wrong && new SdkError('setup', say(wrong));
  const frame =
    window.parent === window ? undefined : connect(window.parent, serviceOrigin, gameId);
  const embedded = frame ? isListing(frame) : Promise.resolve(false);
  const saved = savedSession(window, gameId);
  receiveReturn(window, gameId, saved.store);
  let session: SessionView | undefined;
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
    token: string,
    forMs = WAIT_FREE_MS,
  ): Promise<T> {
    const send = () =>
      fetch(`${serviceOrigin}/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${token}` },
      });
    // 呼ぶのは読み取りとトークンの更新だけなので、通信が切れたら一度だけ送り直してよい。
    const response = await sendWhenFree(() => send().catch(send), waiting(forMs));
    if (!response.ok) {
      const { error } = (await response.json()) as ErrorBody;
      throw new SdkError(error.code, error.message);
    }
    return (await response.json()) as T;
  }

  /** 一覧から遊ばれていれば、購入画面にログインしている人に合わせる。単独なら、前に買った人を覚えておく。 */
  async function getSession(): Promise<SessionView | undefined> {
    const inListing = frame !== undefined && (await embedded);
    session ??= inListing ? undefined : saved.load();
    if (session && Date.parse(session.expiresAt) <= Date.now()) session = undefined;
    if (!session && inListing) {
      session = ((await frame.ask({ type: 'session' })) as SessionView | null) ?? undefined;
    }
    if (session && Date.parse(session.renewAfter) <= Date.now()) {
      const current = session;
      // 延ばせなくても、いまのトークンはまだ使える。混んでいるときも待たずに、持ち物を見せることを優先する。
      session = await call<SessionView>('POST', '/me/session', current.token, 0).catch(
        () => current,
      );
      if (!inListing) saved.store(session);
    }
    return session;
  }

  async function readItems(): Promise<OwnedItem[]> {
    const current = await getSession();
    // まだ一度も買っていない人。
    if (!current) return [];
    return (await call<{ items: OwnedItem[] }>('GET', '/me/items', current.token)).items;
  }

  /** 支払いが済んだ注文を返す。購入画面の返事ではなく、サーバーに残った結果を見る。 */
  async function purchase(
    request: Omit<PurchaseRequest, 'type'>,
  ): Promise<OrderView[] | 'already_owned'> {
    if (problem) throw problem;
    const message = { type: 'purchase' as const, ...request };
    const started: PurchaseProgress[] = [];
    const reply = await askHost(message, (progress) => started.push(progress));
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
        ids.map((id) => call<OrderView>('GET', `/orders/${id}`, token)),
      );
      const isOpen = orders.some(({ status }) => status === 'created');
      if (!isOpen || Date.now() >= deadline) return orders;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  /** 購入画面に頼み、ログインが済んでいれば、その人として続ける。 */
  async function askHost(
    request: PopupRequest,
    onProgress?: (progress: PurchaseProgress) => void,
  ): Promise<PurchaseReply | undefined> {
    // 小窓は、押された処理の中ですぐに開かないとブラウザに止められる。単独のページでは待たずに開く。
    const inListing = frame !== undefined && (await embedded);
    const keep = (given: SessionView) => {
      session = given;
      if (!inListing) saved.store(session);
    };
    const watch = (progress: PurchaseProgress) => {
      // 小窓もこのページも閉じられることがあるので、届いたらすぐに残す。
      keep(progress.session);
      onProgress?.(progress);
    };
    const reply = inListing
      ? ((await frame.ask(request, watch)) as PurchaseReply)
      : await askPopup(request, watch);
    if (reply?.session) keep(reply.session);
    return reply;
  }

  /** 保存したトークンが使えなくなっていたら、捨ててログインしていない扱いにする。 */
  async function withSession<T>(read: () => Promise<T>): Promise<T> {
    if (problem) throw problem;
    try {
      return await read();
    } catch (error) {
      if (!(error instanceof SdkError) || error.code !== 'unauthorized') throw error;
      session = undefined;
      saved.clear();
      return read();
    }
  }

  /** 購入画面の小窓を開いて頼む。返事の前に閉じられたら undefined。 */
  async function askPopup(
    request: PopupRequest,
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
          channel = connect(popup, serviceOrigin, gameId);
          channel.ask(request, onProgress).then((reply) => resolve(reply as PurchaseReply), reject);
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
  function goToPage(request: PopupRequest): Promise<undefined> {
    const state = crypto.randomUUID();
    const back = new URL(window.location.href);
    if (!saved.leave({ state, hash: back.hash })) {
      popupOpen = false;
      throw new SdkError(
        'popup_blocked',
        say({
          ja: '購入の画面を開けませんでした。ブラウザの設定で、このサイトのポップアップを許可してください',
          en: 'The purchase window could not be opened. Allow pop-ups for this site in your browser settings',
        }),
      );
    }
    back.hash = '';
    // 演出を続けられないので、ガチャの結果は購入画面で見せる。
    const shown = request.type === 'purchase' ? { ...request, showResult: true } : request;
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

  return {
    async buy(product) {
      return (await purchase({ kind: 'grant', product, showResult: true })).length > 0;
    },
    async gacha(product, { showResult = true } = {}) {
      const orders = await purchase({ kind: 'gacha', product, showResult });
      if (orders === 'already_owned') return [];
      return orders.flatMap(({ received }) => received.map(({ id, name }) => ({ id, name })));
    },
    async restore() {
      if (problem) throw problem;
      await askHost({ type: 'restore' });
      return withSession(readItems);
    },
    async items() {
      return withSession(readItems);
    },
  };
}

/** 置き方の誤りを、最初の呼び出しで直し方と一緒に知らせる。 */
function findProblem(gameId: string, { location }: GameWindow): Words | undefined {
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
  return undefined;
}

/** 購入画面から戻ってきたページなら、ログインの結果を受け取り、住所を元に戻す。 */
function receiveReturn(
  window: GameWindow,
  gameId: string,
  store: (session: SessionView) => void,
): void {
  const reply = fromFragment(window.location.hash) as PageReply | null | undefined;
  if (reply === undefined) return;
  const left = savedSession(window, gameId).comeBack();
  window.history.replaceState(null, '', left?.hash || window.location.href.split('#')[0]);
  // 自分が始めていない移動の戻りは使わない。ほかの人としてログインさせられるのを防ぐ。
  if (!reply || !left || reply.state !== left.state) return;
  if ('error' in reply) console.error(new SdkError(reply.error.code, reply.error.message));
  else if (reply.session?.gameId === gameId) store(reply.session);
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

/** 単独のページで、次に遊ぶときのために残す。保存できない設定のブラウザでは、その場限りになる。 */
function savedSession(window: GameWindow, gameId: string) {
  const key = `purchase:${gameId}`;
  const attempt = <T>(work: () => T): T | undefined => {
    try {
      return work();
    } catch {
      return undefined;
    }
  };
  return {
    load: () =>
      attempt(() => JSON.parse(window.localStorage.getItem(key) ?? 'null') as SessionView | null) ??
      undefined,
    store: (session: SessionView) =>
      void attempt(() => window.localStorage.setItem(key, JSON.stringify(session))),
    clear: () => void attempt(() => window.localStorage.removeItem(key)),
    /** ページごと移動する前に、戻ったときの照合に使うものを残す。残せなければ false。 */
    leave: (value: { state: string; hash: string }) =>
      attempt(() => {
        window.localStorage.setItem(`${key}:page`, JSON.stringify(value));
        return true;
      }) ?? false,
    comeBack: () =>
      attempt(() => {
        const value = window.localStorage.getItem(`${key}:page`);
        window.localStorage.removeItem(`${key}:page`);
        return JSON.parse(value ?? 'null') as { state: string; hash: string } | null;
      }),
  };
}

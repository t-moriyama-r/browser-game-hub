import type {
  CheckoutView,
  CoinOrderView,
  CoinsView,
  PayMethod,
  ErrorBody,
  GameView,
  MeView,
  OrderView,
  ProductView,
  SessionView,
  UpdateMeInput,
} from '@game-api/contracts';
import {
  CONNECT,
  SdkError,
  READY,
  type ConnectMessage,
  type HostRequest,
  type PurchaseReply,
  type PurchaseRequest,
  type RequestMessage,
  type ResponseMessage,
} from './protocol.ts';
import { SDK_GLOBAL } from './service.ts';

export { SdkError } from './protocol.ts';

export type ScreenApi = ReturnType<typeof createScreenApi>;

/** 購入画面から呼ぶ API。ログインの Cookie が付く、同じオリジンの中だけで使う。 */
export function createScreenApi(gameId: string, fetch: typeof globalThis.fetch = globalThis.fetch) {
  async function call<T>(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (path === '/orders' || path === '/coins/orders')
      headers['idempotency-key'] = crypto.randomUUID();
    const send = () =>
      fetch(`/app${path}`, {
        ...{ method, headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    // 通信が切れたら一度だけ送り直す。注文は同じ冪等キーになるので、二重にはならない。
    const response = await send().catch(send);
    if (!response.ok) {
      const { error } = (await response.json()) as ErrorBody;
      throw new SdkError(error.code, error.message);
    }
    return (response.status === 204 ? null : await response.json()) as T;
  }

  const getOrder = (id: string) => call<OrderView | CoinOrderView>('GET', `/orders/${id}`);

  return {
    createSession: (origin: string) => call<SessionView>('POST', '/sessions', { gameId, origin }),
    getMe: () => call<MeView>('GET', '/me'),
    updateMe: (input: UpdateMeInput) => call<MeView>('PATCH', '/me', input),
    connect: () => call<null>('POST', '/connections', { gameId }),
    getGame: () => call<GameView>('GET', `/games/${gameId}`),
    getProduct: (id: string) =>
      call<{ product: ProductView; owned: boolean }>(
        'GET',
        `/games/${gameId}/products/${encodeURIComponent(id)}`,
      ),
    createOrder: (product: string, options: { draws?: number; payWith?: PayMethod } = {}) =>
      call<OrderView>('POST', '/orders', { gameId, product, ...options }),
    getOrder,
    getCoins: () => call<CoinsView>('GET', `/coins?gameId=${gameId}`),
    createCoinOrder: (coins: number) =>
      call<CoinOrderView>('POST', '/coins/orders', { coins, gameId }),
    startCheckout: (id: string) => call<CheckoutView>('POST', `/orders/${id}/checkout`),
    /**
     * 支払いの通知がサーバーに届くまで待つ。画面で支払いが終わっても、通知は少し遅れて届く。
     * 時間内に届かなければ false。買ったものは、届いたあとでゲームを開くと入っている。
     */
    async waitForPayment(id: string, { seconds = 30 } = {}): Promise<boolean> {
      const deadline = Date.now() + seconds * 1000;
      for (;;) {
        const { status } = await getOrder(id);
        if (status !== 'created') return status === 'paid';
        if (Date.now() >= deadline) return false;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    },
    cancelOrder: (id: string) => call<OrderView | CoinOrderView>('POST', `/orders/${id}/cancel`),
  };
}

/**
 * 確認、支払い、結果の画面を出し、閉じるまで待つ。
 * 注文を作り、支払いを始めるのは、この中で本人が押したときだけ。やめたら null を返す。
 */
export type PurchaseScreen = (
  product: ProductView,
  context: { showResult: boolean; origin: string; api: ScreenApi },
) => Promise<{ orderId: string } | null>;

export interface HostOptions {
  /** 購入画面のウィンドウ。 */
  window: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  /** ゲームのページのウィンドウ。埋め込んだ iframe か、小窓を開いた元のページ。 */
  game: MessageEventSource;
  /** 一覧に載せるときは、どのゲームを載せたかが先に決まっている。小窓では、ゲームが名乗ったものを使う。 */
  expected?: { gameId: string; origin: string };
  purchase: PurchaseScreen;
  /**
   * ログインの画面。初めての人にはニックネームも決めてもらう。済んだら true、やめたら false。
   * change なら、いまの人がログインしていても、別の人に替えられるようにする。
   */
  signIn: (options: { change: boolean }) => Promise<boolean>;
  /** 「ゲームとつなぐ」の画面。ゲームに渡すものを見せ、「つないで続ける」が押されたら true。 */
  consent: (context: { game: GameView; me: MeView }) => Promise<boolean>;
  createApi?: (gameId: string) => ScreenApi;
}

/**
 * 購入画面の側で、ゲームからの依頼を受ける。返り値を呼ぶと受け付けをやめる。
 * 送り主のオリジンはブラウザが保証する。そのオリジンに許してよいかは、毎回サーバーが決める。
 */
export function attachGame({
  window,
  game,
  expected,
  purchase,
  signIn,
  consent,
  createApi = (gameId) => createScreenApi(gameId),
}: HostOptions): () => void {
  let port: MessagePort | undefined;
  let busy = false;

  function serve(gameId: string, origin: string) {
    const api = createApi(gameId);

    /** 画面を出さずに、いまの人のトークンを作る。ログインか連携がまだなら null。 */
    async function currentSession(): Promise<SessionView | null> {
      try {
        // 登録されたサイトかどうかも、ここでサーバーが確かめる。
        return await api.createSession(origin);
      } catch (error) {
        if (hasCode(error, 'unauthorized') || hasCode(error, 'consent_required')) return null;
        throw error;
      }
    }

    /** ログインと、ゲームとの連携を済ませる。途中でやめたら null。 */
    async function openSession({ change = false } = {}): Promise<SessionView | null> {
      if (change && !(await signIn({ change }))) return null;
      const session = await currentSession();
      if (session) return session;
      let me = await findMe();
      if (!me?.name) {
        if (!(await signIn({ change: false }))) return null;
        const known = await currentSession();
        if (known) return known;
        me = await api.getMe();
      }
      if (!(await consent({ game: await api.getGame(), me }))) return null;
      await api.connect();
      return api.createSession(origin);
    }

    const findMe = () =>
      api.getMe().catch((error: unknown) => {
        if (hasCode(error, 'unauthorized')) return null;
        throw error;
      });

    /** 確認画面を重ねて出し、続けて押させるような使い方を防ぐ。 */
    async function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
      if (busy) throw new SdkError('conflict', '別の購入の確認中です');
      busy = true;
      try {
        return await work();
      } finally {
        busy = false;
      }
    }

    async function openPurchase(request: PurchaseRequest): Promise<PurchaseReply> {
      const session = await openSession();
      if (!session) return { session, result: 'closed' };
      const { product, owned } = await api.getProduct(String(request.product));
      if (product.kind !== request.kind) {
        const name = `${SDK_GLOBAL}.${product.kind === 'gacha' ? 'gacha' : 'buy'}`;
        throw new SdkError(
          'invalid_request',
          `${product.id} は ${name}('${product.id}') で呼んでください`,
        );
      }
      if (owned) return { session, result: 'already_owned' };
      const showResult = request.showResult !== false;
      const ordered = await purchase(product, { showResult, origin, api });
      return ordered
        ? { session, result: 'ordered', orderId: ordered.orderId }
        : { session, result: 'closed' };
    }

    // ゲームは信用しないので、型にない依頼が届くこともある。
    return async (request: HostRequest): Promise<unknown> => {
      if (expected && expected.gameId !== gameId) {
        throw new SdkError('setup', `data-game を "${expected.gameId}" にしてください`);
      }
      switch (request.type) {
        case 'hello':
          return null;
        case 'session':
          return currentSession();
        case 'restore':
          return oneAtATime(async () => closed(await openSession()));
        case 'login':
          return oneAtATime(async () =>
            closed(await openSession({ change: request.change === true })),
          );
        case 'purchase':
          return oneAtATime(() => openPurchase(request));
        default:
          throw new SdkError('invalid_request', '知らない依頼です');
      }
    };
  }

  const onMessage = ({ source, origin, data, ports }: MessageEvent<ConnectMessage | null>) => {
    if (source !== game || (expected && origin !== expected.origin)) return;
    if (data?.type !== CONNECT || !ports[0]) return;
    port?.close();
    const connected = ports[0];
    port = connected;
    const handle = serve(String(data.gameId), origin);
    connected.onmessage = ({ data: message }: MessageEvent<RequestMessage>) => {
      const reply = (response: ResponseMessage) => connected.postMessage(response);
      handle(message.request).then(
        (value) => reply({ id: message.id, ok: true, value }),
        (error: unknown) => reply({ id: message.id, ok: false, ...describe(error) }),
      );
    };
  };
  window.addEventListener('message', onMessage as EventListener);
  return () => {
    window.removeEventListener('message', onMessage as EventListener);
    port?.close();
  };
}

/** ゲームが開いた小窓の中で呼ぶ。準備ができたことを知らせ、依頼を待つ。 */
export function servePopup({
  window,
  ...options
}: Omit<HostOptions, 'window' | 'game' | 'expected'> & {
  window: Pick<Window, 'addEventListener' | 'removeEventListener' | 'top' | 'opener' | 'self'>;
}): () => void {
  // ほかのサイトに埋め込まれると、上に別の絵を重ねて支払いを押させることができてしまう。
  if (window.top !== window.self) throw new SdkError('framed', '埋め込んでは使えません');
  const game = window.opener as Window | null;
  if (!game) throw new SdkError('no_opener', 'ゲームの画面から開いてください');
  const stop = attachGame({ window, game, ...options });
  // 相手のオリジンはまだ分からない。秘密は何も入れていないので、宛先は絞らない。
  game.postMessage({ type: READY }, '*');
  return stop;
}

const closed = (session: SessionView | null): PurchaseReply => ({ session, result: 'closed' });

const hasCode = (error: unknown, code: string) => error instanceof SdkError && error.code === code;

/** サーバーの内部の事情は、ゲームに渡さない。 */
function describe(error: unknown): { code: string; message: string } {
  return error instanceof SdkError
    ? { code: error.code, message: error.message }
    : { code: 'internal', message: '購入の処理で問題が起きました' };
}

import type {
  CheckoutView,
  ErrorBody,
  FlagInput,
  ScreenGameView,
  MeView,
  OrderView,
  OwnedItem,
  ProductView,
  SessionView,
  UndeliveredOrder,
  UpdateMeInput,
} from '@game-api/contracts';
import { languageOf, type Lang, type Words } from '@game-api/contracts/language';
import {
  CONNECT,
  SdkError,
  READY,
  fromFragment,
  toFragment,
  type ConnectMessage,
  type HostRequest,
  type PageReply,
  type PageRequest,
  type PurchaseProgress,
  type PurchaseReply,
  type PurchaseRequest,
  type RequestMessage,
  type ResponseMessage,
} from './protocol.ts';
import { SDK_GLOBAL } from './service.ts';

export { SdkError } from './protocol.ts';
export { sendWhenFree, type BusyReason } from './busy.ts';

/** いま出している画面の言葉。サーバーの返事も、同じ言葉で返してもらう。 */
export const screenLanguage = (): Lang =>
  languageOf(typeof document === 'undefined' ? null : document.documentElement.lang);
export const inScreenLanguage = () => ({ 'accept-language': screenLanguage() });
const say = (words: Words) => words[screenLanguage()];

export type ScreenApi = ReturnType<typeof createScreenApi>;

/**
 * 購入画面から呼ぶ API。origin はゲームのページのもので、localhost ならサーバーがテスト購入にする。
 * ログインの Cookie が付く、同じオリジンの中だけで使う。
 */
export function createScreenApi(
  gameId: string,
  origin: string,
  fetch: typeof globalThis.fetch = globalThis.fetch,
) {
  async function call<T>(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = inScreenLanguage();
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (path === '/orders') headers['idempotency-key'] = crypto.randomUUID();
    const send = () =>
      fetch(`/app${path}`, {
        ...{ method, headers, keepalive: path.endsWith('/submitted') },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    // 通信が切れたら一度だけ送り直す。注文は同じ冪等キーになるので、二重にはならない。
    const response = await send().catch((error: unknown) => {
      // 混んでいて待つのをやめたのは、切れたのとは違う。
      if (error instanceof SdkError) throw error;
      return send();
    });
    if (!response.ok) {
      const { error } = (await response.json()) as ErrorBody;
      throw new SdkError(error.code, error.message);
    }
    return (response.status === 204 ? null : await response.json()) as T;
  }

  const query = new URLSearchParams({ origin }).toString();
  const getOrder = (id: string) => call<OrderView>('GET', `/orders/${id}`);

  return {
    createSession: () => call<SessionView>('POST', '/sessions', { gameId, origin }),
    getMe: () => call<MeView>('GET', '/me'),
    updateMe: (input: UpdateMeInput) => call<MeView>('PATCH', '/me', input),
    connect: () => call<SessionView>('POST', '/connections', { gameId, origin }),
    /** ログインの前でも呼べる。登録されていないサイトなら断られる。商品を渡すと、それが買えるかも分かる。 */
    getGame: (product?: string) =>
      call<ScreenGameView>(
        'GET',
        `/games/${gameId}?${query}${product === undefined ? '' : `&product=${encodeURIComponent(product)}`}`,
      ),
    getProduct: (id: string) =>
      call<{ product: ProductView; owned: boolean }>(
        'GET',
        `/games/${gameId}/products/${encodeURIComponent(id)}?${query}`,
      ),
    /** ゲームとつなぐ前でも、本人には見せられる。 */
    getItems: async () =>
      (await call<{ items: OwnedItem[] }>('GET', `/games/${gameId}/items?${query}`)).items,
    createOrder: (product: string, options: { draws?: number } = {}) =>
      call<OrderView>('POST', '/orders', { gameId, origin, product, ...options }),
    getOrder,
    /** 同じ商品の、まだゲームに届いていない購入。 */
    getUndelivered: async (id: string) =>
      (
        await call<{ orders: UndeliveredOrder[] }>(
          'GET',
          `/games/${gameId}/products/${encodeURIComponent(id)}/undelivered?${query}`,
        )
      ).orders,
    /** カードの入力が済んだ。すぐに画面を閉じられても届くようにする。 */
    markSubmitted: (id: string) => call<null>('POST', `/orders/${id}/submitted`),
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
    /** 買う前でも、危ない品やページを運営に知らせられる。 */
    flagGame: (input: FlagInput) => call<null>('POST', `/games/${gameId}/flags`, input),
    cancelOrder: (id: string) => call<OrderView>('POST', `/orders/${id}/cancel`),
  };
}

/** 本人が「別のアカウントを使う」を押した。ログインし直してもらい、同じ画面をもう一度出す。 */
export type SwitchAccount = 'switch';

/**
 * 確認、支払い、結果の画面を出し、閉じるまで待つ。
 * 注文を作り、支払いを始めるのは、この中で本人が押したときだけ。やめたら null を返す。
 * 続けて引いたときは、注文が2つ以上になる。
 * 押すとゲームに番号と買ったものが渡るので、そのことも画面に書く。game.isTest なら、お金が動かないことを出す。
 */
export type PurchaseScreen = (
  product: ProductView,
  context: {
    showResult: boolean;
    origin: string;
    game: ScreenGameView;
    me: MeView;
    api: ScreenApi;
  },
) => Promise<{ orderIds: string[] } | SwitchAccount | null>;

export type ScreenOptions = Pick<
  HostOptions,
  'purchase' | 'signIn' | 'restore' | 'createApi' | 'isNewcomer'
>;

/**
 * どのゲームのためのログインか。初めての人には、サーバーに聞かずに画面を出す。
 * そのときは、入力を始めてから check で聞き、断られたら、メールアドレスを送らせずに、そこで終わる。
 */
export type SignInContext =
  { game: ScreenGameView } | { gameId: string; check: () => Promise<ScreenGameView> };

export interface HostOptions {
  /** 購入画面のウィンドウ。 */
  window: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  /** ゲームのページのウィンドウ。埋め込んだ iframe か、小窓を開いた元のページ。 */
  game: MessageEventSource;
  /** 一覧に載せるときは、どのゲームを載せたかが先に決まっている。小窓では、ゲームが名乗ったものを使う。 */
  expected?: { gameId: string; origin: string };
  purchase: PurchaseScreen;
  /** ログインの画面。済んだら true、やめたら false。買えないゲームなら、先に game.notForSale の理由を見せる。 */
  signIn: (context: SignInContext) => Promise<boolean>;
  /** このブラウザで、だれもログインしていないか。画面を開いただけで帰る人のために、データベースを起こさない。 */
  isNewcomer?: () => boolean;
  /** 「買ったものを戻す」の画面。戻るものと、ゲームに渡すものを見せ、「戻す」が押されたら true。 */
  restore: (context: {
    game: ScreenGameView;
    me: MeView;
    items: OwnedItem[];
  }) => Promise<boolean | SwitchAccount>;
  createApi?: (gameId: string, origin: string) => ScreenApi;
}

/**
 * 購入画面の側で、ゲームからの依頼を受ける。返り値を呼ぶと受け付けをやめる。
 * 送り主のオリジンはブラウザが保証する。そのオリジンに許してよいかは、毎回サーバーが決める。
 */
export function attachGame({ window, game, ...options }: HostOptions): () => void {
  const { expected } = options;
  const serve = requestHandler(options);
  let port: MessagePort | undefined;

  const onMessage = ({ source, origin, data, ports }: MessageEvent<ConnectMessage | null>) => {
    if (source !== game || (expected && origin !== expected.origin)) return;
    if (data?.type !== CONNECT || !ports[0]) return;
    port?.close();
    const connected = ports[0];
    port = connected;
    const handle = serve(String(data.gameId), origin);
    connected.onmessage = ({ data: message }: MessageEvent<RequestMessage>) => {
      const reply = (response: ResponseMessage) => connected.postMessage(response);
      const notify = (progress: PurchaseProgress) =>
        connected.postMessage({ id: message.id, progress } satisfies ResponseMessage);
      handle(message.request, notify).then(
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

/** 依頼への答え方。小窓でも、ページごとの移動でも、一覧でも同じ。 */
function requestHandler({
  expected,
  purchase,
  signIn,
  restore,
  createApi = (gameId, origin) => createScreenApi(gameId, origin),
  isNewcomer = () => false,
}: ScreenOptions & Pick<HostOptions, 'expected'>) {
  let busy = false;

  return (gameId: string, origin: string) => {
    const api = createApi(gameId, origin);

    /** 画面を出さずに、いまの人のトークンを作る。ログインか連携がまだなら null。 */
    async function currentSession(): Promise<SessionView | null> {
      try {
        // 登録されたサイトかどうかも、ここでサーバーが確かめる。
        return await api.createSession();
      } catch (error) {
        if (hasCode(error, 'unauthorized') || hasCode(error, 'consent_required')) return null;
        throw error;
      }
    }

    /** ログインを済ませて、画面を出す。別のアカウントに替えたら、その人としてもう一度出す。 */
    async function showAs<T>(
      show: (context: { game: ScreenGameView; me: MeView }) => Promise<T | SwitchAccount>,
      findGame = () => api.getGame(),
    ): Promise<T | null> {
      // 登録されていないサイトなら、ログインの画面を出す前に、ここで断られる。
      let game = isNewcomer() ? null : await findGame();
      for (;;) {
        let me = game && (await findMe());
        if (!game || !me) {
          if (!(await signIn(game ? { game } : { gameId, check: findGame }))) return null;
          me = await api.getMe();
          // 開発者本人ならテスト購入になる。誰かが分かってから、もう一度聞く。
          game = await findGame();
        }
        const answer = await show({ game, me });
        if (answer !== 'switch') return answer;
        if (await signIn({ game })) game = await findGame();
      }
    }

    /** 本人が押したことを、ゲームに渡してよいという同意として扱う。 */
    async function connect(): Promise<SessionView> {
      await api.connect();
      return api.createSession();
    }

    async function askRestore(context: {
      game: ScreenGameView;
      me: MeView;
    }): Promise<SessionView | SwitchAccount | null> {
      const answer = await restore({ ...context, items: await api.getItems() });
      if (answer === 'switch') return answer;
      return answer ? connect() : null;
    }

    const findMe = () =>
      api.getMe().catch((error: unknown) => {
        if (hasCode(error, 'unauthorized')) return null;
        throw error;
      });

    /** 確認画面を重ねて出し、続けて押させるような使い方を防ぐ。 */
    async function oneAtATime(work: () => Promise<PurchaseReply>): Promise<PurchaseReply> {
      if (busy) {
        throw new SdkError(
          'conflict',
          say({ ja: '別の購入の確認中です', en: 'Another purchase is already open' }),
        );
      }
      busy = true;
      try {
        return await work();
      } catch (error) {
        // 混んでいて待つのを、本人がやめた。画面でやめたときと同じに扱う。
        if (hasCode(error, 'stopped')) return closed(null);
        throw error;
      } finally {
        busy = false;
      }
    }

    async function openPurchase(
      request: PurchaseRequest,
      notify: (progress: PurchaseProgress) => void,
    ): Promise<PurchaseReply> {
      const productId = String(request.product);
      const reply = await showAs<PurchaseReply>(
        async (context) => {
          const { product, owned } = await api.getProduct(productId);
          if (product.kind !== request.kind) {
            const name = `${SDK_GLOBAL}.${product.kind === 'gacha' ? 'gacha' : 'buy'}`;
            throw new SdkError(
              'invalid_request',
              say({
                ja: `${product.id} は ${name}('${product.id}') で呼んでください`,
                en: `Use ${name}('${product.id}') for ${product.id}`,
              }),
            );
          }
          if (owned) {
            // 連携を外していた人には、戻してよいかを聞く。
            const session = (await currentSession()) ?? (await askRestore(context));
            if (session === 'switch') return session;
            return session ? { session, result: 'already_owned' } : closed(session);
          }
          // 押した時点でゲームとつなぐので、結果を待たずにトークンを渡せる。小窓は、いつ閉じられるか分からない。
          let session: SessionView | null = null;
          const answer = await purchase(product, {
            ...{ ...context, origin, showResult: request.showResult !== false },
            api: {
              ...api,
              createOrder: async (...order) => {
                await api.connect();
                const created = await api.createOrder(...order);
                session ??= await api.createSession().catch(() => null);
                if (session) notify({ session, orderId: created.id, submitted: false });
                return created;
              },
              markSubmitted: async (orderId) => {
                if (session) notify({ session, orderId, submitted: true });
                return api.markSubmitted(orderId);
              },
            },
          });
          if (answer === 'switch') return answer;
          // やめた人は、ゲームとつながない。前からつながっていれば、そのまま使える。
          if (!answer) return closed(await currentSession());
          const buyer =
            session ??
            (await connect().catch((error: unknown) => {
              // もう買ってあるので、ここで待つのをやめても、買わなかったことにはしない。
              throw hasCode(error, 'stopped')
                ? new SdkError('busy', (error as SdkError).message)
                : error;
            }));
          return { session: buyer, result: 'ordered', orderIds: answer.orderIds };
        },
        () => api.getGame(productId),
      );
      return reply ?? closed(null);
    }

    // ゲームは信用しないので、型にない依頼が届くこともある。
    return async (
      request: HostRequest,
      notify: (progress: PurchaseProgress) => void = () => undefined,
    ): Promise<unknown> => {
      if (expected && expected.gameId !== gameId) {
        throw new SdkError(
          'setup',
          say({
            ja: `data-game を "${expected.gameId}" にしてください`,
            en: `Set data-game to "${expected.gameId}"`,
          }),
        );
      }
      switch (request.type) {
        case 'hello':
          return null;
        case 'session':
          return currentSession();
        case 'restore':
          return oneAtATime(async () =>
            closed(
              // 販売を止めていても、買ったものは戻せる。
              await showAs(askRestore, async () => ({
                ...(await api.getGame()),
                notForSale: null,
              })),
            ),
          );
        case 'purchase':
          return oneAtATime(() => openPurchase(request, notify));
        default:
          throw new SdkError(
            'invalid_request',
            say({ ja: '知らない依頼です', en: 'Unknown request' }),
          );
      }
    };
  };
}

const OPEN_FROM_GAME = {
  ja: 'ゲームの画面から開いてください',
  en: 'Please open this from the game',
};

/** ゲームが開いた小窓の中で呼ぶ。準備ができたことを知らせ、依頼を待つ。 */
export function servePopup({
  window,
  ...options
}: ScreenOptions & {
  window: Pick<Window, 'addEventListener' | 'removeEventListener' | 'top' | 'opener' | 'self'>;
}): () => void {
  refuseFrame(window);
  const game = window.opener as Window | null;
  if (!game) throw new SdkError('no_opener', say(OPEN_FROM_GAME));
  const stop = attachGame({ window, game, ...options });
  // 相手のオリジンはまだ分からない。秘密は何も入れていないので、宛先は絞らない。
  game.postMessage({ type: READY }, '*');
  return stop;
}

/**
 * 小窓を使えないサイトから、ページごと移動してきたときに呼ぶ。依頼を済ませて、元のページに戻す。
 * ゲームからの移動でなければ false。
 */
export async function servePage({
  window,
  ...options
}: ScreenOptions & {
  window: Pick<Window, 'location' | 'top' | 'self'>;
}): Promise<boolean> {
  const page = fromFragment(window.location.hash) as Partial<PageRequest> | null | undefined;
  if (page === undefined) return false;
  refuseFrame(window);
  if (!page?.gameId || !page.state || !page.request || !URL.canParse(page.back ?? '')) {
    throw new SdkError('invalid_request', say(OPEN_FROM_GAME));
  }
  const { gameId, state, request } = page;
  const back = new URL(page.back ?? '');
  const { createApi = createScreenApi } = options;
  // 住所は誰でも作れる。登録されたサイトと確かめるまで、何も渡さず、移動もしない。
  await createApi(gameId, back.origin).getGame();
  let reply: PageReply;
  try {
    const { session } = (await requestHandler(options)(gameId, back.origin)(
      request,
    )) as PurchaseReply;
    reply = { state, session };
  } catch (error) {
    reply = { state, error: describe(error) };
  }
  back.hash = toFragment(reply);
  window.location.replace(back.href);
  return true;
}

/** ほかのサイトに埋め込まれると、上に別の絵を重ねて支払いを押させることができてしまう。 */
function refuseFrame({ top, self }: Pick<Window, 'top' | 'self'>): void {
  if (top !== self) {
    throw new SdkError(
      'framed',
      say({ ja: '埋め込んでは使えません', en: 'This cannot be used inside another page' }),
    );
  }
}

const closed = (session: SessionView | null): PurchaseReply => ({ session, result: 'closed' });

const hasCode = (error: unknown, code: string) => error instanceof SdkError && error.code === code;

/** サーバーの内部の事情は、ゲームに渡さない。 */
function describe(error: unknown): { code: string; message: string } {
  return error instanceof SdkError
    ? { code: error.code, message: error.message }
    : {
        code: 'internal',
        message: say({
          ja: '購入の処理で問題が起きました',
          en: 'Something went wrong with the purchase',
        }),
      };
}

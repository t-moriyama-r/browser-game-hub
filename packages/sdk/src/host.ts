import type { CheckoutView, ErrorBody, OrderView, ProductView, SessionView } from '@hub/contracts';
import {
  CONNECT,
  HubSdkError,
  type HostRequest,
  type PurchaseReply,
  type PurchaseRequest,
  type RequestMessage,
  type ResponseMessage,
} from './protocol.ts';

export type HubApi = ReturnType<typeof createHubApi>;

/** ハブの画面から呼ぶ API。ログインの Cookie が付く、同じオリジンの中だけで使う。 */
export function createHubApi(gameId: string, fetch: typeof globalThis.fetch = globalThis.fetch) {
  async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (path === '/orders') headers['idempotency-key'] = crypto.randomUUID();
    const send = () =>
      fetch(`/hub${path}`, {
        ...{ method, headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    // 通信が切れたら一度だけ送り直す。注文は同じ冪等キーになるので、二重にはならない。
    const response = await send().catch(send);
    if (!response.ok) {
      const { error } = (await response.json()) as ErrorBody;
      throw new HubSdkError(error.code, error.message);
    }
    return (await response.json()) as T;
  }

  return {
    createSession: () => call<SessionView>('POST', '/sessions', { gameId }),
    getProduct: (id: string) =>
      call<{ product: ProductView; owned: boolean }>(
        'GET',
        `/games/${gameId}/products/${encodeURIComponent(id)}`,
      ),
    createOrder: (product: string, draws?: number) =>
      call<OrderView>('POST', '/orders', { gameId, product, draws }),
    getOrder: (id: string) => call<OrderView>('GET', `/orders/${id}`),
    startCheckout: (id: string) => call<CheckoutView>('POST', `/orders/${id}/checkout`),
    cancelOrder: (id: string) => call<OrderView>('POST', `/orders/${id}/cancel`),
  };
}

export interface HostOptions {
  /** ハブの画面のウィンドウ。 */
  window: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  /** ゲームの iframe の contentWindow。 */
  frame: MessageEventSource;
  gameOrigin: string;
  api: HubApi;
  /**
   * 確認、支払い、結果の画面を出し、閉じるまで待つ。
   * 注文を作り、支払いを始めるのは、この中で本人が押したときだけ。やめたら null を返す。
   */
  purchase: (
    product: ProductView,
    options: { showResult: boolean },
  ) => Promise<{ orderId: string } | null>;
}

/** ハブの側で、埋め込んだゲームからの依頼を受ける。返り値を呼ぶと受け付けをやめる。 */
export function attachGame({ window, frame, gameOrigin, api, purchase }: HostOptions): () => void {
  let port: MessagePort | undefined;
  let purchasing = false;

  async function openPurchase(request: PurchaseRequest): Promise<PurchaseReply> {
    // 確認画面を重ねて出し、続けて押させるような使い方を防ぐ。
    if (purchasing) throw new HubSdkError('conflict', '別の購入の確認中です');
    purchasing = true;
    try {
      const { product, owned } = await api.getProduct(String(request.product));
      if (product.kind !== request.kind) {
        const name = product.kind === 'gacha' ? 'hub.gacha' : 'hub.buy';
        throw new HubSdkError('invalid_request', `${product.id} は ${name} で呼んでください`);
      }
      if (owned) return { result: 'already_owned' };
      const ordered = await purchase(product, { showResult: request.showResult !== false });
      return ordered ? { result: 'ordered', orderId: ordered.orderId } : { result: 'closed' };
    } finally {
      purchasing = false;
    }
  }

  // ゲームは信用しないので、型にない依頼が届くこともある。
  function handle(request: HostRequest): Promise<unknown> {
    switch (request.type) {
      case 'session':
        return api.createSession();
      case 'purchase':
        return openPurchase(request);
      default:
        return Promise.reject(new HubSdkError('invalid_request', '知らない依頼です'));
    }
  }

  const onMessage = (event: MessageEvent<{ type?: unknown } | null>) => {
    if (event.source !== frame || event.origin !== gameOrigin) return;
    if (event.data?.type !== CONNECT || !event.ports[0]) return;
    port?.close();
    const connected = event.ports[0];
    port = connected;
    connected.onmessage = ({ data }: MessageEvent<RequestMessage>) => {
      const reply = (message: ResponseMessage) => connected.postMessage(message);
      handle(data.request).then(
        (value) => reply({ id: data.id, ok: true, value }),
        (error: unknown) => reply({ id: data.id, ok: false, ...describe(error) }),
      );
    };
  };
  window.addEventListener('message', onMessage as EventListener);
  return () => {
    window.removeEventListener('message', onMessage as EventListener);
    port?.close();
  };
}

/** ハブの内部の事情は、ゲームに渡さない。 */
function describe(error: unknown): { code: string; message: string } {
  return error instanceof HubSdkError
    ? { code: error.code, message: error.message }
    : { code: 'internal', message: 'ハブで問題が起きました' };
}

import type {
  ErrorBody,
  OrderStatus,
  OrderView,
  OwnedItem,
  ProductView,
  SessionView,
} from '@hub/contracts';
import {
  CONNECT,
  HubSdkError,
  type HostRequest,
  type RequestMessage,
  type ResponseMessage,
} from './protocol.ts';

export { HubSdkError } from './protocol.ts';

export interface PurchaseResult {
  /** paid 以外なら、まだ何も手に入っていない。created は支払い待ち。 */
  status: OrderStatus;
  /** 手に入れたアイテム。ガチャは引いた順。 */
  items: OrderView['received'];
}

export interface Hub {
  /** 商品を買う。アンロックもガチャも同じ。確認と支払いの画面はハブが出す。 */
  buy(product: string): Promise<PurchaseResult>;
  /** そのアイテムを持っているか。 */
  has(item: string): Promise<boolean>;
  items(): Promise<OwnedItem[]>;
  /** 使うと減るアイテムを使い、残りの数を返す。 */
  use(item: string, quantity?: number): Promise<number>;
  /** 商品の一覧。価格とガチャの確率が入っている。 */
  products(): Promise<ProductView[]>;
}

export interface HubOptions {
  hubOrigin: string;
  /** ゲームを埋め込んでいるハブのウィンドウ。 */
  parent: Pick<Window, 'postMessage'>;
  fetch?: typeof fetch;
}

/** 期限の1分前には、新しいトークンに取り替える。 */
const RENEW_BEFORE_MS = 60_000;

export function createHub({ hubOrigin, parent, fetch = globalThis.fetch }: HubOptions): Hub {
  const askHost = connect(parent, hubOrigin);
  let session: Promise<SessionView> | undefined;

  async function getSession(): Promise<SessionView> {
    session ??= askHost({ type: 'session' }) as Promise<SessionView>;
    try {
      const current = await session;
      if (Date.parse(current.expiresAt) - Date.now() > RENEW_BEFORE_MS) return current;
    } catch (error) {
      session = undefined;
      throw error;
    }
    session = askHost({ type: 'session' }) as Promise<SessionView>;
    return session;
  }

  async function call<T>(
    method: 'GET' | 'POST',
    path: string,
    options: { body?: unknown; idempotent?: boolean } = {},
  ): Promise<T> {
    const { token } = await getSession();
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    if (options.idempotent) headers['idempotency-key'] = crypto.randomUUID();
    const send = () =>
      fetch(`${hubOrigin}/v1${path}`, {
        method,
        headers,
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      });
    // 通信が切れたら、同じ冪等キーで一度だけ送り直す。二重の注文にはならない。
    const response = await send().catch(send);
    if (!response.ok) {
      const { error } = (await response.json()) as ErrorBody;
      throw new HubSdkError(error.code, error.message);
    }
    return (await response.json()) as T;
  }

  const items = async () => (await call<{ items: OwnedItem[] }>('GET', '/me/items')).items;

  return {
    async buy(product) {
      const order = await call<OrderView>('POST', '/orders', {
        body: { product },
        idempotent: true,
      });
      await askHost({ type: 'checkout', orderId: order.id });
      // ハブの画面の返事ではなく、サーバーに残った結果を見る。
      const result = await call<OrderView>('GET', `/orders/${order.id}`);
      return { status: result.status, items: result.status === 'paid' ? result.received : [] };
    },
    has: async (item) => (await items()).some((owned) => owned.item === item),
    items,
    async use(item, quantity = 1) {
      const path = `/me/items/${encodeURIComponent(item)}/consume`;
      const result = await call<{ quantity: number }>('POST', path, {
        body: { quantity },
        idempotent: true,
      });
      return result.quantity;
    },
    async products() {
      const { gameId } = await getSession();
      return (await call<{ products: ProductView[] }>('GET', `/games/${gameId}/products`)).products;
    },
  };
}

/** ハブとの専用の通信路を開く。宛先のオリジンを指定するので、ほかのサイトには届かない。 */
function connect(parent: HubOptions['parent'], hubOrigin: string) {
  const { port1: port, port2 } = new MessageChannel();
  const waiting = new Map<number, (message: ResponseMessage) => void>();
  let lastId = 0;

  port.onmessage = ({ data }: MessageEvent<ResponseMessage>) => {
    waiting.get(data.id)?.(data);
    waiting.delete(data.id);
  };
  parent.postMessage({ type: CONNECT }, hubOrigin, [port2]);

  return (request: HostRequest) =>
    new Promise<unknown>((resolve, reject) => {
      const id = (lastId += 1);
      waiting.set(id, (message) => {
        if (message.ok) resolve(message.value);
        else reject(new HubSdkError(message.code, message.message));
      });
      port.postMessage({ id, request } satisfies RequestMessage);
    });
}

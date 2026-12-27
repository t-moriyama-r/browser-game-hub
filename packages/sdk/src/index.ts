import type { ErrorBody, OrderView, OwnedItem, SessionView } from '@hub/contracts';
import {
  CONNECT,
  HubSdkError,
  type HostRequest,
  type PurchaseReply,
  type PurchaseRequest,
  type RequestMessage,
  type ResponseMessage,
} from './protocol.ts';

export { HubSdkError } from './protocol.ts';

/**
 * ゲームの開発者が使う関数は、この3つだけ。
 * やめた、支払えなかった、もう持っている、といった案内はハブの画面が出す。
 * 例外になるのは、通信が切れたときと、商品の ID を間違えたときなどの開発中の誤りだけ。
 */
export interface Hub {
  /** アンロックを買う。使えるようになったら true、やめたら false。すでに持っていれば true。 */
  buy(product: string): Promise<boolean>;
  /** ガチャを引く。回数はハブの画面で選ぶ。引いた順に返し、やめたら空の配列。 */
  gacha(
    product: string,
    options?: { showResult?: boolean },
  ): Promise<{ id: string; name: string }[]>;
  /** 持ち物の一覧。ゲームの起動時に呼ぶと、前に買ったものが戻る。 */
  items(): Promise<OwnedItem[]>;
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

  async function get<T>(path: string): Promise<T> {
    const { token } = await getSession();
    const send = () =>
      fetch(`${hubOrigin}/v1${path}`, { headers: { authorization: `Bearer ${token}` } });
    const response = await send().catch(send);
    if (!response.ok) {
      const { error } = (await response.json()) as ErrorBody;
      throw new HubSdkError(error.code, error.message);
    }
    return (await response.json()) as T;
  }

  /** 支払いが済んだ注文を返す。ハブの画面の返事ではなく、サーバーに残った結果を見る。 */
  async function purchase(
    request: Omit<PurchaseRequest, 'type'>,
  ): Promise<OrderView | 'already_owned' | undefined> {
    const reply = (await askHost({ type: 'purchase', ...request })) as PurchaseReply;
    if (reply.result === 'already_owned') return 'already_owned';
    if (reply.result === 'closed') return undefined;
    const order = await get<OrderView>(`/orders/${reply.orderId}`);
    return order.status === 'paid' ? order : undefined;
  }

  return {
    async buy(product) {
      return (await purchase({ kind: 'grant', product, showResult: true })) !== undefined;
    },
    async gacha(product, { showResult = true } = {}) {
      const order = await purchase({ kind: 'gacha', product, showResult });
      if (order === undefined || order === 'already_owned') return [];
      return order.received.map(({ id, name }) => ({ id, name }));
    },
    items: async () => (await get<{ items: OwnedItem[] }>('/me/items')).items,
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

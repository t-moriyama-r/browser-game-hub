import type { ErrorBody, OrderView, SessionView } from '@hub/contracts';
import {
  CONNECT,
  HubSdkError,
  type HostRequest,
  type RequestMessage,
  type ResponseMessage,
} from './protocol.ts';

export interface HostOptions {
  /** ハブの画面のウィンドウ。 */
  window: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  /** ゲームの iframe の contentWindow。 */
  frame: MessageEventSource;
  gameOrigin: string;
  gameId: string;
  /** 確認と支払いの画面。閉じるまで待つ。支払いを始めるのは、この中で本人が押したときだけ。 */
  checkout: (order: OrderView) => Promise<void>;
  fetch?: typeof fetch;
}

/** ハブの側で、埋め込んだゲームからの依頼を受ける。返り値を呼ぶと受け付けをやめる。 */
export function attachGame({
  window,
  frame,
  gameOrigin,
  gameId,
  checkout,
  fetch = globalThis.fetch,
}: HostOptions): () => void {
  let port: MessagePort | undefined;
  let checkingOut = false;

  async function api<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const response = await fetch(`/hub${path}`, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const { error } = (await response.json()) as ErrorBody;
      throw new HubSdkError(error.code, error.message);
    }
    return (await response.json()) as T;
  }

  async function handle(request: HostRequest): Promise<unknown> {
    switch (request.type) {
      case 'session':
        return api<SessionView>('POST', '/sessions', { gameId });
      case 'checkout': {
        // 確認画面を重ねて出し、続けて押させるような使い方を防ぐ。
        if (checkingOut) throw new HubSdkError('conflict', '別の購入の確認中です');
        checkingOut = true;
        try {
          const id = encodeURIComponent(String(request.orderId));
          const order = await api<OrderView>('GET', `/orders/${id}`);
          // 同じ人の、別のゲームの注文は受けない。
          if (order.gameId !== gameId) throw new HubSdkError('not_found', '注文が見つかりません');
          if (order.status === 'created') await checkout(order);
          return null;
        } finally {
          checkingOut = false;
        }
      }
      default:
        throw new HubSdkError('invalid_request', '知らない依頼です');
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

function describe(error: unknown): { code: string; message: string } {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return typeof code === 'string' && typeof message === 'string'
    ? { code, message }
    : { code: 'internal', message: 'ハブで問題が起きました' };
}

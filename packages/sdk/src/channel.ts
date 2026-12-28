import {
  CONNECT,
  SdkError,
  type ConnectMessage,
  type HostRequest,
  type PurchaseProgress,
  type RequestMessage,
  type ResponseMessage,
} from './protocol.ts';

export interface Channel {
  /** onProgress は、答えが出る前に、途中の知らせが届くたびに呼ぶ。 */
  ask(request: HostRequest, onProgress?: (progress: PurchaseProgress) => void): Promise<unknown>;
  close(): void;
}

/** 購入画面との専用の通信路を開く。宛先のオリジンを指定するので、ほかのサイトには届かない。 */
export function connect(
  target: Pick<Window, 'postMessage'>,
  serviceOrigin: string,
  gameId: string,
): Channel {
  const { port1: port, port2 } = new MessageChannel();
  const waiting = new Map<number, (message: ResponseMessage) => void>();
  let lastId = 0;

  port.onmessage = ({ data }: MessageEvent<ResponseMessage>) => {
    waiting.get(data.id)?.(data);
    if (!('progress' in data)) waiting.delete(data.id);
  };
  target.postMessage({ type: CONNECT, gameId } satisfies ConnectMessage, serviceOrigin, [port2]);

  return {
    ask: (request, onProgress) =>
      new Promise((resolve, reject) => {
        const id = (lastId += 1);
        waiting.set(id, (message) => {
          if ('progress' in message) onProgress?.(message.progress);
          else if (message.ok) resolve(message.value);
          else reject(new SdkError(message.code, message.message));
        });
        port.postMessage({ id, request } satisfies RequestMessage);
      }),
    close: () => port.close(),
  };
}

/** ゲーム(iframe の中)とハブ(外側)が交わすメッセージの形。 */
export const CONNECT = 'hub:connect';

export type HostRequest = { type: 'session' } | { type: 'checkout'; orderId: string };

export interface RequestMessage {
  id: number;
  request: HostRequest;
}

export type ResponseMessage =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; code: string; message: string };

export class HubSdkError extends Error {
  override readonly name = 'HubSdkError';
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

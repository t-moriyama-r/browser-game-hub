/** ゲーム(iframe の中)とハブ(外側)が交わすメッセージの形。 */
import type { ProductView } from '@hub/contracts';

export const CONNECT = 'hub:connect';

export type HostRequest = { type: 'session' } | PurchaseRequest;

/** ゲームが頼めるのは「この商品を買う画面を出して」だけ。回数も価格も渡せない。 */
export interface PurchaseRequest {
  type: 'purchase';
  kind: ProductView['kind'];
  product: string;
  /** false なら、ガチャの結果の画面をハブが出さない。演出を自分で作るゲーム用。 */
  showResult: boolean;
}

export type PurchaseReply =
  { result: 'ordered'; orderId: string } | { result: 'already_owned' } | { result: 'closed' };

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

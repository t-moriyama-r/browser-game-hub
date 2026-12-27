/**
 * ゲームのページとハブの画面が交わすメッセージの形。
 * ハブの画面は、ゲームが開く小窓か、ハブに載せたときの外側のページで、どちらでも同じやり取りをする。
 */
import type { ProductView, SessionView } from '@hub/contracts';

/** ゲームからハブへ。専用の通信路(MessagePort)を添えて送る。 */
export const CONNECT = 'hub:connect';
/** 小窓からゲームへ。読み込みが終わり、依頼を受けられることを知らせる。 */
export const READY = 'hub:ready';

export interface ConnectMessage {
  type: typeof CONNECT;
  gameId: string;
}

/** ログインし直して、別の端末や前に買ったものを戻す。 */
export interface RestoreRequest {
  type: 'restore';
}

export type HostRequest =
  { type: 'hello' } | { type: 'session' } | RestoreRequest | PurchaseRequest;

/** ゲームが頼めるのは「この商品を買う画面を出して」だけ。回数も価格も払い方も渡せない。 */
export interface PurchaseRequest {
  type: 'purchase';
  kind: ProductView['kind'];
  product: string;
  /** false なら、ガチャの結果の画面をハブが出さない。演出を自分で作るゲーム用。 */
  showResult: boolean;
}

export type PurchaseReply = { session: SessionView } & (
  { result: 'ordered'; orderId: string } | { result: 'already_owned' } | { result: 'closed' }
);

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

/**
 * ゲームのページと購入画面が交わすメッセージの形。
 * 購入画面は、ゲームが開く小窓か、一覧に載せたときの外側のページで、どちらでも同じやり取りをする。
 */
import type { ProductView, SessionView } from '@game-api/contracts';

/** ゲームから購入画面へ。専用の通信路(MessagePort)を添えて送る。 */
export const CONNECT = 'purchase:connect';
/** 小窓からゲームへ。読み込みが終わり、依頼を受けられることを知らせる。 */
export const READY = 'purchase:ready';

export interface ConnectMessage {
  type: typeof CONNECT;
  gameId: string;
}

/** ログインし直して、別の端末や前に買ったものを戻す。 */
export interface RestoreRequest {
  type: 'restore';
}

/** 買わずに、ログインとゲームとの連携だけをする。change なら、別の人に替える。 */
export interface LoginRequest {
  type: 'login';
  change: boolean;
}

export type PopupRequest = RestoreRequest | LoginRequest | PurchaseRequest;
/** session は画面を出さずに、いまの人のトークンだけを頼む。いなければ null が返る。 */
export type HostRequest = { type: 'hello' } | { type: 'session' } | PopupRequest;

/** ゲームが頼めるのは「この商品を買う画面を出して」だけ。回数も価格も払い方も渡せない。 */
export interface PurchaseRequest {
  type: 'purchase';
  kind: ProductView['kind'];
  product: string;
  /** false なら、ガチャの結果の画面を出さない。演出を自分で作るゲーム用。 */
  showResult: boolean;
}

/** ログインや連携をやめたときは、session が null になり、ゲームには何も渡らない。 */
export type PurchaseReply =
  | { session: SessionView | null; result: 'closed' }
  | { session: SessionView; result: 'already_owned' }
  | { session: SessionView; result: 'ordered'; orderId: string };

export interface RequestMessage {
  id: number;
  request: HostRequest;
}

export type ResponseMessage =
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; code: string; message: string };

export class SdkError extends Error {
  override readonly name = 'SdkError';
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * ゲームのページと購入画面が交わすメッセージの形。
 * 購入画面は、ゲームが開く小窓か、一覧に載せたときの外側のページで、どちらでも同じやり取りをする。
 */
import type { DeviceKey, ProductView, ProofRefusal, SessionView } from '@game-api/contracts';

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
  /** 遊んでいる端末の公開鍵。押されたときに、サーバーへ渡す。 */
  key: DeviceKey;
}

export type PopupRequest = RestoreRequest | PurchaseRequest;
export type HostRequest = { type: 'hello' } | PopupRequest;

/** ゲームが頼めるのは「この商品を買う画面を出して」だけ。回数も価格も払い方も渡せない。 */
export interface PurchaseRequest {
  type: 'purchase';
  key: DeviceKey;
  kind: ProductView['kind'];
  product: string;
  /** false なら、ガチャの結果の画面を出さない。演出を自分で作るゲーム用。 */
  showResult: boolean;
}

/** ログインや連携をやめたときは、session が null になり、ゲームには何も渡らない。 */
export type PurchaseReply =
  | { session: SessionView | null; result: 'closed' }
  | { session: SessionView; result: 'already_owned' }
  | { session: SessionView; result: 'ordered'; orderIds: string[] };

/**
 * 購入の途中で送る知らせ。買う人が結果の画面を待たずに小窓を閉じても、ゲームが買ったものを受け取れるようにする。
 * 本人が「買う」を押して、ゲームとつないだあとにだけ届く。
 */
export interface PurchaseProgress {
  session: SessionView;
  orderId: string;
  /** カードの入力が済み、支払いの通知を待っている。 */
  submitted: boolean;
}

/**
 * 小窓を使えないサイトで、ページごと移動して頼む形。中身は住所の # の後ろに入れるので、サーバーの記録には残らない。
 */
export interface PageRequest {
  gameId: string;
  /** 終わったら戻るページ。 */
  back: string;
  /** 自分が始めた移動の戻りだけを受け取るための、使い捨ての値。 */
  state: string;
  request: PopupRequest;
}

export type PageReply = { state: string } & (
  { session: SessionView | null } | { error: { code: string; message: string } }
);

const PAGE_PREFIX = '#purchase=';

export const toFragment = (value: PageRequest | PageReply) =>
  `${PAGE_PREFIX}${encodeURIComponent(JSON.stringify(value))}`;

/**
 * 退会や連携の解除のあとに、つないでいたゲームを開くリンクに付ける。端末の証明を、すぐに再確認させる。
 * 合図だけなので、ほかの人が送りつけても、買ったものは消えない。
 */
export const RECHECK = 'recheck';
export const recheckUrl = (url: string): string =>
  `${url.split('#')[0] ?? ''}${PAGE_PREFIX}${encodeURIComponent(JSON.stringify(RECHECK))}`;

/** この形の # でなければ undefined。 */
export function fromFragment(hash: string): unknown {
  if (!hash.startsWith(PAGE_PREFIX)) return undefined;
  try {
    return JSON.parse(decodeURIComponent(hash.slice(PAGE_PREFIX.length)));
  } catch {
    return null;
  }
}

export interface RequestMessage {
  id: number;
  request: HostRequest;
}

export type ResponseMessage =
  | { id: number; progress: PurchaseProgress }
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; code: string; message: string };

export class SdkError extends Error {
  override readonly name = 'SdkError';
  readonly code: string;
  /** 購入の証明を断られたとき、端末から消すか、止めるだけにするか。 */
  readonly proof: ProofRefusal | undefined;

  constructor(code: string, message: string, proof?: ProofRefusal) {
    super(message);
    this.code = code;
    this.proof = proof;
  }
}

import type { KeyObject } from 'node:crypto';
import type { PayMethod } from '@game-api/contracts';
import type { Database } from '@game-api/db';
import type { PaymentProvider } from '@game-api/payments';

export interface PurchaseAttempt {
  userId: string;
  /** 全ゲーム共通のコインを買うときは null。 */
  gameId: string | null;
  orderId: string;
  amount: number;
  currency: 'JPY';
  kind: 'grant' | 'gacha' | 'coins';
  payWith: PayMethod;
}

/** 年齢、月の上限額、不正対策など、買ってよいかの規則。まだ決まっていないので外から渡す。 */
export type PurchaseGuard = (
  attempt: PurchaseAttempt,
) => PurchaseDecision | Promise<PurchaseDecision>;
export type PurchaseDecision = { allowed: true } | { allowed: false; reason: string };

/** コインの決まり。どれもまだ確定していないので、コードには埋め込まず、外から渡す。 */
export interface CoinSettings {
  /** 1コインの円。売り始めた後は変えられない。 */
  yenPerCoin: number;
  /** 売る枚数の組み合わせ。 */
  packs: number[];
  /** 買った日から使える月数。6か月を超えると、前払式支払手段の規制の対象になり得る。 */
  validMonths: number;
  /** 1人が持てる枚数。これを超える購入は始められない。 */
  maxBalance: number;
  /** shared は全ゲーム共通、game はゲームごとに別のコイン。 */
  scope: 'shared' | 'game';
}

export interface CoreOptions {
  db: Database;
  /** 先頭が、新しい支払いに使う決済手段。残りは過去の注文の通知と返金のために置く。 */
  providers: [PaymentProvider, ...PaymentProvider[]];
  /** トークンの発行者。サービスの URL。 */
  issuer: string;
  signingKey: KeyObject;
  purchaseGuard: PurchaseGuard;
  /** http://localhost からの呼び出しを、登録なしで受けるか。本番では false にする。 */
  allowLocalhost: boolean;
  /** 登録されたページの HTML を取ってくる。既定では、公開されたインターネットの https だけにつなぐ。 */
  fetchPage?: (url: string) => Promise<string>;
  /** プレイヤーのトークンの日数。遊ぶたびに延びる。 */
  sessionDays?: number;
  /** null なら、コインを使わない。都度払いの商品だけを登録できる。 */
  coins: CoinSettings | null;
  /** 購入できる年齢。null なら確かめない。誕生日は日本の日付で数える。 */
  minimumAge: number | null;
  /** カードの不正利用の警告が届いたとき、この額(円)以下なら自動で全額を返金する。 */
  autoRefundMax?: number;
  /** 使うと減る品を登録できるか。前払式支払手段の扱いが決まるまで、本番では false にする。 */
  allowConsumables: boolean;
  /** 0 以上 max 未満の整数を返す。既定は暗号用の乱数。 */
  random?: (max: number) => number;
}

export type CoreContext = Required<CoreOptions>;

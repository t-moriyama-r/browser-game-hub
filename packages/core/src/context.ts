import type { KeyObject } from 'node:crypto';
import type { Database } from '@hub/db';
import type { PaymentProvider } from '@hub/payments';

export interface PurchaseAttempt {
  userId: string;
  gameId: string;
  orderId: string;
  amount: number;
  currency: 'JPY';
  kind: 'grant' | 'gacha';
}

/** 年齢、月の上限額、不正対策など、買ってよいかの規則。まだ決まっていないので外から渡す。 */
export type PurchaseGuard = (
  attempt: PurchaseAttempt,
) => PurchaseDecision | Promise<PurchaseDecision>;
export type PurchaseDecision = { allowed: true } | { allowed: false; reason: string };

export interface CoreOptions {
  db: Database;
  /** 先頭が、新しい支払いに使う決済手段。残りは過去の注文の通知と返金のために置く。 */
  providers: [PaymentProvider, ...PaymentProvider[]];
  /** トークンの発行者。ハブの URL。 */
  issuer: string;
  signingKey: KeyObject;
  purchaseGuard: PurchaseGuard;
  /** 使うと減る品を登録できるか。前払式支払手段の扱いが決まるまで、本番では false にする。 */
  allowConsumables: boolean;
  /** 0 以上 max 未満の整数を返す。既定は暗号用の乱数。 */
  random?: (max: number) => number;
}

export type CoreContext = Required<CoreOptions>;

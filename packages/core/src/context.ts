import type { KeyObject } from 'node:crypto';
import type { PayMethod } from '@game-api/contracts';
import type { FetchFile, Reviewer, Runner } from '@game-api/checks';
import type { Database, MailLetter } from '@game-api/db';
import type { PaymentProvider, PayoutProvider } from '@game-api/payments';
import type { PurchaseLimits } from './limits.ts';
import type { Support } from './mail-text.ts';
import type { Mailer } from './mails.ts';
import type { FetchPage } from './page-fetcher.ts';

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

/** 運営に知らせること。 */
export type OperatorAlert =
  | { kind: 'sales_stopped'; gameId: string; reason: string }
  | { kind: 'sales_near_limit'; developerId: string; sold: number; limit: number }
  /** 品を確かめる AI の費用が、月の上限に近づいた。 */
  | { kind: 'checks_near_budget'; spent: number; budget: number }
  /** 何度か試しても、品を確かめられなかった。 */
  | { kind: 'check_failed'; gameId: string; reason: string }
  /** 売っている品を、自動では決められなくなった。until までに見なければ、販売が止まる。 */
  | { kind: 'check_urgent'; gameId: string; productId: string; until: Date }
  /** 自動の返金が、今日の上限に届いた。game ならそのゲームだけ、service なら全部を、明日まで人に回す。 */
  | { kind: 'refunds_stopped'; scope: 'game' | 'service'; gameId: string }
  /** 自動の返金を、決済会社に何度か頼んでもできなかった。 */
  | { kind: 'refund_failed'; orderId: string }
  | { kind: 'mail_failed'; mailId: string; letter: MailLetter['kind'] };

/** 誰でも登録できる分の守り。金額と件数は不正の手がかりになるので、本番の値は設定から渡す。 */
export interface SellerRules {
  /** 新しい開発者が1か月に売れる上限(円)。null なら置かない。 */
  newDeveloperMonthlySales: number | null;
  /** 申し立てか不正利用の警告がこの件数になったゲームは、販売を自動で止める。 */
  stopSalesAfterReports: number;
}

/** 品が本当に動くかの確認。どの数も、費用と不正の手がかりになるので、本番の値は設定から渡す。 */
export interface CheckOptions {
  reviewer: Reviewer;
  runner: Runner;
  /** ゲームのファイルを取ってくる。既定では、公開されたインターネットの https だけにつなぐ。 */
  fetchFile?: FetchFile;
  /** 1つのゲームを、1日に AI で確かめる回数。 */
  perDay: number;
  /** 続けてテスト購入した品を1回にまとめるために、始める前に待つ時間(ミリ秒)。その日に確かめた回数ごとに、倍に延びる。書かなければ1分。 */
  gatherMs?: number;
  /** この日数のあいだ売れも確かめもしていない品は、ページが変わっても、次に売れるまで確かめない。 */
  idleDays: number;
  /** AI の費用の、1か月の上限(円)。8割を超えると急がない見直しから止める。null なら置かない。 */
  monthlyBudget: number | null;
  /** 人が通した品に、別のこの人数から「使えない」が届いたら、急ぎで人に見直してもらう。 */
  reporters: number;
  /** 動く品への「使えない」がこの回数続いた人の知らせは、自動で見直さずに人が見る。 */
  falseReports: number;
  /** 動かないと確かめた品を、人を待たずに返金する範囲。null なら、返金はすべて人が決める。 */
  refunds: AutoRefundRules | null;
  /**
   * 自動では決められない品を、人が見るまで売り続けてよい時間(ミリ秒)。過ぎたら止める。
   * changed は、売っている品の中身が変わったときと、ページを開けなくなったとき(書かなければ3日)。
   * reported は、そういう品に「使えない」が届いたときと、人が通した品に別の人たちから届いたとき(書かなければ1日)。
   */
  reviewWithin?: { changed?: number; reported?: number };
  /** http://localhost のゲームも確かめるか。サービス自身を localhost で動かしているときだけ。 */
  includeLocalhost?: boolean;
}

/**
 * 人を待たずに返金してよい範囲。超えた分は人が決める。確かめた結果がまとめて間違っていたときに、損を止める。
 * いまは、お金の動かない練習用の環境だけで使える。
 */
export interface AutoRefundRules {
  /** 1件の上限(円)。 */
  perOrder: number;
  /** 1人が、この日数のあいだに受けられる件数。 */
  perMember: { count: number; days: number };
  /** 1つのゲームで、1日に返す件数。 */
  perGame: number;
  /** サービス全体で、1日に返す額(円)。 */
  perDay: number;
}

/** 振込の条件。国によって、使う会社と費用が違う。 */
export interface PayoutTerms {
  /** 最低入金額。開発者の取り分がこの額(円)になるまで、振り込まずに繰り越す。 */
  minimum: number;
  /** 振込1回にかかる実費。固定の額(円)と、振り込む額に対する率(%)。最低入金額に届かないまま販売をやめる人の、最後の振込から引く。 */
  cost: { fixed: number; percent: number };
}

export interface PayoutRules {
  /** 売上のうち、サービスの取り分(%)。 */
  servicePercent: number;
  /** 支払い1件にかかる、決済の手数料(%)。返金しても戻らないので、品が動かずに返した分は、開発者の取り分から引く。 */
  paymentFeePercent: number;
  /** 振込先の口座がある国(ISO 3166-1 の2文字)ごとの条件。ない国は other を使う。 */
  terms: { other: PayoutTerms } & Partial<Record<string, PayoutTerms>>;
}

export interface CoreOptions {
  db: Database;
  /** 先頭が、新しい支払いに使う決済手段。残りは過去の注文の通知と返金のために置く。 */
  providers: [PaymentProvider, ...PaymentProvider[]];
  /** 開発者への振込に使う会社。国が合う最初のものを使う。 */
  payoutProviders: PayoutProvider[];
  sellerRules: SellerRules;
  payoutRules: PayoutRules;
  /** null なら、品の動きを確かめずに売る。 */
  checks: CheckOptions | null;
  mailer: Mailer;
  support: Support;
  onOperatorAlert?: (alert: OperatorAlert) => Promise<void>;
  /** トークンの発行者。サービスの URL。 */
  issuer: string;
  signingKey: KeyObject;
  purchaseGuard: PurchaseGuard;
  /**
   * http://localhost からの購入を、本物と同じ決済に回すか。既定は false で、必ずテスト購入になる。
   * true にできるのは、このサービス自身を localhost で動かしているときだけ。
   */
  chargeOnLocalhost?: boolean;
  /** 登録されたページの HTML を取ってくる。既定では、公開されたインターネットの https だけにつなぐ。 */
  fetchPage?: FetchPage;
  /** プレイヤーのトークンの日数。遊ぶたびに延びる。 */
  sessionDays?: number;
  /** 遊び続けていても、ログインからこの日数でトークンが切れる。 */
  sessionMaxDays?: number;
  /** null なら、コインを使わない。都度払いの商品だけを登録できる。 */
  coins: CoinSettings | null;
  /** 購入できる年齢。null なら確かめない。誕生日は日本の日付で数える。 */
  minimumAge: number | null;
  /** 1人が1か月(日本の暦)に、お金で払える上限(円)。null なら上限を置かない。コインで払う分は、コインを買ったときに数える。 */
  monthlyLimit: number | null;
  limits?: PurchaseLimits;
  /** 1人が登録できるゲームの数。誰でも登録できるので、機械での大量の登録を止める。 */
  gamesPerDeveloper?: number;
  /** カードの不正利用の警告が届いたとき、この額(円)以下なら自動で全額を返金する。 */
  autoRefundMax?: number;
  /** 使うと減る品を登録できるか。前払式支払手段の扱いが決まるまで、本番では false にする。 */
  allowConsumables: boolean;
  /** 0 以上 max 未満の整数を返す。既定は暗号用の乱数。 */
  random?: (max: number) => number;
}

export type CoreContext = Required<CoreOptions>;

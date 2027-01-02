/**
 * 決済手段の差し替え口。
 *
 * 決済会社ごとの違い(1回ごとの支払い、まとめ払い、前払い残高、画面の移動の有無)は、
 * すべてこの内側に閉じ込める。注文、権利、抽選、台帳の側は、下の PaymentEvent だけを見る。
 */
export interface PaymentProvider {
  /** 注文と通知に残る名前。後から変えない。 */
  readonly name: string;

  /** お金の動かない、練習用の環境か。 */
  readonly isTest: boolean;

  /** 1件で受けられる最低額(円)。これより安い品は売れない。 */
  readonly minimumAmount: number;

  /**
   * 支払いを始める。通信が切れると同じ注文で再び呼ばれるので、
   * orderId を冪等キーとして扱い、2回目も同じ支払いを返すこと。
   */
  createCheckout(input: CheckoutInput): Promise<Checkout>;

  /**
   * 支払いの画面を、期限より前に閉じる。reference は Checkout のもの。
   * もう払えないと分かったときだけ true を返す。先に払われていれば false。
   */
  expireCheckout(reference: string): Promise<boolean>;

  /**
   * 決済会社からの通知の署名を確かめ、共通の形に直す。
   * 署名が違えば InvalidSignatureError を投げる。こちらに関係のない通知なら null を返す。
   */
  parseEvent(input: WebhookInput): Promise<PaymentEvent | null>;

  /**
   * 決済会社に残っている出来事を、起きた順に返す。since は含み、until は含まない。届かなかった通知を取り直すために使う。
   * read は parseEvent と同じ形に直す。1つが読めなくても残りを使えるように、呼ばれるまで直さない。
   */
  listEvents(range: { since: Date; until: Date }): Promise<PastEvent[]>;

  /** 支払いの画面のいま。held は枠を押さえただけ、paid は払い終えた、closed はもう払えない。 */
  checkoutState(reference: string): Promise<CheckoutState>;

  /**
   * 押さえたカードの枠から amount だけを引き落とし、残りは放す。何度頼んでも、引き落とすのは1回だけにすること。
   * 期限が切れたか取り消されて、もう引き落とせないと分かったときだけ false を返す。
   */
  capture(paymentId: string, amount: number): Promise<boolean>;

  /**
   * 押さえたカードの枠を、引き落とさずに放す。何度頼んでもよい。
   * もう引き落としていて放せないときだけ false を返す。
   */
  cancelAuthorization(paymentId: string): Promise<boolean>;

  /** 買う人が残すと選んだカード。選んでいないか、もう外していれば null。 */
  savedCard(customer: string): Promise<SavedCard | null>;

  /** この顧客に付いたカードを、残らず外す。外したカードは、二度と支払いに使えない。何度頼んでもよい。 */
  forgetCards(customer: string): Promise<void>;

  /** この仕組みの支払いでできて、まだ forgetCards をしていない顧客。控えそこねた分を見つけるために使う。 */
  listCustomers(range: { since: Date; until: Date }): Promise<string[]>;

  /** 支払いに使ったカードの、決済会社での番号。支払いが見つからないか、カードでなければ null。 */
  cardOf(paymentId: string): Promise<string | null>;
}

/** 画面に出せる、カードの見分け方。番号は末尾4桁だけ。 */
export interface SavedCard {
  brand: string;
  last4: string;
  expiresYear: number;
  expiresMonth: number;
}

/**
 * 支払いの画面でのカードの扱い。offer はカードを残すかを買う人に選んでもらい、saved は残したカードを出す。
 * note は、選ぶ欄のそばに出す、使い道の説明。customer は、決済会社の側の顧客の番号。
 */
export type CardUse = { kind: 'offer'; note: string } | { kind: 'saved'; customer: string };

export interface CheckoutInput {
  orderId: string;
  /** だれの売上か。支払いに付けておき、振り込む前に確かめる。 */
  developerId: string;
  amount: number;
  currency: 'JPY';
  description: string;
  /** 支払いの画面の言葉。 */
  locale: 'ja' | 'en';
  /** 省くと、カードを残すかを聞かず、残したカードも出さない。同じ注文では、何度呼んでも同じにする。 */
  card?: CardUse | undefined;
  /** この時刻を過ぎたら払えないようにする。同じ注文では、何度呼んでも同じ時刻になる。 */
  expiresAt: Date;
}

export interface Checkout {
  /** 決済会社の側の番号。 */
  reference: string;
  action: CheckoutAction;
  /** この時刻を過ぎると支払えない。 */
  expiresAt: Date;
}

export type CheckoutAction =
  /** 購入画面の中に、決済会社の入力欄を埋め込む。ページを移らないので、ゲームとの通信が切れない。 */
  | { type: 'stripe'; publishableKey: string; clientSecret: string }
  | { type: 'redirect'; url: string }
  | { type: 'none' };

export interface WebhookInput {
  headers: Headers;
  /** 署名は受け取ったままの本文に対して確かめるので、加工前の文字列を渡す。 */
  rawBody: string;
}

export interface PastEvent {
  /** 通知の番号と同じもの。 */
  id: string;
  createdAt: Date;
  read: () => PaymentEvent | null;
}

export type CheckoutState = 'open' | 'held' | 'paid' | 'closed';

export type PaymentEvent = AuthorizedEvent | SettlementEvent | RiskEvent;

interface EventBase {
  /** 通知ごとの番号。同じ番号は一度だけ処理する。 */
  id: string;
  /** 支払いごとの番号。同じ注文への二重の支払いを見分けるために使う。 */
  paymentId: string;
}

/** カードの枠を押さえた知らせ。お金はまだ動いていないので、売ってよいかをここで見て、引き落とすかどうかを決める。 */
export interface AuthorizedEvent extends EventBase {
  type: 'payment.authorized';
  orderId: string;
  amount: number;
  currency: string;
  /** カードを発行した国の2文字の記号。分からなければ null。 */
  cardCountry: string | null;
  /** 決済会社がカードごとに付ける番号。同じカードなら、別の会員が使っても同じになる。カードの番号ではない。 */
  cardId: string | null;
  /** カード会社の本人確認の結果。分からなければ入らない。済んだのは authenticated だけ。 */
  authentication?: string | null | undefined;
  /** 枠の期限。分からなければ入らない。 */
  holdUntil?: Date | undefined;
  /** この支払いでできたか、使った顧客の番号。 */
  customer?: string | null | undefined;
}

/** お金が動いた、または動かなかった知らせ。 */
export interface SettlementEvent extends EventBase {
  type: 'payment.succeeded' | 'payment.failed' | 'payment.refunded';
  orderId: string;
  amount: number;
  currency: string;
  /** 決済会社の側で起きた時刻。返金と、その失敗の順番を見分ける。 */
  occurredAt?: Date | undefined;
}

/**
 * カード会社の側で起きたこと。注文の番号は入っていないので、支払いの番号で注文を探す。
 * fraud_warning は不正利用の疑いの警告、disputed は申し立てで、dispute_ はその結果。
 * refund_failed は、済んだはずの返金が買った人に届かず、お金がこちらに戻ってきたこと。
 */
export interface RiskEvent extends EventBase {
  type:
    | 'payment.fraud_warning'
    | 'payment.disputed'
    | 'payment.dispute_won'
    | 'payment.dispute_lost'
    | 'payment.refund_failed';
  /** 申し立ての番号。1つの支払いに、別の申し立てが来ることもある。申し立てとその結果に入る。 */
  disputeId?: string | undefined;
  /** 申し立てに反論できる期限。申し立ての通知にだけ入り、分からなければ入らない。 */
  respondBy?: Date | undefined;
  /** 申し立てられた額か、失敗した返金の額。申し立ては、支払いの一部だけのこともある。 */
  amount?: number | undefined;
  /** 申し立てられた額の通貨。申し立てとその結果にだけ入る。 */
  currency?: string | undefined;
  /** 返金が失敗した時刻。refund_failed にだけ入る。 */
  occurredAt?: Date | undefined;
}

export class InvalidSignatureError extends Error {
  override readonly name = 'InvalidSignatureError';
}

/**
 * 振込を送る側の差し替え口。振込のプログラムだけが使い、画面と API には渡さない。
 * 振込先の登録と通知の受け取りは PayoutProvider、お金を動かすことと、会社に残る記録を読むことは、こちらに分ける。
 */
export interface PayoutSender {
  /** PayoutProvider と同じ名前。 */
  readonly name: string;

  /**
   * since より後に、会社の口座で動いたお金を、古い順に。返金や申し立ては、支払いがどれだけ古くても入る。
   * isKnown が true を返す支払いは、もう控えにあるので、売上の動きを省いてよい。
   */
  listMoney(since: Date, isKnown: IsKnown): Promise<MoneyMove[]>;

  /**
   * 払ったカードに、合わせて total になるまで返す。同じ total で2回呼んでも、1回しか返さない。この支払いの、これまでの返金をすべて答える。
   * 会社がこの支払いへの返金を受け付けなければ RefundRefusedError、会社の残高が足りなければ BalanceShortError を投げる。
   */
  refund(input: RefundInput): Promise<ReturnRecord[]>;
  /** この支払いの、これまでの返金のすべて。失敗したものと、取り消したものは入れない。 */
  returnsOf(payment: Pick<RefundInput, 'paymentId'>): Promise<ReturnRecord[]>;

  /** 振込先のいま。送る直前に聞く。 */
  getPayee(account: string): Promise<Payee>;
  /**
   * 送金を頼む。結果は通知で届く。key が同じなら、2回呼んでも1回しか送らない。
   * この相手に送れなければ BankGoneError、前に送った分と中身が違えば TransferMismatchError、
   * 会社の残高が足りなければ BalanceShortError を投げる。ほかの誤りは、送ったかどうかが分からない。
   */
  send(input: SendInput): Promise<void>;
  /** 頼んだ振込の、銀行での結果。頼んでいなければ null。相手のアカウントを見られなければ BankGoneError を投げる。 */
  resultOf(sent: Pick<SendInput, 'key' | 'account'>): Promise<'pending' | 'paid' | 'failed' | null>;
  /**
   * 銀行に断られた分を、開発者の残高から、会社の口座へ戻す。もう戻してあれば、何もしない。
   * この依頼では1度も送っていなければ false。true なら、戻ったお金は listMoney に出る。
   */
  takeBack(sent: Pick<SendInput, 'key' | 'payoutId' | 'account'>): Promise<boolean>;
}

type IsKnown = (paymentId: string) => Promise<boolean>;

/**
 * 会社の口座で動いたお金の1件。売上も返金も、ここに出た円の額だけを使う。
 * 支払いに書いてある額は、通貨が違うことも、一部しか引き落としていないこともあるので、額としては読まない。
 */
export type MoneyMove = {
  /** 動きの番号。同じ動きを何度読んでも、これで見分ける。 */
  id: string;
  at: Date;
  /** 口座に入る向きを正にする(円)。手数料は引いていない。 */
  amount: number;
} & (
  | SaleMove
  | ({ type: 'return' } & Pick<ReturnRecord, 'returnId' | 'kind'> & { paymentId: string })
  | TransferMove
  | BackMove
  /** この仕組みからは起きない動き。支払いなら、その番号も付ける。 */
  | { type: 'odd'; why: string; paymentId: string | null }
  /** 売上にも振込にも関わらない動き。 */
  | { type: 'other'; name: string }
);

/** この仕組みで始めた支払い。円で、カードで、押さえた額までを1回で引き落とし、ほかの口座に分けていないことを確かめてある。 */
export interface SaleMove {
  type: 'sale';
  paymentId: string;
  /** 支払いを始めたときに付けた、注文と開発者の番号。あとからは書き換えられない。 */
  order: string;
  developer: string;
  /** 返金しても戻らない、実際の手数料。 */
  fee: number;
}

/** 会社の口座から、開発者へ移したお金。 */
export interface TransferMove {
  type: 'transfer';
  transferId: string;
  /** どの振込の、どの依頼として送ったか。このプログラムの外から送られたものでは null。 */
  payoutId: string | null;
  key: string | null;
  account: string;
}

/** 開発者へ移したお金が、会社の口座に戻った。 */
export interface BackMove {
  type: 'back';
  transferId: string;
}

/** 支払いから、返金か申し立てで出ていったお金と、戻ったお金。 */
export interface ReturnRecord {
  /** 動きの番号。会社がまだお金を動かしていなければ null。 */
  id: string | null;
  returnId: string;
  kind: 'refund' | 'dispute';
  amount: number;
  at: Date;
}

export interface RefundInput {
  order: string;
  paymentId: string;
  /** 引き落とした額と、そのうち、返し終えた形にする合計。前に返した分も入れる。 */
  sale: number;
  total: number;
  /** 今回返すと決めた額。前の返金が一覧に出るのが遅れても、これより多くは頼まない。 */
  amount: number;
}

export interface Payee {
  bank: { id: string; holder: string | null; last4: string } | null;
  /** 本人への知らせを送る先。 */
  email: string | null;
}

export interface SendInput {
  key: string;
  payoutId: string;
  /** 会社の側の、開発者の番号と、送る先の口座の番号。確かめたあとで替わっても、別の口座へは送らない。 */
  account: string;
  bankId: string;
  amount: number;
  currency: 'JPY';
  /** この依頼の送金は、もう記録で見つけてある。二度は送金せず、銀行への振込だけを頼む。 */
  isMoved?: boolean;
}

/** 送る先の口座か、開発者のアカウントが、もうないか、使えない。 */
export class BankGoneError extends Error {
  constructor(cause?: unknown) {
    super('the account to pay out to is gone or cannot be used', { cause });
  }
}

/** 会社の口座の残高が足りない。お金は動いていない。 */
export class BalanceShortError extends Error {
  constructor(cause?: unknown) {
    super('the balance is too low', { cause });
  }
}

/** 同じ振込として、別の額か、別の人へ送ってある。 */
export class TransferMismatchError extends Error {
  constructor() {
    super('a transfer for this payout already exists with different contents');
  }
}

/** 期限が過ぎたなどの理由で、この支払いには返金できない。頼み直しても変わらない。 */
export class RefundRefusedError extends Error {
  constructor(cause: unknown) {
    super('the payment company refused this refund', { cause });
  }
}

/** 支払いに付ける番号。どの注文の、どの開発者の売上かを、決済会社の側にも残す。 */
export const paymentTag = (orderId: string, developerId: string) => `${orderId}.${developerId}`;
export function readTag(tag: string | null): { order: string; developer: string } | null {
  const [order, developer, ...rest] = (tag ?? '').split('.');
  return order && developer && rest.length === 0 ? { order, developer } : null;
}

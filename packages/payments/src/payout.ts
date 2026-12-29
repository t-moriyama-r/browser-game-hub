import type { WebhookInput } from './provider.ts';

/**
 * 開発者への振込の差し替え口。国ごとに別の会社を使える。
 * 誰にいくら払うかはこの外で決める。口座番号と本人確認の書類は相手の会社が持ち、こちらは番号だけを受け取る。
 */
export interface PayoutProvider {
  /** 振込の記録に残る名前。後から変えない。 */
  readonly name: string;
  /** この会社で振り込める国(ISO 3166-1 の2文字)。 */
  readonly countries: readonly string[];
  /** 本人確認と口座の入力欄を開く。reference を渡すと、前の続きから。 */
  startOnboarding(input: OnboardingInput): Promise<Onboarding>;
  /** 登録ずみの口座を替える入力欄を開く。本人と確かめた人にだけ見せること。 */
  startBankChange(reference: string): Promise<Onboarding['action']>;
  getAccount(reference: string): Promise<PayoutAccount>;
  /** 送金を頼む。結果は通知で受け取る。key が同じなら、2回呼んでも1回しか送らない。 */
  /** 口座がもうなければ BankGoneError を投げる。 */
  send(input: SendInput): Promise<void>;
  /** 通知の署名を確かめ、共通の形に直す。署名が違えば InvalidSignatureError を投げる。 */
  parseEvent(input: WebhookInput): Promise<PayoutEvent | null>;
}

/** incomplete は入力の途中、restricted は相手の会社が止めている。 */
export type PayoutAccountStatus = 'incomplete' | 'ready' | 'restricted';

export interface PayoutAccount {
  status: PayoutAccountStatus;
  /** 本人確認で確かめた名前。運営が見比べるときだけ使い、こちらには残さない。 */
  name: string | null;
  /** 振り込む先の口座。id は相手の会社が付けた番号で、口座番号ではない。口座を替えると変わる。 */
  bank: {
    id: string;
    holder: string | null;
    /** 運営が本人に確かめるための、銀行の名前と下4桁。こちらには残さない。 */
    label: string;
    /** 相手の会社が口座ごとに付ける番号。同じ口座なら、別の開発者が登録しても同じになる。口座番号ではない。 */
    fingerprint: string | null;
  } | null;
}

export interface OnboardingInput {
  developerId: string;
  /** 振込の会社からの連絡先。 */
  email: string;
  country: string;
  reference: string | null;
  /** 口座の欄も出すか。もう口座があるときは出さず、本人確認の書類などだけを受ける。 */
  collectsBank: boolean;
}

export interface Onboarding {
  /** 相手の会社の側の番号。 */
  reference: string;
  /** stripe は、管理画面の中に Stripe の入力欄を埋め込む。none は、入れるものがない。 */
  action:
    | {
        type: 'stripe';
        publishableKey: string;
        clientSecret: string;
        component: 'account-onboarding' | 'account-management';
      }
    | { type: 'none' };
}

/** 送る先の口座が、もうないか、使えない。1円も送っていない。 */
export class BankGoneError extends Error {
  constructor() {
    super('the bank account to pay out to is gone');
  }
}

export interface SendInput {
  /** 送る先の口座に付いた番号。確かめたあとで替わっても、別の口座へは送らない。null なら、いまの口座へ送る。 */
  bankId: string | null;
  key: string;
  payoutId: string;
  reference: string;
  amount: number;
  currency: 'JPY';
}

/** account.updated は、変わったことだけを伝える。届く順番は入れ替わるので、いまの状態は getAccount で聞く。 */
export type PayoutEvent = { id: string } & (
  | { type: 'account.updated'; reference: string }
  /** key は、頼んだときの SendInput のもの。 */
  | { type: 'payout.paid' | 'payout.failed'; payoutId: string; key: string }
);

import Stripe from 'stripe';
import {
  BalanceShortError,
  BankGoneError,
  RefundRefusedError,
  readTag,
  TransferMismatchError,
  type MoneyMove,
  type Payee,
  type PayoutSender,
  type RefundInput,
  type ReturnRecord,
  type SendInput,
} from './payout-sender.ts';
import { createClient, modeOf, type StripeKeys } from './stripe.ts';
import { payoutBankOf } from './stripe-payout.ts';

/** 支払いの画面を、一度に引く数。 */
const AT_ONCE = 8;
/**
 * 会社の口座から出ていくが、開発者にも買った人にも行かないもの。
 * ここにない種類の出金は、この仕組みからは起きないので、止めて人が見る。
 */
const PLAIN_OUT = [
  ...['stripe_fee', 'tax_fee', 'payout', 'reserved_funds'],
  ...['payment_network_reserve_hold', 'payout_minimum_balance_hold'],
];
/** 送ったお金が戻る動き。 */
const BACKS = ['transfer_refund', 'transfer_failure', 'transfer_cancel'];
const RETURNS = ['refund', 'refund_failure', 'adjustment'];

const seconds = (at: Date) => Math.floor(at.getTime() / 1000);
const dateOf = (time: number) => new Date(time * 1000);
const idOf = (value: string | { id: string } | null | undefined) =>
  typeof value === 'string' ? value : (value?.id ?? null);
const codeOf = (error: unknown) => (error as { code?: unknown }).code;
/** 冪等キーに付ける日付。Stripe は断った答えも覚えているので、次の日には別の依頼として頼む。 */
const today = () => new Date().toISOString().slice(0, 10);

/** 頼み方か相手の側に原因があり、頼み直しても変わらない答え。通信の失敗は入れない。 */
const REFUSED = [Stripe.errors.StripeInvalidRequestError, Stripe.errors.StripePermissionError];
const isRefused = (error: unknown) => REFUSED.some((type) => error instanceof type);
/** 会社の口座の残高が足りない、という答え。 */
const isShort = (error: unknown) => codeOf(error) === 'balance_insufficient';

type Moved = Stripe.BalanceTransaction;
interface Sale {
  move: Moved;
  charge: Stripe.Charge;
}

/**
 * Stripe Connect での送金。開発者の Stripe の残高へ移し、そこから銀行口座へ送る。
 * 鍵は、送金に使うものだけを渡す。支払いの受け取りや返金に使う鍵とは分ける。
 */
export class StripePayoutSender implements PayoutSender {
  readonly name = 'stripe';
  readonly #stripe: Stripe;
  readonly #isLive: boolean;

  constructor(keys: StripeKeys) {
    this.#stripe = createClient(keys);
    this.#isLive = modeOf(keys.secretKey) === 'live';
  }

  async listMoney(
    since: Date,
    isKnown: (paymentId: string) => Promise<boolean>,
  ): Promise<MoneyMove[]> {
    const list = this.#stripe.balanceTransactions.list({
      ...{ created: { gte: seconds(since) }, limit: 100, expand: ['data.source'] },
    });
    const found: MoneyMove[] = [];
    const sales: Sale[] = [];
    for await (const move of list) {
      const { source, type } = move;
      const isSale = type === 'charge' || type === 'payment';
      if (isSale && source && typeof source !== 'string' && source.object === 'charge') {
        const paymentId = idOf(source.payment_intent);
        if (!paymentId || !(await isKnown(paymentId))) sales.push({ move, charge: source });
      } else found.push({ ...lineOf(move), ...readMove(move) });
    }
    for (let i = 0; i < sales.length; i += AT_ONCE)
      found.push(...(await Promise.all(sales.slice(i, i + AT_ONCE).map((one) => this.#sale(one)))));
    // 新しい順に届く。同じ時刻なら、支払いを先に、送金が戻った動きをあとにする。
    const rank = ({ type }: MoneyMove) => (type === 'sale' ? 0 : type === 'back' ? 2 : 1);
    return found.sort((a, b) => a.at.getTime() - b.at.getTime() || rank(a) - rank(b));
  }

  /** 売上として数えてよい支払いか。注文と開発者の番号は、作るときにしか書けない欄から読む。 */
  async #sale({ move, charge }: Sale): Promise<MoneyMove> {
    const paymentId = idOf(charge.payment_intent);
    const { data } = paymentId
      ? await this.#stripe.checkout.sessions.list({ payment_intent: paymentId, limit: 1 })
      : { data: [] };
    const [session] = data;
    // 番号がなければ、この仕組みの外の支払い。台帳がこれを売上だと言えば、会社にない売上として止まる。
    if (!paymentId || !session?.client_reference_id)
      return { ...lineOf(move), type: 'other', name: 'この仕組みの外の支払い' };
    const owner = readTag(session.client_reference_id);
    const wrong = owner ? wrongShape(move, charge, session, this.#isLive) : '番号';
    if (!owner || wrong)
      return {
        ...{ ...lineOf(move), type: 'odd', paymentId },
        why: `形の違う支払い: ${paymentId}（${wrong ?? ''}）`,
      };
    return { ...lineOf(move), type: 'sale', paymentId, ...owner, fee: move.fee };
  }

  async refund({ order, paymentId, sale, total, amount }: RefundInput): Promise<ReturnRecord[]> {
    // 冪等キーは、日がたつと忘れられる。もう返した分を先に調べ、残りだけを頼む。
    const { past, valid } = await this.#refundsOf(paymentId);
    const returned = valid.reduce((sum, refund) => sum + refund.amount, 0);
    const left = Math.min(Math.min(total, sale) - returned, amount);
    if (left <= 0) return valid.map(returnOf);
    try {
      // 失敗した返金のあとは、別の依頼として頼み直す。同じ日に額だけを変えて頼むと断られるが、二重に返すよりよい。
      const refund = await this.#stripe.refunds.create(
        { payment_intent: paymentId, amount: left, expand: ['balance_transaction'] },
        { idempotencyKey: `refund-${order}-${past.length}-${today()}` },
      );
      return [...valid, refund].map(returnOf);
    } catch (error) {
      // 残高が足りないだけなら、売上が入ったあとの回で返せる。
      if (isShort(error)) throw new BalanceShortError(error);
      if (isRefused(error) || error instanceof Stripe.errors.StripeCardError)
        throw new RefundRefusedError(error);
      throw error;
    }
  }

  async returnsOf({ paymentId }: Pick<RefundInput, 'paymentId'>): Promise<ReturnRecord[]> {
    return (await this.#refundsOf(paymentId)).valid.map(returnOf);
  }

  /** 前に頼んだ返金の全部と、そのうち、失敗も取り消しもされていないもの。 */
  async #refundsOf(paymentId: string) {
    const { data: past } = await this.#stripe.refunds.list({
      ...{ payment_intent: paymentId, limit: 100, expand: ['data.balance_transaction'] },
    });
    const isValid = ({ status }: Stripe.Refund) => status !== 'failed' && status !== 'canceled';
    return { past, valid: past.filter(isValid) };
  }

  async getPayee(account: string): Promise<Payee> {
    try {
      const [{ contact_email: email }, bank] = await Promise.all([
        this.#stripe.v2.core.accounts.retrieve(account),
        payoutBankOf(this.#stripe, account),
      ]);
      return { email: email ?? null, bank };
    } catch (error) {
      // 知らない番号が1つ入っていても、ほかの人への振込は止めない。
      if (isRefused(error)) return { email: null, bank: null };
      throw error;
    }
  }

  async send(input: SendInput): Promise<void> {
    const { key, payoutId, account, bankId, amount, currency, isMoved = false } = input;
    const money = { amount, currency: currency.toLowerCase() };
    const metadata = { payout_id: payoutId, payout_key: key };
    const theirs = { stripeAccount: account };
    try {
      await this.#stopAutomatic(theirs);
      // Stripe が冪等キーを覚えているのは24時間ほど。日をまたいだやり直しで二重に送らないように、もう送ってあるかを必ず見る。
      const moved = await this.#transferOf({ payoutId, account });
      const isSame = moved?.amount === amount && moved.metadata.payout_key === key;
      if (moved && !isSame) throw new TransferMismatchError();
      if (!moved && !isMoved)
        await this.#stripe.transfers.create(
          { ...money, destination: account, transfer_group: payoutId, metadata },
          { idempotencyKey: `transfer-${key}-${today()}` },
        );
    } catch (error) {
      if (isShort(error)) throw new BalanceShortError(error);
      // 1人のアカウントの都合で、ほかの人への振込まで止めない。
      if (isRefused(error)) throw new BankGoneError(error);
      throw error;
    }
    if (await this.#bankPayout(key, theirs)) return;
    try {
      await this.#stripe.payouts.create(
        { ...money, metadata, destination: bankId },
        { ...theirs, idempotencyKey: `${key}-${today()}` },
      );
    } catch (error) {
      if (isRefused(error)) throw new BankGoneError(error);
      throw error;
    }
  }

  async resultOf({ key, account }: Pick<SendInput, 'key' | 'account'>) {
    let status: string | undefined;
    try {
      status = (await this.#bankPayout(key, { stripeAccount: account }))?.status;
    } catch (error) {
      if (isRefused(error)) throw new BankGoneError(error);
      throw error;
    }
    if (status === undefined) return null;
    if (status === 'paid') return 'paid';
    return status === 'failed' || status === 'canceled' ? 'failed' : 'pending';
  }

  async takeBack({
    key,
    payoutId,
    account,
  }: Pick<SendInput, 'key' | 'payoutId' | 'account'>): Promise<boolean> {
    const moved = await this.#transferOf({ payoutId, account });
    if (!moved)
      return (await this.#transfersOf(payoutId)).some((t) => t.metadata.payout_key === key);
    await this.#stripe.transfers.createReversal(
      moved.id,
      {},
      { idempotencyKey: `take-back-${moved.id}-${today()}` },
    );
    return true;
  }

  /** 残高へ移したお金が、確かめた口座とは別の口座へ、自動で送られないようにする。 */
  async #stopAutomatic(theirs: { stripeAccount: string }): Promise<void> {
    await this.#stripe.balanceSettings.update(
      { payments: { payouts: { schedule: { interval: 'manual' } } } },
      theirs,
    );
    const { payments } = await this.#stripe.balanceSettings.retrieve({}, theirs);
    if (payments.payouts?.schedule?.interval !== 'manual')
      throw new BankGoneError('Stripe の自動の振込を切れませんでした');
  }

  /** その振込として移して、まだ戻していない送金。2つあるか、このプログラムが送ったものでなければ、止める。 */
  async #transferOf({
    payoutId,
    account,
  }: Pick<SendInput, 'payoutId' | 'account'>): Promise<Stripe.Transfer | null> {
    const found = await this.#transfersOf(payoutId);
    const [moved = null, ...others] = found.filter(({ reversed }) => !reversed);
    if (!moved) return null;
    const isOwn =
      others.length === 0 &&
      moved.source_transaction === null &&
      moved.currency === 'jpy' &&
      idOf(moved.destination) === account;
    if (!isOwn) throw new TransferMismatchError();
    return moved;
  }

  /** その振込の番号が付いた送金の全部。戻したものも入る。 */
  async #transfersOf(payoutId: string): Promise<Stripe.Transfer[]> {
    const found: Stripe.Transfer[] = [];
    for await (const transfer of this.#stripe.transfers.list({
      ...{ transfer_group: payoutId, limit: 100 },
    }))
      found.push(transfer);
    return found;
  }

  async #bankPayout(key: string, theirs: { stripeAccount: string }): Promise<Stripe.Payout | null> {
    for await (const sent of this.#stripe.payouts.list({ limit: 100 }, theirs))
      if (sent.metadata?.payout_key === key) return sent;
    return null;
  }
}

/**
 * この鍵で、お金を出せるか。サーバーの鍵に、送金と返金の権限がないことを確かめるのに使う。
 * 返金は、存在しない支払いに頼む。権限があれば、支払いが見つからないと返ってくる。
 */
export async function canMoveMoney(keys: StripeKeys): Promise<boolean> {
  const stripe = createClient(keys);
  const isDenied = async (work: () => Promise<unknown>) => {
    try {
      await work();
      return false;
    } catch (error) {
      if (error instanceof Stripe.errors.StripePermissionError) return true;
      // ほかの断り方なら、権限は通っている。
      if (error instanceof Stripe.errors.StripeInvalidRequestError) return false;
      throw error;
    }
  };
  const isSafe =
    (await isDenied(() => stripe.transfers.list({ limit: 1 }))) &&
    (await isDenied(() => stripe.refunds.create({ payment_intent: 'pi_not_a_payment' })));
  return !isSafe;
}

const lineOf = ({ id, created, amount }: Moved) => ({ id, at: dateOf(created), amount });

/** 売上のほかの動き。 */
function readMove({ id, type, amount, currency, source }: Moved): Kind {
  const from = source && typeof source !== 'string' ? source : null;
  if (from && RETURNS.includes(type) && (from.object === 'refund' || from.object === 'dispute')) {
    const paymentId = idOf(from.payment_intent);
    if (!paymentId) return { type: 'other', name: 'この仕組みの外の返金' };
    if (currency !== 'jpy') return { type: 'odd', why: `円でない動き: ${id}`, paymentId: null };
    return { type: 'return', paymentId, returnId: from.id, kind: from.object };
  }
  if (BACKS.includes(type)) {
    const transferId =
      from?.object === 'transfer_reversal'
        ? idOf(from.transfer)
        : from?.object === 'transfer'
          ? from.id
          : null;
    if (transferId === null || currency !== 'jpy' || amount <= 0)
      return { type: 'odd', why: `読めない送金の戻り: ${id}`, paymentId: null };
    return { type: 'back', transferId };
  }
  if (type === 'transfer') {
    if (from?.object !== 'transfer' || currency !== 'jpy')
      return { type: 'odd', why: `読めない送金: ${id}`, paymentId: null };
    // 支払いと同時に分けられた送金は、このプログラムが送ったものではない。
    const isOwn = from.source_transaction === null;
    return {
      ...{ type: 'transfer', transferId: from.id, payoutId: from.transfer_group },
      ...{ key: isOwn ? (from.metadata.payout_key ?? null) : null },
      account: idOf(from.destination) ?? '',
    };
  }
  if (amount < 0 && !PLAIN_OUT.includes(type))
    return { type: 'odd', why: `知らない出金: ${type} ${id}`, paymentId: null };
  return { type: 'other', name: type };
}
type Kind =
  Exclude<MoneyMove, { type: 'sale' }> extends infer One
    ? One extends unknown
      ? Omit<One, 'id' | 'at' | 'amount'>
      : never
    : never;

/** この仕組みが作る支払いの形はこれだけなので、1つでも違えば売上にしない。違う所を答える。 */
function wrongShape(
  { type, amount, currency, exchange_rate: rate }: Moved,
  charge: Stripe.Charge,
  { mode, currency: asked, amount_total: total }: Stripe.Checkout.Session,
  isLive: boolean,
): string | undefined {
  const is = {
    通貨: rate === null && [currency, charge.currency, asked].every((one) => one === 'jpy'),
    // 押さえた額より少なく引き落とすことはある。残りはカードの枠に戻り、返金にはならない。
    // 2025-03-31 より前の版の API では、残りが返金として出る。版を下げないこと。
    額:
      amount > 0 &&
      amount === charge.amount_captured &&
      amount <= charge.amount &&
      charge.amount === total,
    状態: charge.status === 'succeeded' && charge.captured && charge.livemode === isLive,
    払い方:
      type === 'charge' && charge.payment_method_details?.type === 'card' && mode === 'payment',
    別の口座: [
      ...[charge.transfer_data, charge.on_behalf_of],
      ...[charge.application_fee_amount, charge.source_transfer],
    ].every((one) => one === null),
  };
  return Object.entries(is).find(([, isRight]) => !isRight)?.[0];
}

function returnOf({
  id,
  amount,
  created,
  balance_transaction: moved,
}: Stripe.Refund): ReturnRecord {
  const line = moved && typeof moved !== 'string' ? moved : null;
  return {
    ...{ id: line?.id ?? idOf(moved), returnId: id, kind: 'refund', at: dateOf(created) },
    amount: line?.amount ?? 0 - amount,
  };
}

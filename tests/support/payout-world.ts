import { randomUUID } from 'node:crypto';
import { writeStatement, type RefundList } from '@game-api/contracts';
import {
  refundStatementOf,
  type ApprovedPayout,
  type LedgerRow,
  type PayoutNews,
  type PayoutWork,
  type RefundNews,
  type RefundRequest,
} from '@game-api/core';
import { BalanceShortError, RefundRefusedError, type PayoutSender } from '@game-api/payments';
import type { MoneyMove, RefundInput, ReturnRecord, SendInput } from '@game-api/payments';
import { memoryStore, openBook, runPayouts, type RunOptions } from '@game-api/payouts';
import { practiceRules } from '../../apps/server/src/rules.ts';
import { APPROVE_ORIGIN, approversOf, signStatement } from './approvals.ts';
import { payoutRules } from './harness.ts';
import { Passkey } from './passkey.ts';

/** 上限。本番の値は、公開しない設定に置く。 */
export const LIMITS = { refundsPerDay: 12_000, unsignedLoss: 20_000, loss: 80_000 };
export const DAY = 24 * 60 * 60 * 1000;
export const bankOf = (account: string) => ({ id: 'ba_1', holder: account, last4: '1234' });

/** 決済会社に残っている支払い。テストから見る、お金の本当の姿。 */
interface Payment {
  paymentId: string;
  order: string;
  developer: string;
  captured: number;
  refunded: number;
  /** 申し立ての途中か、負けたか。 */
  dispute: 'open' | 'lost' | null;
  paidAt: Date;
}
type Transfer = SendInput & { id: string; isTakenBack: boolean };
type Kind = MoneyMove extends infer One
  ? One extends unknown
    ? Omit<One, 'id' | 'at' | 'amount'>
    : never
  : never;

/** 返金しても戻らない、決済の手数料(3.6%)。 */
export const feeOf = (sale: number) => Math.ceil((sale * 36) / 1_000);

/** 決済会社の代わり。お金の動きは、振込のプログラムの控えとは別に、ここに残る。 */
export class Company implements PayoutSender {
  readonly name = 'fake';
  now = 0;
  /** お金の動きが、一覧に出るまでの遅れ。 */
  lag = 0;
  readonly payments = new Map<string, Payment>();
  readonly moves: MoneyMove[] = [];
  readonly transfers: Transfer[] = [];
  readonly results = new Map<string, 'paid' | 'failed'>();
  readonly refunds: { order: string; amount: number }[] = [];
  /** 受け付けたが、まだお金を動かしていない返金。 */
  readonly pending = new Map<string, ReturnRecord>();
  readonly refusing = new Set<string>();
  /** 残高が足りない。refused は断る。pending は受け付けるが、お金はまだ動かさない。 */
  short: 'refused' | 'pending' | null = null;

  move(amount: number, kind: Kind, at = this.now): MoneyMove {
    const move = { id: `txn_${this.moves.length}`, at: new Date(at), amount, ...kind };
    this.moves.push(move);
    return move;
  }
  pay(order: string, more: Partial<Payment> = {}): Payment {
    const payment: Payment = {
      ...{ paymentId: `pi_${order}`, order, developer: 'dev', paidAt: new Date(this.now) },
      ...{ captured: 5_000, refunded: 0, dispute: null, ...more },
    };
    this.payments.set(order, payment);
    const { paymentId, developer, captured, paidAt } = payment;
    const sale = { type: 'sale' as const, paymentId, order, developer, fee: feeOf(captured) };
    this.move(captured, sale, paidAt.getTime());
    return payment;
  }
  of(order: string): Payment {
    const payment = this.payments.get(order);
    if (!payment) throw new Error(`${order} の支払いがありません`);
    return payment;
  }
  /** 会社の側で、返金か申し立てが起きる。申し立ては、始まると引かれ、勝つと戻る。 */
  change(order: string, more: Partial<Pick<Payment, 'refunded' | 'dispute'>>, at = this.now) {
    const payment = this.of(order);
    const { paymentId, captured, refunded, dispute } = payment;
    if (more.refunded !== undefined) this.pending.delete(paymentId);
    const back = (kind: ReturnRecord['kind'], amount: number) =>
      amount === 0
        ? null
        : this.move(amount, { type: 'return', paymentId, returnId: `${kind}_${order}`, kind }, at);
    Object.assign(payment, more);
    const moved = back('refund', refunded - payment.refunded);
    const held = (state: Payment['dispute']) => (state === null ? 0 : captured - refunded);
    back('dispute', held(dispute) - held(payment.dispute));
    return moved;
  }

  listMoney = (since: Date) =>
    Promise.resolve(
      this.moves
        .filter(({ at }) => at >= since && at.getTime() <= this.now - this.lag)
        .map((move) => ({ ...move }))
        .toSorted((a, b) => a.at.getTime() - b.at.getTime()),
    );

  refund({ order, total, amount: most }: RefundInput): Promise<ReturnRecord[]> {
    if (this.refusing.has(order)) return Promise.reject(new RefundRefusedError('too old'));
    if (this.short === 'refused') return Promise.reject(new BalanceShortError());
    const { captured, refunded, paymentId } = this.of(order);
    const amount = Math.min(Math.min(total, captured) - refunded, most);
    if (amount > 0) this.refunds.push({ order, amount });
    const returnId = `refund_${order}`;
    const at = new Date(this.now);
    if (this.short === 'pending' && amount > 0)
      this.pending.set(paymentId, { id: null, returnId, kind: 'refund', amount: -amount, at });
    else if (amount > 0) this.change(order, { refunded: refunded + amount });
    return this.returnsOf({ paymentId });
  }
  returnsOf = ({ paymentId }: Pick<RefundInput, 'paymentId'>): Promise<ReturnRecord[]> =>
    Promise.resolve([
      ...this.moves.flatMap((one) =>
        one.type === 'return' && one.kind === 'refund' && one.paymentId === paymentId ? [one] : [],
      ),
      ...[...this.pending].flatMap(([id, one]) => (id === paymentId ? [one] : [])),
    ]);
  mail = (account: string) => `${account}@example.com`;
  getPayee = (account: string) =>
    Promise.resolve({ bank: bankOf(account), email: this.mail(account) });
  send(input: SendInput): Promise<void> {
    const { key, payoutId, account, amount } = input;
    if (this.short) return Promise.reject(new BalanceShortError());
    if (!this.transfers.some((one) => one.key === key)) {
      const transferId = `tr_${key}`;
      this.transfers.push({ ...input, id: transferId, isTakenBack: false });
      this.move(-amount, { type: 'transfer', transferId, payoutId, key, account });
    }
    return Promise.resolve();
  }
  resultOf({ key }: Pick<SendInput, 'key'>): Promise<'pending' | 'paid' | 'failed' | null> {
    const isSent = this.transfers.some((one) => one.key === key);
    return Promise.resolve(isSent ? (this.results.get(key) ?? 'pending') : null);
  }
  takeBack({ key }: Pick<SendInput, 'key'>): Promise<boolean> {
    const found = this.transfers.find((one) => one.key === key);
    if (found && !found.isTakenBack) {
      found.isTakenBack = true;
      this.move(found.amount, { type: 'back', transferId: found.id });
    }
    return Promise.resolve(found !== undefined);
  }
}

/** 振込のプログラムのまわり。work は、サーバーがデータベースに書いた中身で、テストから自由に変えられる。 */
export function payoutWorld(start: Date) {
  const company = new Company();
  company.now = start.getTime();
  const approver = new Passkey();
  const store = memoryStore();
  const book = openBook(store);
  const work: Pick<PayoutWork, 'payouts' | 'rows' | 'refunds' | 'refundApprovals'> = {
    ...{ payouts: [], rows: [], refunds: [], refundApprovals: [] },
  };
  const mails: { to: string; subject: string; text: string }[] = [];
  const news: { payouts: PayoutNews[]; refunds: RefundNews[] } = { payouts: [], refunds: [] };

  /** 振込を作った時刻。行を足した順に、1秒ずつ後にする。 */
  const made = new Map<string, Date>();
  const madeAt = (payoutId: string | null) => {
    if (payoutId === null) return null;
    const at = made.get(payoutId) ?? new Date(start.getTime() + made.size * 1_000);
    made.set(payoutId, at);
    return at;
  };
  const row = (
    order: string,
    kind: LedgerRow['kind'],
    amount: number,
    payoutId: string | null,
    fee = 0,
  ): LedgerRow => ({
    ...{ order, developer: company.payments.get(order)?.developer ?? 'dev' },
    ...{ kind, amount, fee, payoutId, payoutAt: madeAt(payoutId) },
  });
  let asked = 0;
  /** 頼んだ順に並ぶように、時刻を少しずつずらす。 */
  const ask = (order: string, isAutomatic = true, total: number | null = null): RefundRequest => {
    asked += 1;
    const requestedAt = new Date(company.now - DAY / 2 + asked);
    const items = [{ order, amount: total ?? 1_000_000 }];
    return { order, requestedAt, total, items, isAutomatic };
  };
  /** 承認の画面で、出された数のまま署名する。 */
  const sign = (
    payout: ApprovedPayout,
    more: Partial<Parameters<typeof writeStatement>[0]> = {},
  ) => {
    const account = `acct_${payout.developerId}`;
    const { id: bankId, holder, last4 } = bankOf(account);
    const { id: payoutId, attempt, developerId, amount } = payout;
    const statement = writeStatement({
      ...{ payoutId, attempt, developerId, amount, previous: 0, orders: 1 },
      ...{ restored: 0, restoredOrders: 0, shortage: 0, account, bankId, holder, last4, ...more },
    });
    payout.signed = signStatement(statement, approver);
  };
  const signRefunds = (list: RefundList) =>
    work.refundApprovals.unshift({ list, ...signStatement(refundStatementOf(list), approver) });

  /** 1回動かす。動かしたあと、時計は進めない。 */
  const run = (more: Partial<RunOptions> = {}) => {
    news.payouts = [];
    news.refunds = [];
    return runPayouts({
      readWork: () => Promise.resolve({ ...work, rows: [...work.rows] }),
      writeRun: (result) => Promise.resolve(void news.payouts.push(...result.news)),
      writeRefunds: (result) => Promise.resolve(void news.refunds.push(...result)),
      ...{ book, sender: company, serverCanSend: () => Promise.resolve(false) },
      mailer: { send: (mail) => Promise.resolve(void mails.push(mail)) },
      mail: { fromName: 'テスト', operator: 'ops@pay.test', contact: 'help@pay.test' },
      ...{ rules: payoutRules, limits: LIMITS, returnsPerDay: 1_000_000_000 },
      openLoss: { ...practiceRules.lossRule, limit: 1_000_000_000 },
      ...{ approveOrigin: APPROVE_ORIGIN, approvers: approversOf(approver) },
      ...{ now: () => new Date(company.now), ...more },
    });
  };
  const nextDay = () => (company.now += DAY);
  return {
    ...{ company, approver, store, book, work, mails, news },
    ...{ row, ask, sign, signRefunds, run, nextDay, newId: randomUUID },
  };
}

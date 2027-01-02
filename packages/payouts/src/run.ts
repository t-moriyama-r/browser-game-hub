import { randomUUID } from 'node:crypto';
import type { Approver } from '@game-api/auth/approvals';
import type { PayoutStatement } from '@game-api/contracts';
import {
  MailRejectedError,
  requestKey,
  type ApprovedPayout,
  type Mailer,
  type PayoutNews,
  type PayoutRules,
  type PayoutWork,
  type RefundNews,
} from '@game-api/core';
import {
  BalanceShortError,
  BankGoneError,
  RefundRefusedError,
  TransferMismatchError,
  type PayoutSender,
} from '@game-api/payments';
import {
  refundKey,
  type Book,
  type BookRecords,
  type RefundRecord,
  type SentRecord,
} from './book.ts';
import {
  auditSales,
  findTampering,
  findUnreadable,
  judge,
  type Evidence,
  type Verdict,
} from './judge.ts';
import { letters, type Letter } from './letters.ts';
import { LOSS_SPAN, netOf, openLossOf, returnedBy, type Limits, type OpenLoss } from './loss.ts';
import { addReturns, readBack, readMoney } from './money.ts';
import { inOrder, planRefunds } from './refunds.ts';
import { Shelf } from './shelf.ts';

const DAY = 24 * 60 * 60 * 1000;
/** 1回に見る返金の依頼の数。順番の早いものから見て、残りは次の日に見る。 */
const REFUND_LIMIT = 300;
/** 送った振込が銀行に断られていないかを、見に行く長さ。 */
const WATCH_SENT = 35 * DAY;
/** 止めたわけを、いくつまで残すか。控えの1件に書ける大きさには限りがある。 */
const WHY_LIMIT = 2_000;
/** 会社に見つからない売上を、いくつまで覚えておくか。残りは、次の日に初めて見たことになる。 */
const MISSING_LIMIT = 1_000;

export interface RunOptions {
  /** データベースから読む。会社に問い合わせる前に、1回だけ呼ぶ。 */
  readWork: () => Promise<PayoutWork>;
  /** 運営の画面に出す結果を書く。 */
  writeRun: (run: { checkedAt: Date; isStopped: boolean; news: PayoutNews[] }) => Promise<void>;
  /** 返金を頼んだ結果を書く。 */
  writeRefunds: (news: RefundNews[]) => Promise<void>;
  book: Book;
  sender: PayoutSender;
  /** サーバーの鍵で、送金か返金ができるか。できれば、鍵の権限が広すぎる。 */
  serverCanSend: () => Promise<boolean>;
  mailer: Mailer;
  mail: { fromName: string; operator: string; contact: string };
  rules: PayoutRules;
  limits: Limits;
  openLoss: OpenLoss;
  /** 1日に、振り込み済みの注文がこの額(円)より多く返金されたら、運営に知らせる。 */
  returnsPerDay: number;
  approveOrigin: string;
  approvers: Approver[];
  now?: () => Date;
  /** 止められる前に、新しい振込を始めるのをやめる。残りは次の日に送る。 */
  signal?: AbortSignal;
}

export interface RunResult {
  /** すべての振込を止めているわけ。空なら、止めていない。 */
  stopped: string[];
  sent: string[];
  refunded: string[];
  held: { payoutId: string; why: string }[];
}

interface Judged {
  payout: ApprovedPayout;
  verdict: Verdict;
}
type Ready = { payout: ApprovedPayout; verdict: Extract<Verdict, { type: 'send' }> };

/**
 * 振込のプログラムの1回分。会社の記録と台帳を照合し、運営の承認を確かめた振込だけを送る。
 * データベースは、サーバーが書き換えられるものとして扱う。途中で落ちても、次の回に続きから動く。
 */
export async function runPayouts(options: RunOptions): Promise<RunResult> {
  const { mailer, mail } = options;
  const tell = (to: string, { subject, text }: Letter) =>
    mailer.send({ id: randomUUID(), to, fromName: mail.fromName, subject, text });
  const work = await options.readWork();
  const run = new Run(options, work, tell);
  try {
    await run.all();
  } catch (error) {
    // 途中でつまずいても、そこまでの結果を画面に出す。
    await run.report().catch(() => undefined);
    // メールが送れなくて止まったときは、これも届かない。もとの誤りを、記録に残す。
    await tell(mail.operator, letters.failed()).catch(() => undefined);
    throw error;
  }
  await run.report();
  return run.result;
}

/**
 * 1回分の順番。入れ替えると、守る条件が破れる。
 * 台帳を読む、お金の動きを読む、返金を頼む、お金の動きを読み直す、振込を決めて1件ずつ送る。
 */
class Run {
  readonly result: RunResult = { stopped: [], sent: [], refunded: [], held: [] };
  readonly #options: RunOptions;
  readonly #work: PayoutWork;
  readonly #tell: (to: string, letter: Letter) => Promise<void>;
  readonly #now: Date;
  readonly #news: PayoutNews[] = [];
  #isChecked = false;
  #stop: BookRecords['stop'] | null = null;
  #sent = new Map<string, SentRecord>();
  /** 銀行での結果を聞けなかった振込。この回では、送りも戻しもしない。 */
  readonly #unknown = new Set<string>();
  /** 頼んだ返金のうち、お金が動いたと確かめていないもの。 */
  #asked: BookRecords['asked'] = {};
  #shelf: Shelf;

  constructor(
    options: RunOptions,
    work: PayoutWork,
    tell: (to: string, letter: Letter) => Promise<void>,
  ) {
    this.#options = options;
    this.#work = work;
    this.#tell = tell;
    this.#now = (options.now ?? (() => new Date()))();
    this.#shelf = new Shelf(options.book, this.#sent);
  }

  /** 運営の画面に出す結果を書く。照合を終える前につまずいたら、前の回の結果を残す。 */
  async report(): Promise<void> {
    if (!this.#isChecked && !this.#stop) return;
    await this.#options.writeRun({
      checkedAt: this.#now,
      isStopped: this.#stop !== null,
      news: this.#news,
    });
  }

  async all(): Promise<void> {
    const { book } = this.#options;
    this.#sent = await book.sent.list();
    this.#shelf = new Shelf(book, this.#sent);
    this.#stop = await book.stop.get();
    this.result.stopped = this.#stop?.why ?? [];
    this.#asked = (await book.asked.get()) ?? {};
    const skipped = await book.skip.list();
    this.#work.rows = this.#work.rows.filter(({ order }) => !skipped.has(order));

    await this.#follow();
    if (await this.#options.serverCanSend()) await this.#halt(['サーバーの鍵で、お金を出せます']);
    await this.#look();
    await this.#audit();
    await this.#weigh();
    await this.#tellStop();
    this.#isChecked = true;
    if (skipped.size > 0)
      await this.#tellOperator(
        letters.notice([...skipped.keys()].map((order) => `照合から外してある注文: 注文 ${order}`)),
      );
    await this.#settle();
    // 返した分を振込から引けるように、振込より先に返す。止めている間は、運営が承認したものだけを返す。
    const canSend = await this.#refund();
    if (!canSend)
      for (const { id } of this.#work.payouts)
        this.result.held.push({ payoutId: id, why: 'まだ済んでいない返金がある' });
    // 返金を待つだけなら、送りかけの続きは、済んだあとで送る。止めたときは、開発者の残高に残さない。
    if (this.#stop || !canSend)
      return this.#takeBackHalfway(this.#stop || canSend ? [] : this.#halfway());

    // 返金を頼み終えたあとの動きを読み直し、その中身で振込を決める。
    await this.#look();
    const evidence = await this.#gather();
    await this.#halt(findTampering(evidence, this.#work.payouts));
    await this.#tellStop();
    if (this.#stop) return this.#takeBackHalfway([]);
    const ready = await this.#announce(await this.#judgeAll(evidence));
    // 送らないと決めた分のお金を、開発者の残高に残しておかない。
    await this.#takeBackHalfway(ready.map(({ payout }) => payout.id));
    for (const one of ready) {
      // 戻すときや送るときに食い違いが見つかれば、残りの人にも送らない。
      if (this.#stop || this.#options.signal?.aborted || !(await this.#send(one))) break;
    }
    await this.#tellStop();
  }

  #tellOperator(letter: Letter) {
    return this.#tell(this.#options.mail.operator, letter);
  }

  /** すべての振込を止める。メールを送れなくても、止めたことは先に残す。 */
  async #halt(why: string[]): Promise<void> {
    if (why.length === 0 || this.#stop) return;
    const all = [...new Set(why)];
    const rest = all.length - WHY_LIMIT;
    const kept = [...all.slice(0, WHY_LIMIT), ...(rest > 0 ? [`ほか${rest}件`] : [])];
    this.#stop = { at: this.#now.getTime(), why: kept, isTold: false };
    this.result.stopped = this.#stop.why;
    await this.#options.book.stop.put(this.#stop);
  }

  /** 止めたことを知らせる。送れるまで、毎回試す。 */
  async #tellStop(): Promise<void> {
    if (!this.#stop || this.#stop.isTold) return;
    await this.#tellOperator(letters.stopped(this.#stop.why));
    this.#stop = { ...this.#stop, isTold: true };
    await this.#options.book.stop.put(this.#stop);
  }

  /** 会社の口座のお金の動きを読み、控えに写す。写す前に落ちたら、次の回に同じ所から読み直す。 */
  async #look(): Promise<void> {
    const { book, sender, returnsPerDay } = this.#options;
    const [shelf, sent, now] = [this.#shelf, this.#sent, this.#now];
    const found = await readMoney({ book, sender, shelf, sent }, now);
    await this.#halt(found.why);
    // 止めたことを残してから書く。先に書いて落ちると、次の回に、知っている送金に見える。
    for (const { payoutId, key, transferId } of found.late) {
      const record = payoutId === null ? undefined : sent.get(payoutId);
      if (!record || payoutId === null || key === null) continue;
      const next: SentRecord = {
        ...{ ...record, state: 'returning', isLate: true },
        transfers: { ...record.transfers, [key]: transferId },
      };
      sent.set(payoutId, next);
      await book.reopen(payoutId, next, now.getTime());
    }
    // 同じ回に、もう戻った動きも読んでいることがある。次の回には、古くて読み直せない。
    // 1つの振込に送金が2つ見つかり、片方しか戻っていなければ見ない。もう片方を戻すように頼む。
    const backs = new Set(found.strayBacks.map(({ transferId }) => transferId));
    const open = new Set(
      found.late.flatMap(({ payoutId, transferId }) => (backs.has(transferId) ? [] : [payoutId])),
    );
    const isClosed = (id: string) =>
      found.late.some(({ payoutId, transferId }) => transferId === id && !open.has(payoutId));
    for (const move of found.strayBacks)
      if (isClosed(move.transferId)) await readBack(book, sent, move);
    await this.#tellStop();
    // 戻せなければ運営に知らせ、次の回にもう一度頼む。
    for (const payoutId of new Set(found.late.map((move) => move.payoutId)))
      if (payoutId !== null && sent.get(payoutId)?.state === 'returning')
        await this.#takeBack(payoutId);

    const paid = found.returns.filter(({ payment }) => Object.keys(payment.parts).length > 0);
    const total = paid.reduce((sum, { amount }) => sum + amount, 0);
    if (total > returnsPerDay)
      await this.#tellOperator(
        letters.returns(
          total,
          paid.map(({ payment }) => payment.order),
        ),
      );
    // 取り直しの処理が台帳に入れるので、止めずに知らせる。
    const rows = new Set(this.#work.rows.map(({ order }) => order));
    const notes = [
      ...found.returns.flatMap(({ kind, payment, amount }) =>
        kind === 'dispute' ? [`新しい申し立て: 注文 ${payment.order}、${amount}円`] : [],
      ),
      ...found.sales.flatMap(({ order }) =>
        rows.has(order) ? [] : [`会社にはあるのに、台帳にない支払い: 注文 ${order}`],
      ),
      ...found.notes,
    ];
    if (notes.length > 0) await this.#tellOperator(letters.notice(notes));

    for (const { paymentId, why } of found.bad) await book.bad.put(paymentId, { why });
    await shelf.flush();
    await book.read.put({ until: now.getTime() });
  }

  /** 台帳の売上が、全部、会社に本当にあるかを見る。 */
  async #audit(): Promise<void> {
    const { book } = this.#options;
    const { rows, payouts } = this.#work;
    const unreadable = findUnreadable(rows);
    if (unreadable.length > 0) return this.#halt(unreadable);
    const payments = await this.#shelf.list(rows.map(({ order }) => order));
    const before = (await book.missing.get()) ?? {};
    const { why, missing } = auditSales({ rows, payments, now: this.#now }, payouts, before);
    await this.#halt(why);
    await book.missing.put(Object.fromEntries(Object.entries(missing).slice(0, MISSING_LIMIT)));
  }

  /**
   * 失うおそれのある額の合計が、上限を超えていないかを、会社の記録だけから確かめる。
   * 超える購入はサーバーが断るので、超えていれば、サーバーの守りが外れている。
   */
  async #weigh(): Promise<void> {
    if (this.#stop) return;
    const { openLoss, rules } = this.#options;
    const since = new Date(this.#now.getTime() - openLoss.days * DAY);
    const total = (await this.#shelf.listPaid(since, this.#now)).reduce((sum, payment) => {
      const asked = this.#asked[payment.paymentId];
      return sum + openLossOf(payment, rules, openLoss, asked && asked.refunded + asked.amount);
    }, 0);
    if (total > openLoss.limit)
      await this.#halt([
        `申し立てで失うおそれのある額が、上限を超えている: ${total}円（上限 ${openLoss.limit}円）`,
      ]);
  }

  /** 送った振込の、銀行での結果を見る。断られた分は、お金を戻す。残しておくと、別の口座へ出されるおそれがある。 */
  async #follow(): Promise<void> {
    for (const [payoutId, record] of this.#sent) {
      const { state, account, attempt, at } = record;
      const isWatched = state !== 'sent' || this.#now.getTime() - at <= WATCH_SENT;
      if (state === 'returned' || !isWatched) continue;
      const key = requestKey({ id: payoutId, attempt });
      const result =
        state === 'returning' ? 'failed' : await this.#resultOf(payoutId, key, account);
      if (result === 'failed') {
        await this.#takeBack(payoutId);
      }
      // 頼んだ直後に落ちていた。
      else if (result !== null && state === 'sending') await this.#mark(payoutId, 'sent');
    }
    if (this.#unknown.size > 0)
      await this.#tellOperator(
        letters.notice([...this.#unknown].map((id) => `銀行での結果が分からない: 振込 ${id}`)),
      );
  }

  /** 1人のアカウントが使えなくなっていても、ほかの人への返金と振込は止めない。 */
  async #resultOf(payoutId: string, key: string, account: string) {
    try {
      return await this.#options.sender.resultOf({ key, account });
    } catch (error) {
      if (!(error instanceof BankGoneError)) throw error;
      this.#unknown.add(payoutId);
      return null;
    }
  }

  async #mark(payoutId: string, state: SentRecord['state']): Promise<void> {
    const record = this.#sent.get(payoutId);
    if (!record) return;
    this.#sent.set(payoutId, { ...record, state });
    await this.#options.book.sent.put(payoutId, { ...record, state });
  }

  /**
   * お金を会社の口座に戻すように頼む。戻ったとするのは、会社の口座の動きを読んでから。
   * 1件を戻せなくても、ほかの振込は続ける。戻せない日が続いても、戻るまで毎回頼み、それまでは送り直さない。
   */
  async #takeBack(payoutId: string): Promise<void> {
    const record = this.#sent.get(payoutId);
    if (!record) return;
    const { attempt, account } = record;
    await this.#mark(payoutId, 'returning');
    try {
      const key = requestKey({ id: payoutId, attempt });
      if (await this.#options.sender.takeBack({ key, payoutId, account })) return;
      if (record.transfers[key] !== undefined) throw new Error('the transfer is not listed');
      // 1度も送っていなかった。戻る動きは出ないので、ここで終える。
      await this.#options.book.loss.cancel(payoutId, record, key);
      await this.#mark(payoutId, 'returned');
    } catch (error) {
      if (error instanceof TransferMismatchError)
        await this.#halt([`前の送金と中身が違う: 振込 ${payoutId}`]);
      else {
        // あとで見つかった送金を戻せない間は、停止の記録を消されても、もう一度止める。返金は、止めていても続ける。
        if (record.isLate) await this.#halt([`見つかった送金を戻せていない: 振込 ${payoutId}`]);
        await this.#tellOperator(letters.notice([`お金を戻せていない: 振込 ${payoutId}`]));
      }
    }
  }

  /** 送っている途中で落ちて、まだ終わっていない振込。 */
  #halfway(): string[] {
    return [...this.#sent].flatMap(([id, { state }]) =>
      state === 'sending' && !this.#unknown.has(id) ? [id] : [],
    );
  }

  async #takeBackHalfway(except: string[]): Promise<void> {
    for (const id of this.#halfway()) if (!except.includes(id)) await this.#takeBack(id);
    await this.#tellStop();
  }

  async #losses() {
    const { book } = this.#options;
    const since = new Date(this.#now.getTime() - LOSS_SPAN);
    // まだ動いていない返金の損は、いつ頼んだものでも数える。
    const open = Object.values(this.#asked).map((one) => ({ ...one, at: this.#now.getTime() }));
    // 1つの支払いを何回かに分けて返すので、注文ではなく、1回の返金ごとに見分ける。
    const keys = new Set(open.map(refundKey));
    const past = await book.refund.since(since, this.#now);
    return {
      records: [...past.filter((one) => !keys.has(refundKey(one))), ...open],
      losses: await book.loss.since(since, this.#now),
    };
  }

  /**
   * 前の回までに頼んだ返金の結果を見る。決まっていれば、損をこの日から数え直し、印を消す。
   * 会社にないか、失敗していて、まだ返すなら、もう一度頼んでもらう。
   */
  async #settle(): Promise<void> {
    const { sender } = this.#options;
    const notes: string[] = [];
    for (const [paymentId, record] of Object.entries(this.#asked)) {
      const payment = await this.#shelf.find(paymentId);
      const returns = await sender.returnsOf({ paymentId });
      if (!payment || returns.some(({ id }) => id === null)) {
        notes.push(`残高が足りず、まだ済んでいない返金: 注文 ${record.order}`);
        continue;
      }
      addReturns(this.#shelf, payment, returns);
      await this.#shelf.flush();
      const isShort = 0 - returnedBy(payment, 'refund') < record.refunded + record.amount;
      if (isShort && netOf(payment) > 0)
        notes.push(`頼んだのに済まなかった返金: 注文 ${record.order}`);
      // 動いていなければ多めに数えることになるが、動いた分を古い日付で数えて漏らすよりよい。
      await this.#close(paymentId, { ...record, at: this.#now.getTime() });
    }
    if (notes.length > 0) await this.#tellOperator(letters.notice(notes));
  }

  /** 返金の結果が分かったので、「頼んだ」の印を消す。 */
  async #close(paymentId: string, record: RefundRecord): Promise<void> {
    this.#asked = Object.fromEntries(
      Object.entries(this.#asked).filter(([id]) => id !== paymentId),
    );
    await this.#options.book.refund.put(record, this.#asked);
  }

  /** 返金の依頼を読み、返してよいものを決済会社に頼む。結果の分からない返金が1つでも残れば false。 */
  async #refund(): Promise<boolean> {
    const { refundApprovals: approvals } = this.#work;
    const waiting = new Set(Object.values(this.#asked).map(({ order }) => order));
    const refunds = this.#work.refunds.filter(({ order }) => !waiting.has(order));
    if (refunds.length === 0) return waiting.size === 0;
    const { book, sender, approveOrigin, approvers, limits, rules } = this.#options;
    const requests = inOrder(refunds).slice(0, REFUND_LIMIT);
    const now = this.#now.getTime();
    const plan = planRefunds({
      ...{ requests, approvals, approveOrigin, approvers, rules, limits, now },
      payments: await this.#shelf.list(requests.map(({ order }) => order)),
      ...(await this.#losses()),
      isStopped: this.#stop !== null,
    });
    const news: RefundNews[] = [
      ...plan.wait.map(({ request, wait }) => ({ ...about(request), type: 'wait' as const, wait })),
      ...plan.done.map((request) => ({ ...about(request), type: 'sent' as const, at: new Date() })),
    ];
    const refused: string[] = [];
    let isShort = false;
    try {
      // メールを送れなければ、返金もしない。
      if (plan.send.length + plan.wait.length + plan.unknown.length > 0)
        await this.#tellOperator(letters.refunds(plan));
      for (const { request, payment, refunded, amount, loss, fee, isSigned } of plan.send) {
        if (this.#options.signal?.aborted) break;
        const { order, paymentId, sale } = payment;
        const record: RefundRecord = {
          ...{ order, amount, refunded, at: now, askedAt: now, isSigned },
          ...{ unsigned: isSigned ? 0 : loss, all: loss + fee },
        };
        this.#asked = { ...this.#asked, [paymentId]: record };
        await book.refund.put(record, this.#asked);
        const at = new Date();
        try {
          const returns = await sender.refund({
            ...{ order, paymentId, sale, amount },
            total: refunded + amount,
          });
          // 会社の一覧に載るのが遅れても、返した分を忘れない。
          addReturns(this.#shelf, payment, returns);
          await this.#shelf.flush();
          // 残高が足りないなどで、会社がまだお金を動かしていない。動くまで、残りを出さない。
          if (returns.some(({ id }) => id === null)) isShort = true;
          else await this.#close(paymentId, record);
        } catch (error) {
          const isRefusedForNow = error instanceof BalanceShortError;
          // 返事がなければ、返したかどうかが分からないので、この日の振込もしない。
          if (!isRefusedForNow && !(error instanceof RefundRefusedError)) throw error;
          // お金は動いていないので、上限に数えない。
          await this.#close(paymentId, { ...record, amount: 0, unsigned: 0, all: 0 });
          if (isRefusedForNow) {
            isShort = true;
            break;
          }
          news.push({ ...about(request), type: 'refused' });
          refused.push(order);
          continue;
        }
        news.push({ ...about(request), type: 'sent', at });
        this.result.refunded.push(order);
        if (isShort) break;
      }
    } finally {
      // 途中でつまずいても、頼み終えた分は画面に出す。
      await this.#options.writeRefunds(news);
    }
    if (refused.length > 0) await this.#tellOperator(letters.refused(refused));
    if (isShort) await this.#tellOperator(letters.short('返金'));
    return !isShort && Object.keys(this.#asked).length === 0;
  }

  /** 判定に使うものを、控えからそろえる。 */
  async #gather(): Promise<Evidence> {
    const { rules, approveOrigin, approvers, limits } = this.#options;
    const { rows, payouts } = this.#work;
    const payments = await this.#shelf.list(rows.map(({ order }) => order));
    for (const developer of new Set(payouts.map(({ developerId }) => developerId)))
      for (const payment of await this.#shelf.listReturned(developer))
        payments.set(payment.order, payment);
    const { records, losses } = await this.#losses();
    return {
      ...{ now: this.#now, rules, approveOrigin, approvers, limits, rows, payments },
      ...{ sent: this.#sent, losses: [...records, ...losses] },
    };
  }

  /** 1人の開発者には、1回に1つだけ送る。2つ目は、1つ目を控えに書いてから、次の日に確かめる。 */
  async #judgeAll(evidence: Evidence): Promise<Judged[]> {
    const { book, sender } = this.#options;
    const chosen = new Set<string>();
    const judged: Judged[] = [];
    // 送りかけのものを先に見る。あとに回すと、移したお金を戻して、承認からやり直すことになる。
    const isHalfway = ({ id }: ApprovedPayout) =>
      Number(evidence.sent.get(id)?.state === 'sending');
    for (const payout of this.#work.payouts.toSorted((a, b) => isHalfway(b) - isHalfway(a))) {
      const { developerId, id, signed } = payout;
      if (this.#unknown.has(id)) {
        const why = '銀行での結果が分からない';
        judged.push({ payout, verdict: { type: 'hold', note: null, why } });
        continue;
      }
      const account = signed ? accountIn(signed.statement) : null;
      const found = account ? await sender.getPayee(account) : null;
      const payee =
        account && found?.bank
          ? {
              ...{ account, bankId: found.bank.id, mail: found.email },
              ...{ holder: found.bank.holder ?? '', last4: found.bank.last4 },
            }
          : null;
      const [known, wait] = [await book.payee.get(developerId), await book.wait.get(id)];
      const verdict = judge(evidence, { payout, payee, known, wait });
      const isSecond = verdict.type === 'send' && chosen.has(developerId);
      if (verdict.type === 'send' && !isSecond) {
        chosen.add(developerId);
        // ほかの開発者の振込と合わせて、上限に収める。
        evidence.losses.push(verdict.loss);
      }
      judged.push({
        payout,
        verdict: isSecond
          ? { type: 'hold', note: null, why: '同じ開発者の別の振込を先に送る' }
          : verdict,
      });
    }
    return judged;
  }

  /** 決めたことを知らせる。これから送る分を答える。 */
  async #announce(judged: Judged[]): Promise<Ready[]> {
    const { book } = this.#options;
    const ready: Ready[] = [];
    const notes: string[] = [];
    const approved = new Set(this.#work.payouts.map(({ id }) => id));
    for (const { payout, verdict } of judged) {
      const about = { payoutId: payout.id, attempt: payout.attempt };
      if (verdict.type === 'send') {
        ready.push({ payout, verdict });
        continue;
      }
      if (verdict.type === 'announce') {
        const { statement, digest, tell } = verdict;
        // いまの知らせ先に届かなければ待ち始めず、次の回に、もう一度知らせる。
        await this.#tellOperator(letters.waiting(statement, tell.before !== null));
        // 前の知らせ先は、もう使われていないこともある。
        if (tell.before !== null) await this.#tellDeveloper(tell.before, statement);
        if (await this.#tellDeveloper(tell.now, statement))
          await book.wait.put(payout.id, { digest, at: this.#now.getTime() });
        else notes.push(`開発者に知らせのメールが届かない: 振込 ${payout.id}`);
        this.#news.push({ ...about, note: 'wait' });
        this.result.held.push({ payoutId: payout.id, why: '知らせて1日待つ' });
        continue;
      }
      const { note, why, fails = false, isStuck, after, expected } = verdict;
      this.#news.push({ ...about, note, fails, after, ...(expected ? { expected } : {}) });
      this.result.held.push({ payoutId: payout.id, why });
      if (after)
        notes.push(
          `先に送る振込を待っている振込: 振込 ${payout.id}。先に送るのは、${after.map((id) => `振込 ${id}${approved.has(id) ? '' : '（まだ承認されていません。先に承認してください）'}`).join('、')}`,
        );
      if (isStuck) notes.push(`待っても進まない振込: 振込 ${payout.id}、${why}`);
    }
    if (notes.length > 0) await this.#tellOperator(letters.notice(notes));
    if (ready.length > 0)
      await this.#tellOperator(letters.sending(ready.map((r) => r.verdict.statement)));
    return ready;
  }

  /** 宛先がもうない人の分だけを待たせ、ほかの人への振込は止めない。 */
  async #tellDeveloper(to: string | null, statement: PayoutStatement): Promise<boolean> {
    if (to === null) return false;
    try {
      await this.#tell(to, letters.toDeveloper(statement, this.#options.mail.contact));
      return true;
    } catch (error) {
      if (error instanceof MailRejectedError) return false;
      throw error;
    }
  }

  /** 1つの振込を送る。残りの振込を続けてよければ true。 */
  async #send({ payout, verdict }: Ready): Promise<boolean> {
    const { id: payoutId, attempt } = payout;
    const fail = (why: string) => this.result.held.push({ payoutId, why });
    try {
      await this.#begin(verdict);
      const { account, bankId, amount } = verdict.statement;
      const key = requestKey(payout);
      const isMoved = this.#sent.get(payoutId)?.transfers[key] !== undefined;
      await this.#options.sender.send({
        ...{ key, payoutId, account, bankId, amount, currency: 'JPY', isMoved },
      });
    } catch (error) {
      if (error instanceof TransferMismatchError) {
        // 控えにない送金があったのと同じ。残りも送らない。
        await this.#halt([`前の送金と中身が違う: 振込 ${payoutId}`]);
        await this.#tellStop();
        return false;
      }
      if (error instanceof BalanceShortError) {
        // 次の日に、続きから送る。
        fail('会社の残高が足りない');
        await this.#tellOperator(letters.short('振込'));
        return false;
      }
      // ほかの誤りでは、送ったかどうかが分からない。次の日に、会社の記録を見て続ける。
      if (!(error instanceof BankGoneError)) throw error;
      // 残高へ移したお金を戻してから、口座を替えてもらう。
      await this.#takeBack(payoutId);
      this.#news.push({ payoutId, attempt, note: 'bank', fails: true });
      fail('振込先の口座が使えない');
      await this.#tellOperator(letters.notice([`振込先の口座に送れない: 振込 ${payoutId}`]));
      return this.#stop === null;
    }
    await this.#mark(payoutId, 'sent');
    this.#news.push({ payoutId, attempt, note: null });
    this.result.sent.push(payoutId);
    return true;
  }

  /**
   * 振り込む注文、「途中」の印の順に控えに書く。
   * 印を書く前に落ちた分は、送っていないので、次の回に書き直す。書いたあとに落ちた分は、同じ中身で続ける。
   */
  async #begin({ statement, mail, orders, loss }: Ready['verdict']): Promise<void> {
    const { payoutId, attempt, developerId, amount, previous, account, bankId } = statement;
    const last = this.#sent.get(payoutId);
    const token = last?.token ?? randomUUID();
    const isAgain = last?.attempt === attempt;
    for (const { payment, part } of orders.values()) {
      const parts = { ...payment.parts, [payoutId]: { ...part, token } };
      this.#shelf.change({ ...payment, parts });
    }
    await this.#shelf.flush();
    const sent: SentRecord = {
      ...{ state: 'sending', attempt, amount, previous, account, bankId, at: this.#now.getTime() },
      ...{ orders: orders.size, token, transfers: last?.transfers ?? {} },
      loss: { unsigned: loss.unsigned, all: loss.all },
      before: isAgain || !last ? (last?.before ?? []) : [...last.before, sendingOf(last)],
    };
    this.#sent.set(payoutId, sent);
    const payee = { account, bankId, mail, amount };
    await this.#options.book.begin({ payoutId, developerId }, { sent, payee, loss });
  }
}

const sendingOf = ({ attempt, account, amount }: SentRecord) => ({ attempt, account, amount });

const about = ({ order, requestedAt, items }: PayoutWork['refunds'][number]) => ({
  ...{ order, requestedAt, items },
});

/** 署名した文に書いてある送り先。まだ確かめていないので、会社に聞くときだけに使う。 */
function accountIn(statement: string): string | null {
  try {
    const { account } = JSON.parse(statement) as Partial<PayoutStatement>;
    return typeof account === 'string' && /^\w+[\w-]*$/.test(account) ? account : null;
  } catch {
    return null;
  }
}

import { requestKey } from '@game-api/core';
import type { BackMove, PayoutSender, ReturnRecord, TransferMove } from '@game-api/payments';
import type { Book, PaymentRecord, SentRecord } from './book.ts';
import type { Shelf } from './shelf.ts';

const DAY = 24 * 60 * 60 * 1000;

/** 読んで分かったこと。 */
export interface Reading {
  /** すべての振込を止めるわけ。 */
  why: string[];
  /** 止めずに、運営に知らせること。 */
  notes: string[];
  /** 新しい返金と申し立てで、出ていったお金。amount は正の円。 */
  returns: { payment: PaymentRecord; kind: ReturnRecord['kind']; amount: number }[];
  /** 初めて見た、1日より前の売上。台帳に入っているかを見る。 */
  sales: PaymentRecord[];
  /** 売上に入れなかった支払い。 */
  bad: { paymentId: string; why: string }[];
  /** 送っていないと確かめて終えたのに、あとから見つかった送金。止めたあとで、お金を戻す。 */
  late: TransferMove[];
  /** 止めるわけになった、送金の戻り。late の送金を控えに書いたあとで、もう一度見る。 */
  strayBacks: (BackMove & { amount: number })[];
}

/**
 * 会社の口座のお金の動きを、前に読み始めた時刻の1日前から読み、支払いごとの記録に写す。
 * 一覧に出るのが遅れる動きもあるので、重ねて読む。同じ動きは番号で見分けるので、二重には数えない。
 * 控えにはまだ書かない。止めたことを先に書いてから、shelf.flush で書く。
 */
export async function readMoney(
  { book, sender, shelf, sent }: Reader,
  now: Date,
): Promise<Reading> {
  const last = (await book.read.get())?.until ?? 0;
  const found: Reading = {
    why: [],
    notes: [],
    returns: [],
    sales: [],
    bad: [],
    late: [],
    strayBacks: [],
  };
  const badIds = new Set((await book.bad.list()).keys());
  const isKnown = async (id: string) => badIds.has(id) || (await shelf.find(id)) !== null;
  const reject = (paymentId: string, why: string) => {
    badIds.add(paymentId);
    found.bad.push({ paymentId, why });
    found.why.push(why);
  };
  const others = new Map<string, number>();
  for (const move of await sender.listMoney(new Date(Math.max(0, last - DAY)), isKnown)) {
    if (move.type === 'sale') {
      const { paymentId, order, developer, fee } = move;
      if (await isKnown(paymentId)) continue;
      // 同じ注文の番号で払わせて、小さい売上を大きく見せることはできない。
      if (await shelf.of(order)) {
        reject(paymentId, `同じ注文の支払いが2つある: ${paymentId}`);
        continue;
      }
      const payment: PaymentRecord = {
        ...{ paymentId, order, developer, sale: move.amount, fee, paidAt: move.at.getTime() },
        ...{ returns: {}, parts: {} },
      };
      shelf.change(payment);
      if (now.getTime() - payment.paidAt > DAY) found.sales.push(payment);
    } else if (move.type === 'odd') {
      if (move.paymentId === null) found.why.push(move.why);
      else if (!(await isKnown(move.paymentId))) reject(move.paymentId, move.why);
    } else if (move.type === 'return') {
      const payment = await shelf.find(move.paymentId);
      if (!payment || !addReturns(shelf, payment, [move]) || move.amount >= 0) continue;
      found.returns.push({ payment, kind: move.kind, amount: 0 - move.amount });
    } else if (move.type === 'transfer') {
      const isOwn = await isOwnTransfer(book, sent, move);
      if (isOwn !== true) found.why.push(`記録にない送金: ${move.transferId}`);
      if (isOwn === 'late') found.late.push(move);
    } else if (move.type === 'back') {
      const wrong = await readBack(book, sent, move);
      if (wrong) {
        found.why.push(wrong);
        found.strayBacks.push(move);
      }
    } else if (move.at.getTime() > last) others.set(move.name, (others.get(move.name) ?? 0) + 1);
  }
  for (const [name, count] of others) found.notes.push(`そのほかのお金の動き: ${name} ${count}件`);
  return found;
}
export interface Reader {
  book: Book;
  sender: PayoutSender;
  shelf: Shelf;
  sent: Map<string, SentRecord>;
}

/** 返金と申し立ての動きを、支払いの記録に足す。もう全部入っていれば false。まだお金の動いていない返金は足さない。 */
export function addReturns(
  shelf: Shelf,
  payment: PaymentRecord,
  moves: Pick<ReturnRecord, 'id' | 'returnId' | 'kind' | 'amount' | 'at'>[],
): boolean {
  let isNew = false;
  for (const { id, returnId, kind, amount, at } of moves) {
    if (id === null || payment.returns[id]) continue;
    payment.returns = { ...payment.returns, [id]: { kind, amount, returnId } };
    if (kind === 'refund') payment.changedAt = Math.max(payment.changedAt ?? 0, at.getTime());
    isNew = true;
  }
  if (isNew) shelf.change(payment);
  return isNew;
}

/** 控えにある、いちばん新しい依頼として、この相手に、この額を、1回だけ送ったものか。前の回の分は、もう見つけてあるはず。 */
async function isOwnTransfer(
  book: Book,
  sent: Map<string, SentRecord>,
  { payoutId, key, account, amount, transferId }: TransferMove & { amount: number },
): Promise<boolean | 'late'> {
  const record = payoutId === null ? undefined : sent.get(payoutId);
  if (!record || payoutId === null || key === null) return false;
  const known = record.transfers[key];
  if (known !== undefined) return known === transferId;
  const isAsked =
    key === requestKey({ id: payoutId, attempt: record.attempt }) &&
    record.account === account &&
    record.amount === 0 - amount;
  if (!isAsked) return false;
  // 送っていないと確かめて終えたものなら、すべての振込を止める。ここではまだ控えに書かない。
  if (record.state === 'returned') return 'late';
  record.transfers[key] = transferId;
  await book.sent.put(payoutId, record);
  return true;
}

/** 送金が会社の口座に戻った動き。いちばん新しい依頼の全額が戻ったときだけ、「戻った」とする。止めるわけがあれば答える。 */
export async function readBack(
  book: Book,
  sent: Map<string, SentRecord>,
  { transferId, amount }: BackMove & { amount: number },
): Promise<string | null> {
  for (const [payoutId, record] of sent) {
    if (!Object.values(record.transfers).includes(transferId)) continue;
    const key = requestKey({ id: payoutId, attempt: record.attempt });
    // 前の回の分は、もう済んでいる。
    if (record.transfers[key] !== transferId || record.state === 'returned') return null;
    if (amount !== record.amount) return `一部だけ戻った送金: ${transferId}`;
    record.state = 'returned';
    await book.sent.put(payoutId, record);
    return null;
  }
  return `記録にない送金が戻った: ${transferId}`;
}

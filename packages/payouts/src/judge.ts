import { isApproved, type Approver } from '@game-api/auth/approvals';
import { readStatement, type PayoutNote, type PayoutStatement } from '@game-api/contracts';
import {
  closingPayout,
  developerShare,
  paymentFee,
  payoutPeriod,
  requestKey,
  statementChallenge,
  termsFor,
  type ApprovedPayout,
  type LedgerRow,
  type PayoutRules,
} from '@game-api/core';
import type { BookRecords, Loss, Part, PaymentRecord, SentRecord } from './book.ts';
import {
  gapOf,
  lossOf,
  netOf,
  paidBeforeOffsets,
  paidFor,
  returnedBy,
  shareUp,
  totalOf,
  type Limits,
} from './loss.ts';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** 知らせを送ってから、次の日の回で送れる長さ。 */
const WAIT = 20 * HOUR;
/** いまは、国内の開発者にだけ振り込む。 */
const COUNTRY = 'JP';
const KINDS = ['sale', 'refund', 'restore', 'undo'];

/** 送る前にそろえたもの。rows はデータベース、payments は会社の口座の動きを写した控え。 */
export interface Evidence {
  now: Date;
  rules: PayoutRules;
  /** 承認の画面の住所と、承認してよい人。 */
  approveOrigin: string;
  approvers: Approver[];
  /** 台帳の行。信用せず、「今回どの注文をいくら数えるか」の申し出として読む。 */
  rows: LedgerRow[];
  /** 注文の番号ごとの記録。台帳にあるものと、振り込む開発者の、返金のあったものを全部入れる。 */
  payments: Map<string, PaymentRecord>;
  sent: Map<string, SentRecord>;
  /** この30日に、返金と振込で増えた損。 */
  losses: Loss[];
  limits: Limits;
}

/** 1つの振込について、そろえたもの。 */
export interface Request {
  payout: ApprovedPayout;
  /** 会社に聞いた、いまの送り先と、知らせ先。 */
  payee:
    | (Pick<PayoutStatement, 'account' | 'bankId' | 'holder' | 'last4'> & { mail: string | null })
    | null;
  known: BookRecords['payee'] | null;
  wait: BookRecords['wait'] | null;
}

/** 今回の振込に入る、1つの注文の分。 */
export interface CountedOrder {
  payment: PaymentRecord;
  part: Omit<Part, 'token'>;
}

export type Verdict =
  | {
      type: 'send';
      statement: PayoutStatement;
      /** 確かめた知らせ先。次の振込で、替わっていないかを見る。 */
      mail: string | null;
      orders: Map<string, CountedOrder>;
      /** 送ると増える損。 */
      loss: Loss;
    }
  /** 知らせてから、1日待つ。digest は、待っている承認。tell は、開発者の前の知らせ先と、いまの知らせ先。 */
  | {
      type: 'announce';
      statement: PayoutStatement;
      digest: string;
      tell: { before: string | null; now: string | null };
    }
  /** expected は、署名してもらう文に載るはずの数。運営が見直してから署名できるように、画面に渡す。 */
  | {
      type: 'hold';
      note: PayoutNote | null;
      why: string;
      fails?: boolean;
      /** 待っても進まず、運営の画面からも直せない。 */
      isStuck?: boolean;
      /** 先に送る振込の番号。 */
      after?: string[];
      expected?: ExpectedNumbers;
    };

/** 承認の文のうち、振込のプログラムが数え直す数。 */
export type ExpectedNumbers = Pick<
  PayoutStatement,
  'previous' | 'orders' | 'restored' | 'restoredOrders' | 'shortage'
>;

const sum = <T>(list: Iterable<T>, of: (item: T) => number) =>
  [...list].reduce((total, item) => total + of(item), 0);

const hold = (
  why: string,
  note: PayoutNote | null,
  more: { fails?: boolean; isStuck?: boolean; after?: string[]; expected?: ExpectedNumbers } = {},
): Verdict => ({ type: 'hold', why, note, ...more });
/** 額を確かめられない。 */
const miscounted = (why: string) => hold(why, 'amount', { isStuck: true });

/** 台帳の行が読めないわけ。種類や額が決めた形でなければ、足し算もしない。 */
export function findUnreadable(rows: LedgerRow[]): string[] {
  const broken = rows.find(
    ({ kind, amount, fee }) =>
      !KINDS.includes(kind) || !Number.isSafeInteger(amount) || !Number.isSafeInteger(fee),
  );
  return broken ? [`読めない台帳の行: 注文 ${broken.order}`] : [];
}

/**
 * 台帳の売上が、全部、会社に本当にあるか。合わなければ、サーバーに入られた疑いがある。
 * 会社の一覧に出るのが遅れることもあるので、見つからないものは、次の日になってもなければ止める。
 * これから振り込む注文は、1か月以上前に売れているので、待たない。
 */
export function auditSales(
  { rows, payments, now }: Pick<Evidence, 'rows' | 'payments' | 'now'>,
  payouts: ApprovedPayout[],
  missing: Record<string, number>,
): { why: string[]; missing: Record<string, number> } {
  const why: string[] = [];
  const sending = new Set(payouts.map(({ id }) => id));
  const still: Record<string, number> = {};
  for (const [order, lines] of Map.groupBy(rows, (row) => row.order)) {
    const payment = payments.get(order);
    if (!payment) {
      const since = missing[order] ?? now.getTime();
      still[order] = since;
      const isSending = lines.some(({ payoutId }) => payoutId !== null && sending.has(payoutId));
      if (isSending || now.getTime() - since >= WAIT)
        why.push(`会社の記録にない売上: 注文 ${order}`);
      continue;
    }
    // 1件の支払いで何品か買っていれば、売上の行は品ごとに分かれている。
    const sales = lines.filter(({ kind }) => kind === 'sale');
    if (
      sales.some(({ amount }) => amount <= 0) ||
      sum(sales, ({ amount }) => amount) !== payment.sale ||
      lines.some(({ developer }) => developer !== payment.developer)
    )
      why.push(`会社の記録と合わない売上: 注文 ${order}`);
  }
  return { why, missing: still };
}

/**
 * 会社の返金が、1日たっても台帳にない注文。行がまるごとなければ、控えに数えた額で見る。
 * 申し立ては、結果が出るまで台帳に書かないので、比べない。台帳のほうが少ない分は、開発者が損をする側なので止めない。
 */
function missingReturns(
  { now, rows, payments, sent }: Evidence,
  { developerId }: ApprovedPayout,
): string[] {
  const found = Map.groupBy(rows, ({ order }) => order);
  return [...payments.values()].flatMap((payment) => {
    const { order, developer, sale, changedAt } = payment;
    if (developer !== developerId || changedAt === undefined || now.getTime() - changedAt <= DAY)
      return [];
    const lines = found.get(order);
    const counted = lines
      ? sum(lines, (row) => (row.kind === 'restore' ? 0 : row.amount))
      : paidFor(payment, sent) - totalOf(payment, 'restored');
    return counted > sale + returnedBy(payment, 'refund') ? [`台帳にない返金: 注文 ${order}`] : [];
  });
}

/**
 * その振込に数える注文と、確かめて分かったこと。
 * all は全員分を止めるわけ、own はその開発者の分を止めるわけ、waits は前の振込が済むまで待つわけ。
 */
interface Examined {
  all: string[];
  own: string[];
  waits: string[];
  /** 先に送る振込の番号。運営に知らせる。 */
  after: Set<string>;
  orders: Map<string, CountedOrder>;
}

/** 注文ごとの条件。行の種類や数によらず、合計で見る。台帳に何を足されても、売上より多くは数えない。 */
function examine(evidence: Evidence, payout: ApprovedPayout): Examined {
  const { now, rules, rows, payments, sent } = evidence;
  const { id, developerId } = payout;
  const found: Examined = {
    ...{ all: [], own: [], waits: [], after: new Set(), orders: new Map() },
  };
  const { all, own, waits, after, orders } = found;
  const until = payoutPeriod(now).getTime();
  const items = rows.filter(({ payoutId }) => payoutId === id);
  const ofOrder = Map.groupBy(rows, (row) => row.order);
  for (const [order, lines] of Map.groupBy(items, (row) => row.order)) {
    const payment = payments.get(order);
    if (!payment) {
      all.push(`会社の記録にない売上: 注文 ${order}`);
      continue;
    }
    const counted = sum(lines, (row) => row.amount);
    const fee = sum(lines, (row) => row.fee);
    const total = totalOf(payment, 'counted', id) + counted;
    const fees = totalOf(payment, 'fee', id) + fee;
    const isRight = (amount: number, taken: number) =>
      amount >= 0 &&
      amount <= payment.sale &&
      taken >= 0 &&
      taken <= paymentFee(rules, payment.sale);
    if ([payment, ...lines].some(({ developer }) => developer !== developerId))
      all.push(`ほかの開発者の注文: 注文 ${order}`);
    if (payment.paidAt >= until) all.push(`まだ振り込めない注文: 注文 ${order}`);
    // 同じ注文の行が、まだ始まっていない別の振込にもある。その分を足せば合うなら、全員は止めず、この開発者だけを待たせる。
    // 足した合計は、止め方を決めるためだけに使う。送ってよいかは、控えにある分だけで決める。
    const same = ofOrder.get(order) ?? [];
    const next = same.filter(
      ({ payoutId, developer }) =>
        payoutId !== null &&
        payoutId !== id &&
        developer === payment.developer &&
        !payment.parts[payoutId],
    );
    // 先に作った振込から順に送る。順番が決まっていないと、残りの振込がお互いを待ち続けることがある。
    const mine = lines[0]?.payoutAt?.getTime() ?? 0;
    const isSale = ({ kind }: LedgerRow) => kind === 'sale';
    const older = next.filter(
      (row) =>
        (row.payoutAt?.getTime() ?? 0) < mine &&
        // 1件の支払いの品ごとの売上は、どれから送ってもよい。
        ![row, ...lines].every(isSale),
    );
    const wait = (why: string, first: (string | null)[]) => {
      waits.push(`${why}: 注文 ${order}`);
      for (const one of first) if (one !== null) after.add(one);
    };
    if (!isRight(total, fees)) {
      const sums = [sum(next, (row) => row.amount), sum(next, (row) => row.fee)] as const;
      if (isRight(total + sums[0], fees + sums[1]))
        wait(
          '先に送る振込が、まだ済んでいない',
          (older.length > 0 ? older : next).map((row) => row.payoutId),
        );
      else {
        if (total > payment.sale) all.push(`数えた合計が売上を超える: 注文 ${order}`);
        if (total < 0) own.push(`元の売上を、まだ振り込んでいない: 注文 ${order}`);
        if (fees < 0 || fees > paymentFee(rules, payment.sale))
          all.push(`返金の手数料が合わない: 注文 ${order}`);
      }
    } else if (older.length > 0)
      wait(
        '先に送る振込が、まだ済んでいない',
        older.map((row) => row.payoutId),
      );
    if (paidFor(payment, sent, id) + counted > payment.sale)
      wait(
        '差し引いた振込が、まだ済んでいない',
        Object.entries(payment.parts).flatMap(([one, part]) =>
          one !== id && part.counted < 0 && sent.get(one)?.state !== 'sent' ? [one] : [],
        ),
      );
    // 会社に残っている額を超える分のうち、台帳が「開発者に戻した」と言う分。署名した文に載せて、運営に見せる。
    const over = total - netOf(payment) - totalOf(payment, 'restored', id);
    const claimed = sum(lines, (row) => (row.kind === 'restore' ? row.amount : 0));
    const restored = Math.max(0, Math.min(over, claimed));
    orders.set(order, { payment, part: { counted, fee, restored } });
  }
  return found;
}

/**
 * 振込の中身から分かる、すべての振込を止めるわけ。1つでもあれば、サーバーに入られた疑いがあるので、だれにも送らない。
 * 番号だけを書き、名前や額は書かない。
 */
export const findTampering = (evidence: Evidence, payouts: ApprovedPayout[]): string[] => [
  ...new Set(payouts.flatMap((payout) => examine(evidence, payout).all)),
];

/** 1つの振込を、いま送ってよいか。すべてを止めるわけがないと分かってから呼ぶ。 */
export function judge(evidence: Evidence, request: Request): Verdict {
  const { payout, payee, known, wait } = request;
  const { id, developerId, attempt, amount } = payout;
  const done = evidence.sent.get(id);
  const isAgain = done?.attempt === attempt;
  if (isAgain && done.state === 'sent') return hold('もう送った', null);
  if (isAgain && done.state === 'returning')
    return hold('前の振込のお金が、まだ戻っていない', 'returning');
  const [late] = missingReturns(evidence, payout);
  if (late) return hold(late, 'refund');
  const { own, waits, after, orders } = examine(evidence, payout);
  if (own[0]) return miscounted(own[0]);
  if (waits[0]) return hold(waits[0], 'earlier', { after: [...after] });

  const parts = [...orders.values()].map(({ part }) => part);
  const counted = countUp(evidence, payout, orders);
  if (!counted) return miscounted('振込の額の計算が合わない');
  const { shortage, grown } = counted;

  const expected: ExpectedNumbers = {
    // 前回の額と件数は、いつもと違う振込に、運営が気付くために載せる。
    previous: done ? done.previous : (known?.amount ?? 0),
    orders: parts.filter((part) => part.counted > 0).length,
    restored: sum(parts, (part) => part.restored),
    restoredOrders: parts.filter((part) => part.restored > 0).length,
    shortage,
  };
  const again = { fails: true, expected };

  // 承認。署名した文が、いま確かめたものと1つ残らず同じか。
  const { signed } = payout;
  const challenge = signed ? statementChallenge(signed.statement) : '';
  if (!signed || !isApproved(evidence.approveOrigin, evidence.approvers, challenge, signed))
    return hold('承認の署名がない', 'approval', again);
  const statement = readStatement(signed.statement);
  if (!payee) return hold('振込先の口座がない', 'bank', again);
  if (!statement) return hold('署名した文の形が違う', 'differs', again);
  const { mail, ...account } = payee;
  const real = { payoutId: id, attempt, developerId, amount, ...expected, ...account };
  const wrong = (Object.keys(real) as (keyof PayoutStatement)[]).find(
    (key) => key !== 'shortage' && statement[key] !== real[key],
  );
  if (wrong) return hold(`署名した文と違う: ${wrong}`, noteFor(wrong), again);

  // 承認のあとで返金があると、不足額が増える。増えた分が、承認のない損の上限に収まれば送る。
  // 送りかけの続きなら、前に書いた損を置き換えるので、減らさずに、1回分だけを数える。
  const by = requestKey(payout);
  const was = isAgain ? evidence.losses.findLast((loss) => loss.by === by) : undefined;
  const unsigned = Math.max(0, shortage - statement.shortage, was?.unsigned ?? 0);
  const all = Math.max(unsigned, grown, was?.all ?? 0);
  const past = lossOf(evidence.losses, evidence.now.getTime(), by);
  if (past.unsigned + unsigned > evidence.limits.unsignedLoss)
    return hold('承認のあとで増えた不足額が、30日の上限を超える', 'shortage', again);
  if (past.all + all > evidence.limits.loss)
    return all > evidence.limits.loss
      ? hold('この振込だけで、30日の損の上限を超える', 'too_big', { isStuck: true })
      : hold('損が、30日の上限を超える', 'limit');
  const send: Verdict = {
    ...{ type: 'send', statement, mail, orders },
    loss: { at: evidence.now.getTime(), unsigned, all, by },
  };

  // 途中で落ちた分も、銀行に断られた分も、同じ中身のときだけ送る。
  if (done) {
    if (done.amount !== amount || !isSameContents(done, payout, orders))
      return miscounted('前に送ろうとした中身と違う');
    if (isAgain) {
      // お金を戻したあとで、結果を書く前に落ちた。もう一度承認してもらい、別の依頼として送る。
      if (done.state === 'returned') return hold('お金を戻してある', 'bank', again);
      if (done.account !== payee.account || done.bankId !== payee.bankId)
        return hold('送りかけの記録と違う', 'bank', again);
      // 知らせは、始めるときに済んでいる。
      return send;
    }
    // 送り直すのは、直前の依頼が銀行に断られ、お金を戻し終えたときだけ。もっと前の依頼の結果は見ない。
    if (done.state !== 'returned' || attempt < done.attempt)
      return hold('前の振込のお金が、まだ戻っていない', 'returning');
  }

  // 初めての送り先、前と違う送り先、戻した分は、知らせてから1日待つ。
  // 知らせ先はサーバーの鍵でも替えられるので、送り先と同じに扱い、前の知らせ先にも送る。
  const isNew =
    known?.account !== payee.account || known.bankId !== payee.bankId || known.mail !== mail;
  if (isNew || expected.restored !== 0) {
    const digest = statementChallenge(`${signed.statement}${mail ?? ''}`);
    if (wait?.digest !== digest) {
      const before = known && known.mail !== mail ? known.mail : null;
      return { type: 'announce', statement, digest, tell: { before, now: mail } };
    }
    if (evidence.now.getTime() - wait.at < WAIT) return hold('知らせて待っている', 'wait');
  }
  return send;
}

function noteFor(key: keyof PayoutStatement): PayoutNote {
  return ['account', 'bankId', 'holder', 'last4'].includes(key) ? 'bank' : 'differs';
}

/** 前に送ろうとしたときと、同じ注文を同じ額だけ数えているか。 */
const isSameContents = (
  done: SentRecord,
  { id }: ApprovedPayout,
  orders: Map<string, CountedOrder>,
): boolean =>
  done.orders === orders.size &&
  [...orders.values()].every(({ payment, part }) => {
    const was = payment.parts[id];
    return was?.counted === part.counted && was.fee === part.fee;
  });

/**
 * 振込の額を、注文ごとに確かめた数から出し直す。合わなければ null。
 * shortage は、この開発者の、まだ引いていない差の全部の取り分。
 * grown は、この振込で増える損。送り直しと続きでは、控えにもうこの振込の分があるので、それを除いた額と比べる。
 */
function countUp(
  { rules, payments, sent }: Evidence,
  { id, developerId, amount, fee }: ApprovedPayout,
  orders: Map<string, CountedOrder>,
): { shortage: number; grown: number } | null {
  const parts = [...orders.values()].map(({ part }) => part);
  const left =
    developerShare(
      rules,
      sum(parts, (part) => part.counted),
    ) - sum(parts, (part) => part.fee);
  // 実費は台帳から読まず、ここで計算する。
  const closing = closingPayout(termsFor(rules, COUNTRY), left);
  if (!(amount > 0) || closing.amount !== amount || closing.fee !== fee) return null;

  // この開発者の支払いの全部で見る。返金も申し立てもない支払いには、差が出ない。
  let [gap, grown] = [0, 0];
  for (const payment of payments.values()) {
    if (payment.developer !== developerId) continue;
    const now = orders.get(payment.order)?.part;
    const net = netOf(payment);
    const restored = now
      ? totalOf(payment, 'restored', id) + now.restored
      : totalOf(payment, 'restored');
    const counted = now?.counted ?? 0;
    gap += gapOf(paidFor(payment, sent, id) + counted, net, restored);
    // 損には、開発者に戻した分も入れる。ほかの注文で減った分とは、差し引きしない。
    const was = paidBeforeOffsets(payment, id);
    grown += Math.max(0, gapOf(was + counted, net) - gapOf(was, net));
  }
  return { shortage: shareUp(rules, gap), grown: shareUp(rules, grown) };
}

import { isApproved, type Approver } from '@game-api/auth/approvals';
import type { SignedRefunds } from '@game-api/contracts';
import {
  refundStatementOf,
  statementChallenge,
  type PayoutRules,
  type RefundRequest,
  type RefundWait,
} from '@game-api/core';
import { refundKey, type Loss, type PaymentRecord, type RefundRecord } from './book.ts';
import {
  gapOf,
  lossOf,
  netOf,
  paidBeforeOffsets,
  returnedBy,
  shareUp,
  type Limits,
} from './loss.ts';

const DAY = 24 * 60 * 60 * 1000;
const dayInTokyo = (time: number) => Math.floor((time + 9 * 60 * 60 * 1000) / DAY);

export interface Refund {
  request: RefundRequest;
  payment: PaymentRecord;
  /** もう返してある額と、これから返す額。会社の記録から決め、台帳の額は使わない。 */
  refunded: number;
  amount: number;
  /** 開発者にもう振り込んだ分のうち、サービスの損になる額。まだ振り込んでいなければ0。 */
  loss: number;
  /** 戻らない決済の手数料のうち、これから返す額の分。会社の口座の動きにある、実際の額から出す。 */
  fee: number;
}

export interface RefundPlan {
  send: (Refund & { isSigned: boolean })[];
  wait: { request: RefundRequest; wait: RefundWait }[];
  /** 頼まれた合計まで、もう返してある。 */
  done: RefundRequest[];
  /** 会社に支払いの記録がないか、依頼の額が読めない。 */
  unknown: RefundRequest[];
}

/** 自動の返金を先に、その中では古い順に。小さい依頼や、あとから来た依頼に追い越させない。 */
export const inOrder = (requests: RefundRequest[]): RefundRequest[] =>
  [...new Map(requests.map((request) => [request.order, request])).values()].sort(
    (a, b) =>
      Number(b.isAutomatic) - Number(a.isAutomatic) ||
      a.requestedAt.getTime() - b.requestedAt.getTime() ||
      (a.order < b.order ? -1 : 1),
  );

/**
 * サーバーが書いた返金の依頼から、いま返してよいものを選ぶ。依頼は信用せず、額は会社の記録から決める。
 * 返したお金は払ったカードにしか戻らない。上限は、開発者に振り込んだあとの損と、まとめて返される混乱を抑えるためにある。
 */
export function planRefunds({
  requests,
  payments,
  records,
  losses,
  rules,
  approvals,
  approveOrigin,
  approvers,
  limits,
  isStopped,
  now,
}: {
  requests: RefundRequest[];
  payments: Map<string, PaymentRecord>;
  /** この30日に返した分と、振込で増えた損の控え。 */
  records: RefundRecord[];
  losses: Loss[];
  rules: PayoutRules;
  approvals: SignedRefunds[];
  approveOrigin: string;
  approvers: Approver[];
  limits: Limits;
  /** 乗っ取りの疑いで止めている。承認のある返金だけを送る。 */
  isStopped: boolean;
  now: number;
}): RefundPlan {
  const plan: RefundPlan = { send: [], wait: [], done: [], unknown: [] };
  const ready: Refund[] = [];
  for (const request of inOrder(requests)) {
    const payment = payments.get(request.order);
    if (!payment) {
      plan.unknown.push(request);
      continue;
    }
    const { sale } = payment;
    const target = request.total ?? sale;
    const asked = request.items.reduce((total, item) => total + item.amount, 0);
    if (![target, asked].every((amount) => Number.isSafeInteger(amount) && amount >= 0)) {
      plan.unknown.push(request);
      continue;
    }
    const refunded = 0 - returnedBy(payment, 'refund');
    if (refunded >= Math.min(target, sale)) {
      plan.done.push(request);
      continue;
    }
    const net = netOf(payment);
    const amount = Math.min(target - refunded, asked, net);
    const counted = paidBeforeOffsets(payment);
    const refund = {
      ...{ request, payment, refunded, amount },
      fee: Math.ceil((payment.fee * amount) / sale),
      loss: shareUp(rules, gapOf(counted, net - amount) - gapOf(counted, net)),
    };
    // 申し立てで返るので、ここでも返すと二重になる。
    if (returnedBy(payment, 'dispute') < 0)
      plan.wait.push(waiting({ ...refund, loss: 0 }, 'dispute'));
    else if (amount <= 0) plan.done.push(request);
    else ready.push(refund);
  }

  // 控えを書いてから頼む前に落ちたものは、同じ記録に上書きする。前の分は数えない。
  const again = new Set(
    ready.map(({ payment: { order }, refunded }) => refundKey({ order, refunded })),
  );
  const past = records.filter((record) => !again.has(refundKey(record)));
  let today = past
    .filter(({ askedAt, isSigned }) => !isSigned && dayInTokyo(askedAt) === dayInTokyo(now))
    .reduce((total, { amount }) => total + amount, 0);
  let { unsigned, all } = lossOf([...past, ...losses], now);
  const signed = signedParts(approvals, approveOrigin, approvers);
  let isFull = false;
  for (const refund of ready) {
    const { refunded, amount, loss, fee, request } = refund;
    const isSigned = signed.has(partKey({ order: request.order, refunded, amount, loss }));
    // 承認があっても、ここからは返さない。
    if (all + loss + fee > limits.loss) {
      plan.wait.push(waiting(refund, 'by_hand'));
      continue;
    }
    if (!isSigned) {
      const isOver = amount > limits.refundsPerDay || unsigned + loss > limits.unsignedLoss;
      if (isStopped || isOver) {
        plan.wait.push(waiting(refund, 'signature'));
        continue;
      }
      if (isFull || today + amount > limits.refundsPerDay) {
        isFull = true;
        plan.wait.push(waiting(refund, 'next_day'));
        continue;
      }
      today += amount;
      unsigned += loss;
    }
    all += loss + fee;
    plan.send.push({ ...refund, isSigned });
  }
  return plan;
}

const waiting = ({ request, refunded, amount, loss }: Refund, why: RefundWait['why']) => ({
  request,
  wait: { why, refunded, amount, loss },
});

const partKey = ({ order, refunded, amount, loss }: SignedRefunds['list'][number]) =>
  `${order}:${refunded}:${amount}:${loss}`;

/** 決めた人が承認の画面で署名した一覧にある、注文と額と損。署名は、その一覧にある分だけに効く。 */
function signedParts(
  approvals: SignedRefunds[],
  approveOrigin: string,
  approvers: Approver[],
): Set<string> {
  const found = new Set<string>();
  for (const { list, statement, ...signed } of approvals) {
    if (!isSameList(list, statement)) continue;
    if (!isApproved(approveOrigin, approvers, statementChallenge(statement), signed)) continue;
    for (const one of list) found.add(partKey(one));
  }
  return found;
}

/** データベースの一覧は、形が崩れていることもある。 */
function isSameList(list: SignedRefunds['list'], statement: string): boolean {
  try {
    return refundStatementOf(list) === statement;
  } catch {
    return false;
  }
}

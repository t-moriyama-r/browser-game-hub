import { developerShare, type LossRule, type PayoutRules } from '@game-api/core';
import type { Loss, Part, PaymentRecord, SentRecord } from './book.ts';

const DAY = 24 * 60 * 60 * 1000;
/** 損を足して、上限と比べる長さ。送る時刻は回の始まりより少し後になるので、30日より1日長くとる。 */
export const LOSS_SPAN = 31 * DAY;

/**
 * 返金と損の上限(円)。振込のプログラムの設定から渡し、サーバーの設定からは読まない。
 * 「損」は、開発者に数えた売上が、あとから返金されて、サービスが払いすぎになった分。申し立ての分は入れない。
 * サーバーに入り込まれて、台帳と依頼に何を書かれても、振込と返金で増える損が、どの30日でも loss に収まるようにする。
 */
export interface Limits {
  /** 承認なしで、1日に返金する合計。 */
  refundsPerDay: number;
  /** 承認した額に入っていない損の、30日の合計。 */
  unsignedLoss: number;
  /** 全部の損の、30日の合計。承認があっても超えない。 */
  loss: number;
}

/**
 * 引き落としたあとの申し立てで、失うおそれのある額の合計の上限(円)と、その数え方。
 * 購入を断るのはサーバーで、ここでは、その守りが効いているかを、会社の記録だけから確かめる。
 */
export interface OpenLoss extends Pick<LossRule, 'days' | 'disputeFee' | 'feeAfterRefund'> {
  limit: number;
}

type Returns = Pick<PaymentRecord, 'returns'>;
/** 返金か申し立てで動いた円。出ていったほうが多ければ、負になる。 */
export const returnedBy = ({ returns }: Returns, kind?: 'refund' | 'dispute') =>
  Object.values(returns).reduce(
    (total, one) => (kind && one.kind !== kind ? total : total + one.amount),
    0,
  );

/** その支払いの、会社の口座にいま残っている円。 */
export const netOf = (payment: PaymentRecord) => Math.max(0, payment.sale + returnedBy(payment));

/**
 * 支払いごとの「差」。振込に数えた額から、会社に残っている額と、承認を受けて開発者に戻した額を引いた残り。
 * 次の売上で引けるとは考えない。その売上も返金されると、損が残るため。
 */
export const gapOf = (counted: number, net: number, restored = 0) =>
  Math.max(0, counted - net - restored);

/** 足りない分の取り分は、切り上げる。 */
export const shareUp = (rules: PayoutRules, gross: number) => 0 - developerShare(rules, 0 - gross);

/** その支払いについて、振込で済んだ分の合計。except の振込の分は除く。 */
export const totalOf = (
  { parts }: PaymentRecord,
  key: Exclude<keyof Part, 'token'>,
  except?: string,
) =>
  Object.entries(parts).reduce(
    (total, [id, part]) => (id === except ? total : total + part[key]),
    0,
  );

/**
 * その支払いについて、もう払った額。except の振込の分は除く。
 * 前の返金を差し引いた分は、その振込が届いているときだけ数える。途中のものと戻ったものは、まだ差し引けていない。
 */
export const paidFor = ({ parts }: PaymentRecord, sent: Map<string, SentRecord>, except?: string) =>
  Object.entries(parts).reduce(
    (total, [id, { counted }]) =>
      id === except || (counted < 0 && sent.get(id)?.state !== 'sent') ? total : total + counted,
    0,
  );

/**
 * 増える損を数えるときの、もう払った額。except の振込の分は除く。
 * 差し引いた分は、届いていても数えない。その振込に入れた売上も、あとから返金されることがあるため。
 */
export const paidBeforeOffsets = ({ parts }: PaymentRecord, except?: string) =>
  Object.entries(parts).reduce(
    (total, [id, { counted }]) => (id === except ? total : total + Math.max(0, counted)),
    0,
  );

/**
 * この30日に増えた損の合計。同じ依頼を続けた分は、いちばん新しい記録だけを数える。
 * 送り直した振込では、お金が戻った前の回の分も残して数える。多めに数えるほうが安全なため。
 */
export function lossOf(losses: Loss[], now: number, except?: string): Omit<Loss, 'at' | 'by'> {
  const recent = losses.filter(({ at, by }) => at > now - LOSS_SPAN && (!by || by !== except));
  const latest = new Map<string | Loss, Loss>();
  for (const loss of recent.toSorted((a, b) => a.at - b.at)) latest.set(loss.by ?? loss, loss);
  const sum = (key: 'unsigned' | 'all') =>
    [...latest.values()].reduce((total, one) => total + one[key], 0);
  return { unsigned: sum('unsigned'), all: sum('all') };
}

/**
 * この支払いに申し立てが来たときに、失うおそれのある額。サーバーの数え方より多くならないようにし、正しい売上では止めない。
 * 失敗して戻った返金も、返したものとして数える。会社の記録に出るのが遅れている返金は、asked に、
 * その分まで返し終えた合計を渡す。
 */
export function openLossOf(
  { sale, returns }: Pick<PaymentRecord, 'sale' | 'returns'>,
  rules: PayoutRules,
  { disputeFee, feeAfterRefund }: Pick<OpenLoss, 'disputeFee' | 'feeAfterRefund'>,
  asked = 0,
): number {
  const returned = Object.values(returns).reduce(
    (total, { kind, amount }) => (kind === 'refund' ? total + Math.max(0, 0 - amount) : total),
    0,
  );
  const rest = Math.max(0, sale - Math.max(returned, asked));
  const [share, fee] = [100 - rules.servicePercent, rules.paymentFeePercent].map((percent) =>
    Math.round(percent * 100),
  ) as [number, number];
  return (
    (rest > 0 || feeAfterRefund ? disputeFee : 0) + Math.ceil((rest * share + sale * fee) / 10_000)
  );
}

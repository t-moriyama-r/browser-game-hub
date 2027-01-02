/** 振込のプログラムが、送るか、待つか、止めるかを決めるところ。お金もデータベースも使わない。 */
import { describe, expect, test } from 'vitest';
import type { PayoutStatement } from '@game-api/contracts';
import { writeStatement } from '@game-api/contracts';
import type { LedgerRow, ApprovedPayout } from '@game-api/core';
import { statementChallenge } from '@game-api/core';
import type { Loss, PaymentRecord, SentRecord } from '../packages/payouts/src/book.ts';
import {
  auditSales,
  findTampering,
  findUnreadable,
  judge,
  type Evidence,
  type Request,
  type Verdict,
} from '../packages/payouts/src/judge.ts';
import { APPROVE_ORIGIN, approversOf, signStatement } from './support/approvals.ts';
import { payoutRules } from './support/harness.ts';
import { Passkey } from './support/passkey.ts';

/** 上限。本番の値は、公開しない設定に置く。 */
const LIMITS = { refundsPerDay: 12_000, unsignedLoss: 20_000, loss: 80_000 };
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = new Date('2027-02-28T03:12:00Z');
const OLD = new Date('2027-01-10T00:00:00Z');
const EARLIER = new Date('2026-12-10T00:00:00Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const uuid = (n: string) => `00000000-0000-4000-8000-${n.padStart(12, '0')}`;
const [DEV, OTHER, P, BEFORE] = [uuid('d'), uuid('e'), uuid('1'), uuid('2')] as const;

const [approver, stranger] = [new Passkey(), new Passkey()];
const ACCOUNT = { account: 'acct_d', bankId: 'ba_1', holder: 'ヤマダ', last4: '1234' };
const MAIL = 'd@example.com';
const PAYEE = { ...ACCOUNT, mail: MAIL };
const KNOWN = { account: 'acct_d', bankId: 'ba_1', mail: MAIL, amount: 0 };

interface Paid {
  developer?: string;
  sale?: number;
  refunded?: number;
  /** 申し立てで引かれたまま。 */
  isDisputed?: boolean;
  paidAt?: Date;
  changedAt?: Date;
  parts?: PaymentRecord['parts'];
}
const pay = (order: string, more: Paid = {}): PaymentRecord => {
  const { developer = DEV, sale = 5_000, refunded = 0, isDisputed = false, parts = {} } = more;
  const back = (kind: 'refund' | 'dispute', amount: number) =>
    amount > 0 ? { [`txn_${kind}`]: { kind, returnId: kind, amount: -amount } } : {};
  return {
    ...{ paymentId: `pi_${order}`, order, developer, sale, fee: 180, parts },
    paidAt: (more.paidAt ?? OLD).getTime(),
    returns: { ...back('refund', refunded), ...back('dispute', isDisputed ? sale - refunded : 0) },
    ...(refunded > 0 ? { changedAt: (more.changedAt ?? OLD).getTime() } : {}),
  };
};
const row = (
  order: string,
  kind: LedgerRow['kind'] = 'sale',
  amount = 5_000,
  more: Partial<LedgerRow> = {},
): LedgerRow => {
  const { payoutId = P } = more;
  // 番号を並べた順に作った振込。P は、いちばん後に作ったものにする。
  const made = payoutId === P ? Infinity : Number(payoutId?.slice(-1));
  return {
    ...{ order, developer: DEV, kind, amount, fee: 0, payoutId },
    payoutAt: payoutId === null ? null : new Date(Math.min(made, 9) * 1_000),
    ...more,
  };
};
const about = (more: Partial<PayoutStatement> = {}): PayoutStatement => ({
  ...{ payoutId: P, attempt: 1, developerId: DEV, amount: 8_000, previous: 0, orders: 2 },
  ...{ restored: 0, restoredOrders: 0, shortage: 0, ...ACCOUNT, ...more },
});
const sign = (more: Partial<PayoutStatement> = {}, passkey = approver, origin?: string) =>
  signStatement(writeStatement(about(more)), passkey, origin);

/** 1回分の判定に使うもの。ふつうに送れる振込から始めて、場合ごとに1か所ずつ変える。 */
interface Case {
  rows: LedgerRow[];
  list: PaymentRecord[];
  payout: ApprovedPayout;
  payee: Request['payee'];
  known: Request['known'];
  wait: Request['wait'];
  sent: Map<string, SentRecord>;
  losses: Loss[];
}
const start = (): Case => ({
  rows: [row('o1'), row('o2')],
  list: [pay('o1'), pay('o2')],
  payout: { id: P, developerId: DEV, attempt: 1, amount: 8_000, fee: 0, signed: sign() },
  payee: PAYEE,
  known: KNOWN,
  wait: null,
  sent: new Map(),
  losses: [],
});
const evidenceOf = (c: Case): Evidence => ({
  ...{ now: NOW, rules: payoutRules, approveOrigin: APPROVE_ORIGIN },
  approvers: approversOf(approver),
  ...{ rows: c.rows, sent: c.sent },
  payments: new Map(c.list.map((payment) => [payment.order, payment])),
  ...{ losses: c.losses, limits: LIMITS },
});
const decide = (c: Case): Verdict | { type: 'stop'; why: string[] } => {
  const evidence = evidenceOf(c);
  const why = [
    ...findUnreadable(c.rows),
    ...auditSales(evidence, [c.payout], {}).why,
    ...findTampering(evidence, [c.payout]),
  ];
  return why.length > 0 ? { type: 'stop', why } : judge(evidence, c);
};

/** 前の月に振り込んだ注文。 */
const paid = (c: Case, order: string, more: Paid = {}) => {
  const { sale = 5_000 } = more;
  const parts = { [BEFORE]: { counted: sale, fee: 0, restored: 0, token: 't' } };
  // 決めなければ、返金はさっきのこと。
  c.list.push(pay(order, { paidAt: EARLIER, changedAt: ago(HOUR), parts, ...more }));
};
/** この30日に、もう増えた損。 */
const lost = (c: Case, unsigned: number, all = unsigned, at = ago(DAY)) =>
  c.losses.push({ at: at.getTime(), unsigned, all });
/** さっき返金された支払い。まだ台帳にない。 */
const justRefunded = (order: string, sale = 5_000) =>
  pay(order, { sale, refunded: sale, changedAt: ago(HOUR) });
/** 額と、文に載せる数を変えて、署名し直す。 */
const to = (c: Case, amount: number, more: Partial<PayoutStatement> = {}) => {
  Object.assign(c.payout, { amount, signed: sign({ amount, ...more }) });
};
/** ほかの振込の記録。 */
const sentAs = (state: SentRecord['state']): SentRecord => ({
  ...{
    state,
    attempt: 1,
    amount: 1,
    previous: 0,
    account: ACCOUNT.account,
    bankId: ACCOUNT.bankId,
  },
  ...{
    at: ago(DAY).getTime(),
    before: [],
    loss: { unsigned: 0, all: 0 },
    transfers: {},
    orders: 1,
    token: 't',
  },
});
/** 1回目を「途中」まで進める。 */
const begin = (c: Case, account = ACCOUNT, state: SentRecord['state'] = 'sending') => {
  const { account: at, bankId } = account;
  const known = { account: at, bankId, mail: MAIL };
  const first = decide({
    ...{ ...c, payee: { ...account, mail: MAIL }, known: { ...known, amount: 0 } },
    payout: { ...c.payout, signed: sign(account) },
  });
  if (first.type !== 'send') throw new Error(JSON.stringify(first));
  c.sent.set(P, {
    ...{ state, attempt: 1, amount: 8_000, previous: 0, account: at, bankId },
    ...{
      at: ago(DAY).getTime(),
      before: [],
      loss: { unsigned: 0, all: 0 },
      transfers: {},
      orders: first.orders.size,
    },
    token: 't',
  });
  c.known = { ...known, amount: 8_000 };
  if (first.loss.all > 0) c.losses.push({ ...first.loss, at: ago(DAY).getTime() });
  for (const { payment, part } of first.orders.values())
    payment.parts = { ...payment.parts, [P]: { ...part, token: 't' } };
};
const again = (c: Case, more: Partial<PayoutStatement> = {}) =>
  Object.assign(c.payout, { attempt: 2, signed: sign({ attempt: 2, ...more }) });

type Row = [name: string, change: (c: Case) => void];
const run = (change: Row[1]) => {
  const c = start();
  change(c);
  return decide(c);
};

describe('送ってよいかの判定', () => {
  test.each<Row>([
    ['ふつうの振込', () => undefined],
    [
      '同じ月の返金',
      (c) => {
        c.list.push(pay('o3', { refunded: 5_000 }));
        c.rows.push(row('o3'), row('o3', 'refund', -5_000));
      },
    ],
    [
      '動かなかった品の返金の手数料を引く',
      (c) => {
        c.list.push(pay('o3', { refunded: 5_000 }));
        c.rows.push(row('o3'), row('o3', 'refund', -5_000), row('o3', 'refund', 0, { fee: 180 }));
        to(c, 7_820);
      },
    ],
    [
      '前の月に振り込んだ注文の返金を引く',
      (c) => {
        paid(c, 'o0', { sale: 1_000, refunded: 1_000 });
        c.rows.push(row('o0', 'sale', 1_000, { payoutId: BEFORE }), row('o0', 'refund', -1_000));
        to(c, 7_200);
      },
    ],
    [
      '販売をやめた人から実費を引く',
      (c) => {
        c.list.pop();
        c.rows.pop();
        c.payout.fee = 459;
        to(c, 3_541, { orders: 1 });
      },
    ],
    [
      '額を決めたあとの返金で、足りない分が少しだけある',
      (c) => {
        c.list = [pay('o1'), pay('o2', { refunded: 5_000, changedAt: ago(3 * DAY) })];
        c.rows.push(row('o2', 'refund', -5_000, { payoutId: null }));
      },
    ],
    [
      'ほかの方法で返した分(開発者の取り分が減る側)',
      (c) => {
        c.list.push(pay('o3'));
        c.rows.push(row('o3'), row('o3', 'refund', -5_000));
      },
    ],
    [
      '届いたばかりの返金が、まだ台帳にない',
      (c) => {
        c.list.push(justRefunded('o3'));
        c.rows.push(row('o3'));
        to(c, 12_000, { orders: 3 });
      },
    ],
    ['途中で落ちたあとに続ける', (c) => begin(c)],
    [
      '銀行に断られ、お金が戻ったあとで、承認し直して送る',
      (c) => {
        begin(c, ACCOUNT, 'returned');
        again(c);
      },
    ],
    [
      '口座が変わり、知らせてから1日たった',
      (c) => {
        c.payee = { ...PAYEE, bankId: 'ba_2' };
        const signed = sign({ bankId: 'ba_2' });
        c.payout.signed = signed;
        c.wait = {
          digest: statementChallenge(`${signed.statement}${MAIL}`),
          at: ago(DAY).getTime(),
        };
      },
    ],
    [
      'ほかの注文が、5日前から申し立ての途中',
      (c) => {
        c.list.push(pay('o3', { isDisputed: true }));
        c.rows.push(row('o3', 'sale', 5_000, { payoutId: null }));
      },
    ],
    [
      '前の振込で先に送った差を、今回の行で引く',
      (c) => {
        paid(c, 'o0', { refunded: 5_000 });
        c.rows.push(row('o0', 'sale', 5_000, { payoutId: BEFORE }));
        c.rows.push(row('o3'), row('o0', 'refund', -5_000));
        c.list.push(pay('o3'));
        to(c, 8_000, { orders: 3 });
      },
    ],
    [
      '足りない分を、運営が認めて送る',
      (c) => {
        c.list[1] = pay('o2', { refunded: 5_000 });
        c.rows.push(row('o2', 'refund', -5_000, { payoutId: null }));
        c.payout.signed = sign({ shortage: 4_000 });
      },
    ],
    [
      '承認のない損が、ちょうど30日の上限まで',
      (c) => {
        lost(c, 12_000);
        c.list = [justRefunded('o1'), justRefunded('o2')];
      },
    ],
    [
      '31日前の損は数えない',
      (c) => {
        lost(c, 20_000, 80_000, ago(31 * DAY));
        c.list[0] = justRefunded('o1');
      },
    ],
  ])('TC-161-01: 送る: %s', (_, change) => {
    expect(run(change)).toMatchObject({ type: 'send' });
  });

  test.each<Row>([
    [
      '振り込んだ注文に、戻した分を足す',
      (c) => {
        paid(c, 'o0');
        c.rows.push(row('o0', 'restore', 1_000_000));
        to(c, 808_000, { orders: 3, restored: 1_000_000, restoredOrders: 1 });
      },
    ],
    [
      '返金された注文に、売上より多く戻す',
      (c) => {
        paid(c, 'o0', { refunded: 5_000 });
        c.rows.push(row('o0', 'refund', -5_000), row('o0', 'restore', 5_001));
        to(c, 8_000, { orders: 3, restored: 5_001, restoredOrders: 1 });
      },
    ],
    [
      'まだ振り込めない売上の分を、振り込んだ注文に足す',
      (c) => {
        paid(c, 'o0');
        c.list.push(pay('n1', { paidAt: ago(5 * DAY) }));
        c.rows.push(row('o0', 'undo', 5_000), row('n1', 'sale', 5_000, { payoutId: null }));
        to(c, 12_000, { orders: 3 });
      },
    ],
    [
      '今回の注文に、同じ行を何度も足す',
      (c) => {
        for (let i = 0; i < 3; i += 1) c.rows.push(row('o1', 'undo', 5_000));
        to(c, 20_000);
      },
    ],
    [
      '売上を1円だけ超える',
      (c) => {
        c.rows.push(row('o1', 'undo', 1));
      },
    ],
    [
      'まだ振り込めない注文に、差し引き0円の行を足しておく',
      (c) => {
        c.list.push(pay('n1', { paidAt: ago(DAY) }));
        c.rows.push(row('n1'), row('n1', 'refund', -5_000));
      },
    ],
    ['決めていない種類の行', (c) => c.rows.push(row('o1', 'bonus' as 'sale', 0))],
    ['数でない額', (c) => c.rows.push(row('o1', 'undo', NaN))],
    ['にせの売上', (c) => c.rows.push(row('x'))],
    ['売上の額を増やす', (c) => (c.rows[0] = row('o1', 'sale', 50_000))],
    ['ほかの開発者の支払いを付け替える', (c) => (c.list[1] = pay('o2', { developer: OTHER }))],
    ['1つの注文に売上を2行書く', (c) => c.rows.push(row('o1'))],
    [
      '前に振り込んだ売上をもう一度入れる',
      (c) => {
        c.list.push(pay('o0', { paidAt: EARLIER }));
        paid(c, 'o0');
        c.rows.push(row('o0'));
        to(c, 12_000);
      },
    ],
    [
      '手数料を負にして、振込額を増やす',
      (c) => {
        c.rows.push(row('o1', 'refund', 0, { fee: -3_000 }));
        to(c, 11_000);
      },
    ],
    [
      '振り込んだ注文に、負の手数料を足す',
      (c) => {
        paid(c, 'o0');
        c.rows.push(row('o0', 'refund', 0, { fee: -3_000 }));
        to(c, 11_000);
      },
    ],
    [
      '翌月末が来ていない売上を入れる',
      (c) => {
        c.list.push(pay('n1', { paidAt: ago(DAY) }));
        c.rows.push(row('n1'));
        to(c, 12_000);
      },
    ],
  ])('TC-161-02: すべての振込を止める: %s', (_, change) => {
    expect(run(change)).toMatchObject({ type: 'stop' });
  });

  test.each<[...Row, note: string | null]>([
    [
      '振り込んだあとの返金を、台帳に入れない',
      (c) => {
        paid(c, 'o0', { refunded: 5_000, changedAt: OLD });
        c.rows.push(row('o0', 'sale', 5_000, { payoutId: BEFORE }));
      },
      'refund',
    ],
    [
      '古い注文の行ごと、見せない',
      (c) => paid(c, 'o0', { refunded: 5_000, changedAt: OLD }),
      'refund',
    ],
    [
      '元の売上を振り込む前に、その返金だけを入れた',
      (c) => {
        c.list.push(pay('o3', { refunded: 5_000 }));
        c.rows.push(row('o3', 'sale', 5_000, { payoutId: null }), row('o3', 'refund', -5_000));
        to(c, 4_000);
      },
      'amount',
    ],
    [
      '同じ注文の行が、先に作った、まだ送られていない振込にもある',
      (c) => {
        c.list.push(pay('o3'));
        const moved = [row('o3', 'sale', 5_000, { payoutId: BEFORE })];
        c.rows.push(...moved, row('o3', 'refund', -5_000, { payoutId: BEFORE }), row('o3', 'undo'));
        to(c, 12_000, { orders: 3 });
      },
      'earlier',
    ],
    [
      '元の売上の入った振込が、まだ送られていない',
      (c) => {
        c.list.push(pay('o3', { refunded: 5_000 }));
        c.rows.push(row('o3', 'sale', 5_000, { payoutId: BEFORE }), row('o3', 'refund', -5_000));
        to(c, 4_000);
      },
      'earlier',
    ],
    [
      '台帳にはあるが、この振込から外した大きな返金',
      (c) => {
        paid(c, 'o0', { sale: 40_000, refunded: 40_000, changedAt: OLD });
        c.rows.push(row('o0', 'sale', 40_000, { payoutId: BEFORE }));
        c.rows.push(row('o0', 'refund', -40_000, { payoutId: null }));
      },
      'shortage',
    ],
    [
      '今月の売上がすべて返金され、承認のない損が30日の上限を1円超える',
      (c) => {
        lost(c, 12_001);
        c.list = [justRefunded('o1'), justRefunded('o2')];
      },
      'shortage',
    ],
    [
      '見て署名した不足額でも、全部の損の上限は超えない',
      (c) => {
        lost(c, 0, 76_001);
        c.list[1] = pay('o2', { refunded: 5_000 });
        c.rows.push(row('o2', 'refund', -5_000, { payoutId: null }));
        c.payout.signed = sign({ shortage: 4_000 });
      },
      'limit',
    ],
    [
      '戻した分も、全部の損の上限に数える',
      (c) => {
        lost(c, 0, 76_001);
        c.list[1] = pay('o2', { refunded: 5_000 });
        c.rows.push(row('o2', 'refund', -5_000), row('o2', 'restore', 5_000));
        c.payout.signed = sign({ restored: 5_000, restoredOrders: 1 });
      },
      'limit',
    ],
    [
      '前の返金を引いた分と、新しい差とを、差し引きしない',
      (c) => {
        lost(c, 0, 50_000);
        paid(c, 'o0', { sale: 50_000, refunded: 50_000 });
        c.list.splice(0, 2, justRefunded('o1', 60_000));
        c.rows = [row('o0', 'refund', -50_000), row('o1', 'sale', 60_000)];
        c.rows.push(row('o0', 'sale', 50_000, { payoutId: BEFORE }));
        to(c, 8_000, { orders: 1, shortage: 48_000 });
      },
      'limit',
    ],
    [
      '次の売上があっても、上限を超える返金は埋まったことにしない',
      (c) => {
        c.list = [justRefunded('o1', 300_000)];
        c.list.push(pay('n1', { sale: 300_000, paidAt: ago(5 * DAY) }));
        c.rows = [
          row('o1', 'sale', 300_000),
          row('o1', 'refund', -300_000, { payoutId: null }),
          row('n1', 'sale', 300_000, { payoutId: null }),
        ];
        to(c, 240_000, { orders: 1 });
      },
      'shortage',
    ],
    [
      '1日たっても台帳にない返金',
      (c) => {
        c.list[1] = pay('o2', { refunded: 5_000, changedAt: ago(2 * DAY) });
      },
      'refund',
    ],
    [
      '前に戻した分でも、いったん引いて数え直せば、また損に数える',
      (c) => {
        lost(c, 0, 78_000);
        const [first, second] = [uuid('3'), uuid('4')];
        const parts = {
          [first]: { counted: 5_000, fee: 0, restored: 5_000, token: 't' },
          [second]: { counted: -5_000, fee: 0, restored: 0, token: 't' },
        };
        c.list.push(pay('o3', { refunded: 5_000, parts }));
        const line = (kind: LedgerRow['kind'], amount: number, payoutId: string) =>
          row('o3', kind, amount, { payoutId });
        c.rows.push(line('sale', 5_000, first), line('refund', -5_000, first));
        c.rows.push(line('restore', 5_000, first), line('undo', -5_000, second));
        c.rows.push(line('undo', 5_000, P));
        c.sent.set(second, sentAs('sent'));
        to(c, 12_000, { orders: 3 });
      },
      'limit',
    ],
    [
      '差し引いた振込がまだ済んでいない注文を、別の振込でもう一度数える',
      (c) => {
        const offset = uuid('4');
        const parts = {
          [BEFORE]: { counted: 5_000, fee: 0, restored: 0, token: 't' },
          [offset]: { counted: -5_000, fee: 0, restored: 0, token: 't' },
        };
        c.list.push(pay('o3', { parts }));
        c.sent.set(offset, sentAs('returned'));
        c.rows.push(row('o3'));
        to(c, 12_000, { orders: 3 });
      },
      'earlier',
    ],
    [
      'まだ戻っていないお金を、同じ依頼で送らせる',
      (c) => begin(c, ACCOUNT, 'returning'),
      'returning',
    ],
    ['お金を戻したあとで、結果を書く前に落ちた', (c) => begin(c, ACCOUNT, 'returned'), 'bank'],
    [
      '実費を引かない',
      (c) => {
        c.list.pop();
        c.rows.pop();
        to(c, 4_000);
      },
      'amount',
    ],
    ['振込額だけを増やす', (c) => to(c, 80_000), 'amount'],
    ['承認がない', (c) => (c.payout.signed = null), 'approval'],
    ['登録していないパスキー', (c) => (c.payout.signed = sign({}, stranger)), 'approval'],
    [
      'ログインの画面で署名させた文',
      (c) => {
        c.payout.signed = sign({}, approver, 'https://hub.test');
      },
      'approval',
    ],
    [
      '本人確認の印がない署名',
      (c) => {
        approver.verified = false;
        c.payout.signed = sign();
        approver.verified = true;
      },
      'approval',
    ],
    [
      'ほかのサイトに埋め込まれた画面での署名',
      (c) => {
        approver.said = { crossOrigin: true };
        c.payout.signed = sign();
        approver.said = {};
      },
      'approval',
    ],
    [
      '署名のあとで文を変える',
      (c) => {
        if (c.payout.signed) c.payout.signed.statement = writeStatement(about({ amount: 80_000 }));
      },
      'approval',
    ],
    ['承認のあとで口座を替える', (c) => (c.payee = { ...PAYEE, bankId: 'ba_x' }), 'bank'],
    [
      '承認の画面に、違う名義を見せる',
      (c) => {
        c.payout.signed = sign({ holder: 'スズキ' });
      },
      'bank',
    ],
    [
      '承認の画面に、前回と違う額を見せる',
      (c) => {
        c.known = { ...KNOWN, amount: 3_000 };
      },
      'differs',
    ],
    ['同じ承認をもう一度使う', (c) => begin(c, ACCOUNT, 'sent'), null],
    [
      '失敗していないのに、送り直させる',
      (c) => {
        begin(c, ACCOUNT, 'sent');
        again(c);
      },
      'returning',
    ],
    [
      '前より小さい回数の依頼を、もう一度出す',
      (c) => {
        begin(c, ACCOUNT, 'returned');
        const record = c.sent.get(P);
        if (record) record.attempt = 2;
      },
      'returning',
    ],
    [
      '断られた振込を送り直すときに、注文を入れ替える',
      (c) => {
        begin(c, ACCOUNT, 'returned');
        c.list.push(pay('o3'));
        c.rows[1] = row('o3');
        again(c);
      },
      'amount',
    ],
    ['途中の記録と、送り先が違う', (c) => begin(c, { ...ACCOUNT, bankId: 'ba_0' }), 'bank'],
  ])('TC-161-03: その開発者の分だけ止める: %s', (_, change, note) => {
    expect(run(change)).toMatchObject({ type: 'hold', note });
  });

  test.each<Row>([
    [
      '口座を替えてから署名させる',
      (c) => {
        c.payee = { ...PAYEE, bankId: 'ba_x' };
        c.payout.signed = sign({ bankId: 'ba_x' });
      },
    ],
    ['初めての口座', (c) => (c.known = null)],
    [
      '知らせ先のメールアドレスだけを替える',
      (c) => (c.payee = { ...PAYEE, mail: 'x@example.com' }),
    ],
    [
      '間違いの返金を開発者に戻した分',
      (c) => {
        c.list[1] = pay('o2', { refunded: 5_000 });
        c.rows.push(row('o2', 'refund', -5_000), row('o2', 'restore', 5_000));
        c.payout.signed = sign({ restored: 5_000, restoredOrders: 1 });
      },
    ],
  ])('TC-161-04: 知らせてから1日待つ: %s', (_, change) => {
    const c = start();
    change(c);
    const first = decide(c);
    expect(first).toMatchObject({ type: 'announce' });
    if (first.type !== 'announce') return;
    // 待っている途中では送らず、20時間たった次の回で送る。文が変われば、待ち直す。
    const { digest } = first;
    c.wait = { digest, at: ago(HOUR).getTime() };
    expect(decide(c)).toMatchObject({ type: 'hold', note: 'wait' });
    c.wait = { digest, at: ago(DAY).getTime() };
    expect(decide(c)).toMatchObject({ type: 'send' });
    c.wait = { digest: 'other', at: ago(DAY).getTime() };
    expect(decide(c)).toMatchObject({ type: 'announce' });
  });

  test('TC-161-06: 返金していない注文に、返金と戻した分を組で書いても、戻した分には数えない', () => {
    const verdict = run((c) => {
      c.rows.push(row('o1', 'refund', -5_000), row('o1', 'restore', 5_000));
    });
    expect(verdict).toMatchObject({ type: 'send', loss: { unsigned: 0, all: 0 } });
    if (verdict.type === 'send') expect(verdict.orders.get('o1')?.part.restored).toBe(0);
  });

  test('TC-161-07: 送ると増える損を、承認した額に入っていない分と、全部に分けて出す', () => {
    const lossOf = (shortage: number) => {
      const verdict = run((c) => {
        c.list = [justRefunded('o1'), justRefunded('o2')];
        c.payout.signed = sign({ shortage });
      });
      return verdict.type === 'send' ? verdict.loss : verdict;
    };
    const [at, by] = [NOW.getTime(), `payout-${P}-1`];
    expect(lossOf(0)).toEqual({ at, by, unsigned: 8_000, all: 8_000 });
    expect(lossOf(3_000)).toEqual({ at, by, unsigned: 5_000, all: 8_000 });
    expect(lossOf(1_000_000)).toEqual({ at, by, unsigned: 0, all: 8_000 });
  });

  test('TC-161-41: 知らせ先が替わったら、前の知らせ先にも送る', () => {
    const tellOf = (change: Row[1]) => {
      const verdict = run(change);
      return verdict.type === 'announce' ? verdict.tell : verdict;
    };
    const payee = { ...PAYEE, mail: 'x@example.com' };
    expect(tellOf((c) => (c.payee = payee))).toEqual({ before: MAIL, now: 'x@example.com' });
    expect(tellOf((c) => (c.known = null))).toEqual({ before: null, now: MAIL });
    // 待っている間に、もう一度替えられたら、待ち直す。
    const c = start();
    c.payee = payee;
    const first = decide(c);
    if (first.type !== 'announce') throw new Error(first.type);
    c.wait = { digest: first.digest, at: ago(DAY).getTime() };
    c.payee = { ...PAYEE, mail: 'y@example.com' };
    expect(decide(c)).toMatchObject({ type: 'announce', tell: { now: 'y@example.com' } });
  });

  test('TC-161-42: 送りかけの続きでは、前に書いた損を二重に数えず、減らしもしない', () => {
    const c = start();
    c.list = [justRefunded('o1'), justRefunded('o2')];
    lost(c, 12_000);
    begin(c);
    // 初めの回と同じ、ちょうど上限まで。
    expect(decide(c)).toMatchObject({ type: 'send', loss: { unsigned: 8_000, all: 8_000 } });
    lost(c, 1);
    expect(decide(c)).toMatchObject({ type: 'hold', note: 'shortage' });
    c.losses.pop();
    // 見て承認し直しても、もう書いた損は小さくしない。
    c.payout.signed = sign({ shortage: 8_000 });
    expect(decide(c)).toMatchObject({ type: 'send', loss: { unsigned: 8_000, all: 8_000 } });
  });

  test('TC-161-05: 会社に見つからない売上は、次の日になってもなければ止める。書きかえた売上は、すぐに止める', () => {
    const c = start();
    c.rows.push(row('late', 'sale', 5_000, { payoutId: null }));
    const evidence = evidenceOf(c);
    const first = auditSales(evidence, [c.payout], {});
    expect(first).toEqual({ why: [], missing: { late: NOW.getTime() } });
    const next = { ...evidence, now: new Date(NOW.getTime() + DAY) };
    const { why } = auditSales(next, [c.payout], first.missing);
    expect(why).toEqual(['会社の記録にない売上: 注文 late']);
    // 見つかれば、忘れる。
    next.payments.set('late', pay('late'));
    expect(auditSales(next, [c.payout], first.missing)).toEqual({ why: [], missing: {} });
    next.payments.set('late', pay('late', { sale: 4_999 }));
    expect(auditSales(next, [c.payout], {}).why).toEqual(['会社の記録と合わない売上: 注文 late']);
  });

  test('TC-268-10: 品ごとに分かれた売上は、どれも正の額で、合計が会社の記録と同じときだけ通す', () => {
    const evidence = evidenceOf(start());
    evidence.payments.set('many', pay('many'));
    const why = (...amounts: number[]) =>
      auditSales(
        {
          ...evidence,
          rows: amounts.map((amount) => row('many', 'sale', amount, { payoutId: null })),
        },
        [],
        {},
      ).why;
    expect(why(2_000, 3_000)).toEqual([]);
    for (const wrong of [[2_000, 2_999], [6_000, -1_000], [5_000, 0], [5_000, 5_000], [0]])
      expect(why(...wrong)).toEqual(['会社の記録と合わない売上: 注文 many']);
  });

  test('TC-269-22: 同じ支払いの返金と売上が2つの振込に分かれたら、台帳の順ではなく、先に作った振込から送る', () => {
    const other = uuid('3');
    const decideAt = (mine: number, its: number) => {
      const c = start();
      c.list.push(pay('many', { refunded: 500, changedAt: ago(HOUR) }));
      const line = (kind: LedgerRow['kind'], amount: number, payoutId: string) =>
        row('many', kind, amount, {
          ...{ payoutId, payoutAt: new Date((payoutId === P ? mine : its) * 1_000) },
        });
      // 台帳には、後に作った振込に入る行が先に書かれることがある。
      c.rows.push(line('sale', 3_000, P), line('sale', 2_000, other), line('refund', -500, other));
      to(c, 10_400, { orders: 3 });
      return decide(c);
    };
    expect(decideAt(20, 10)).toMatchObject({ type: 'hold', after: [other] });
    expect(decideAt(10, 20)).toMatchObject({ type: 'send' });
  });
});

/** 振込のプログラムが、頼まれた返金を、返すか待たせるかを決めるところ。お金もデータベースも使わない。 */
import { expect, test } from 'vitest';
import type { RefundList } from '@game-api/contracts';
import { refundStatementOf, type RefundRequest } from '@game-api/core';
import type { PaymentRecord, RefundRecord } from '../packages/payouts/src/book.ts';
import { planRefunds } from '../packages/payouts/src/refunds.ts';
import { APPROVE_ORIGIN, approversOf, signStatement } from './support/approvals.ts';
import { payoutRules } from './support/harness.ts';
import { Passkey } from './support/passkey.ts';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** 日本の時刻で、2月28日の12時12分。 */
const NOW = Date.parse('2027-02-28T03:12:00Z');
const uuid = (n: string) => `00000000-0000-4000-8000-${n.padStart(12, '0')}`;
const [DEV, BEFORE] = [uuid('d'), uuid('2')] as const;
const names: Record<string, string> = { o1: uuid('a1'), o2: uuid('a2'), o3: uuid('a3') };
const idOf = (name: string) => names[name] ?? name;
const nameOf = (id: string) => Object.keys(names).find((name) => names[name] === id) ?? id;
const approver = new Passkey();

type Input = Parameters<typeof planRefunds>[0];
/** sale は売上、refunded は返した額、disputed は申し立てで引かれている額、fee は決済の手数料。 */
interface Paid {
  sale?: number;
  refunded?: number;
  disputed?: number;
  fee?: number;
}
const pay = (name: string, more: Paid = {}): [string, PaymentRecord] => {
  const { sale = 5_000, refunded = 0, disputed = 0, fee = 180 } = more;
  const back = (kind: 'refund' | 'dispute', amount: number) =>
    amount > 0 ? { [`txn_${kind}`]: { kind, returnId: kind, amount: -amount } } : {};
  const returns = { ...back('refund', refunded), ...back('dispute', disputed) };
  const order = idOf(name);
  return [
    order,
    { paymentId: `pi_${name}`, order, developer: DEV, sale, fee, paidAt: 0, returns, parts: {} },
  ];
};
const ask = (name: string, more: Partial<RefundRequest> = {}): RefundRequest => ({
  ...{ order: idOf(name), total: null, isAutomatic: true },
  items: [{ order: idOf(name), amount: more.total ?? 1_000_000 }],
  ...{ requestedAt: new Date(NOW - DAY / 2), ...more },
});
const start = (): Input => ({
  requests: [ask('o1')],
  payments: new Map([pay('o1'), pay('o2'), pay('o3')]),
  ...{ records: [], losses: [], approvals: [] },
  ...{ rules: payoutRules, approveOrigin: APPROVE_ORIGIN, approvers: approversOf(approver) },
  // 本番の値は、公開しない設定に置く。
  limits: { refundsPerDay: 12_000, unsignedLoss: 20_000, loss: 80_000 },
  ...{ isStopped: false, now: NOW },
});
const change = (c: Input, name: string, more: Paid) => c.payments.set(...pay(name, more));
/** 開発者に振り込んだ注文。 */
const paidOut = (c: Input, name: string) =>
  Object.assign(c.payments.get(idOf(name)) ?? {}, {
    parts: { [BEFORE]: { counted: 5_000, fee: 0, restored: 0, token: 't' } },
  });
const lost = (c: Input, unsigned: number, all = unsigned, at = NOW - 5 * DAY) =>
  c.losses.push({ at, unsigned, all });
/** 前に返した分。 */
const past = (c: Input, count: number, at: number, more: Partial<RefundRecord> = {}) => {
  for (let i = 0; i < count; i += 1)
    c.records.push({
      ...{ order: `p${i}`, amount: 5_000, refunded: 0, at, askedAt: at },
      ...{ isSigned: false, unsigned: 0, all: 0, ...more },
    });
};
const sign = (c: Input, list: RefundList, origin = APPROVE_ORIGIN) =>
  c.approvals.push({ list, ...signStatement(refundStatementOf(list), approver, origin) });
const one = (name: string, amount = 5_000, loss = 0, refunded = 0): RefundList => [
  { order: idOf(name), refunded, amount, loss },
];

/** 送るものは番号、待つものは番号とわけ。 */
const outcome = (c: Input) => {
  const plan = planRefunds(c);
  return {
    send: plan.send.map(({ request }) => nameOf(request.order)),
    wait: Object.fromEntries(
      plan.wait.map(({ request, wait }) => [nameOf(request.order), wait.why]),
    ),
    ...(plan.done.length > 0 ? { done: plan.done.length } : {}),
    ...(plan.unknown.length > 0 ? { unknown: plan.unknown.length } : {}),
  };
};
const sent = (...send: string[]) => ({ send, wait: {} });
const waits = (why: string) => ({ send: [], wait: { o1: why } });

test.each<[name: string, prepare: (c: Input) => unknown, expected: object]>([
  ['ふつうの返金', () => undefined, sent('o1')],
  ['同じ注文の依頼が2つ', (c) => c.requests.push(ask('o1')), sent('o1')],
  ['もう返してある', (c) => change(c, 'o1', { refunded: 5_000 }), { ...sent(), done: 1 }],
  ['会社に記録のない注文', (c) => (c.requests = [ask('x')]), { ...sent(), unknown: 1 }],
  ['申し立ての途中', (c) => change(c, 'o1', { disputed: 5_000 }), waits('dispute')],
  ['申し立てに勝ったあと', (c) => change(c, 'o1', { disputed: 0 }), sent('o1')],
  [
    '1日の上限まで送り、残りは次の日',
    (c) => {
      const at = (hours: number) => ({ requestedAt: new Date(NOW - hours * HOUR) });
      c.requests = [ask('o3', at(1)), ask('o2', at(2)), ask('o1', at(3))];
    },
    { send: ['o1', 'o2'], wait: { o3: 'next_day' } },
  ],
  ['次の日には送る', (c) => past(c, 2, NOW - DAY), sent('o1')],
  ['同じ日にもう一度動いても、上限は変わらない', (c) => past(c, 2, NOW - HOUR), waits('next_day')],
  [
    '承認した返金は、1日の上限に数えない',
    (c) => past(c, 3, NOW - HOUR, { isSigned: true }),
    sent('o1'),
  ],
  [
    '自動の返金を先に送る',
    (c) => {
      c.requests = [ask('o1', { isAutomatic: false, requestedAt: new Date(1) })];
      c.requests.push(ask('o2'), ask('o3'));
    },
    { send: ['o2', 'o3'], wait: { o1: 'next_day' } },
  ],
  [
    '小さい返金でも、待っている返金を追い越さない',
    (c) => {
      past(c, 2, NOW - HOUR);
      change(c, 'o2', { sale: 100 });
      c.requests.push(ask('o2', { requestedAt: new Date(NOW - HOUR) }));
    },
    { send: [], wait: { o1: 'next_day', o2: 'next_day' } },
  ],
  ['上限より高い1件', (c) => change(c, 'o1', { sale: 12_001 }), waits('signature')],
  [
    '上限より高い1件があっても、ほかは送る',
    (c) => {
      change(c, 'o1', { sale: 12_001 });
      c.requests.push(ask('o2'));
    },
    { send: ['o2'], wait: { o1: 'signature' } },
  ],
  [
    '振り込んだ注文の返金で、承認のない損が30日の上限を1円超える',
    (c) => {
      paidOut(c, 'o1');
      lost(c, 16_001);
    },
    waits('signature'),
  ],
  [
    '承認のない損が、ちょうど上限まで',
    (c) => {
      paidOut(c, 'o1');
      lost(c, 16_000);
    },
    sent('o1'),
  ],
  ['まだ振り込んでいない注文は、損に数えない', (c) => lost(c, 20_000), sent('o1')],
  [
    '全部の損の上限を超えれば、承認があっても返さない',
    (c) => {
      paidOut(c, 'o1');
      lost(c, 0, 76_000);
      sign(c, one('o1', 5_000, 4_000));
    },
    waits('by_hand'),
  ],
  [
    '30日たてば、また送る',
    (c) => {
      paidOut(c, 'o1');
      lost(c, 20_000, 80_000, NOW - 31 * DAY);
    },
    sent('o1'),
  ],
  ['振込を止めている間', (c) => (c.isStopped = true), waits('signature')],
  [
    '承認があれば、上限を超えても、止めている間でも送る',
    (c) => {
      c.isStopped = true;
      change(c, 'o1', { sale: 50_000 });
      sign(c, one('o1', 50_000));
    },
    sent('o1'),
  ],
  [
    '承認した一覧にない依頼は、承認した分に入れない',
    (c) => {
      c.isStopped = true;
      c.requests.push(ask('o2'));
      sign(c, one('o1'));
    },
    { send: ['o1'], wait: { o2: 'signature' } },
  ],
  [
    '損がないと見せて承認させた一覧は、使わない',
    (c) => {
      c.isStopped = true;
      paidOut(c, 'o1');
      sign(c, one('o1', 5_000, 0));
    },
    waits('signature'),
  ],
  [
    '署名のあとで一覧を差し替える',
    (c) => {
      c.isStopped = true;
      const { statement, ...signed } = signStatement(refundStatementOf(one('o2')), approver);
      c.approvals.push({ statement, ...signed, list: one('o1') });
    },
    waits('signature'),
  ],
  [
    'ログインの画面で署名させた一覧',
    (c) => {
      c.isStopped = true;
      sign(c, one('o1'), 'https://hub.test');
    },
    waits('signature'),
  ],
  [
    '形の崩れた一覧',
    (c) => {
      c.isStopped = true;
      sign(c, one('o1'));
      Object.assign(c.approvals[0] ?? {}, { list: null });
    },
    waits('signature'),
  ],
])('TC-161-08: 返金を送るか、待たせるか: %s', (_, prepare, expected) => {
  const c = start();
  prepare(c);
  expect(outcome(c)).toEqual(expected);
});

test('TC-161-09: 返すのは、会社に残っている全額。損は、振り込んだ取り分と、戻らない手数料に分ける', () => {
  const c = start();
  change(c, 'o1', { refunded: 2_000, fee: 175 });
  expect(planRefunds(c).send).toMatchObject([{ amount: 3_000, loss: 0, fee: 105 }]);
  paidOut(c, 'o1');
  expect(planRefunds(c).send).toMatchObject([{ amount: 3_000, loss: 2_400, fee: 105 }]);
});

test('TC-262-03: 一部の返金は、頼まれた合計に足りない分だけを返す。損と手数料も、その分だけを数える', () => {
  const c = start();
  c.requests = [ask('o1', { total: 1_000 })];
  expect(planRefunds(c).send).toMatchObject([{ refunded: 0, amount: 1_000, loss: 0, fee: 36 }]);
  paidOut(c, 'o1');
  expect(planRefunds(c).send).toMatchObject([{ amount: 1_000, loss: 800 }]);
  // 同じ依頼がもう一度届いても、返さない。
  change(c, 'o1', { refunded: 1_000 });
  expect(outcome(c)).toEqual({ ...sent(), done: 1 });
  // 合計が増えたら、増えた分だけを返す。引き落とした額は超えない。
  c.requests = [ask('o1', { total: 1_500 })];
  expect(planRefunds(c).send).toMatchObject([{ refunded: 1_000, amount: 500 }]);
  c.requests = [ask('o1', { total: 9_000 })];
  expect(planRefunds(c).send).toMatchObject([{ refunded: 1_000, amount: 4_000 }]);
});

test('TC-262-05: 一部の返金への承認は、1回の返金にだけ効く。次に同じ額を返すときは、もう一度承認してもらう', () => {
  const c = start();
  c.isStopped = true;
  c.requests = [ask('o1', { total: 1_000 })];
  sign(c, one('o1', 1_000));
  expect(outcome(c)).toEqual(sent('o1'));
  change(c, 'o1', { refunded: 1_000 });
  c.requests = [ask('o1', { total: 2_000 })];
  expect(outcome(c)).toEqual(waits('signature'));
  // 署名のあとで一覧だけを書き換えても、効かない。
  const [signed] = c.approvals;
  c.approvals = signed ? [{ ...signed, list: one('o1', 1_000, 0, 1_000) }] : [];
  expect(outcome(c)).toEqual(waits('signature'));
  sign(c, one('o1', 1_000, 0, 1_000));
  expect(outcome(c)).toEqual(sent('o1'));
});

test.each([Number.NaN, 0.5, -1])('TC-262-06: 読めない合計(%s)の依頼では返さない', (total) => {
  const c = start();
  c.requests = [ask('o1', { total })];
  expect(outcome(c)).toEqual({ ...sent(), unknown: 1 });
});

test('TC-262-07: 頼まれた合計まで返してあれば、申し立てがあっても済みとする。足りなければ、申し立ての間は返さない', () => {
  const c = start();
  change(c, 'o1', { refunded: 1_000, disputed: 4_000 });
  c.requests = [ask('o1', { total: 1_000 })];
  expect(outcome(c)).toEqual({ ...sent(), done: 1 });
  c.requests = [ask('o1', { total: 1_500 })];
  expect(outcome(c)).toEqual(waits('dispute'));
});

test('TC-161-10: 控えに書いてから落ちた返金を頼み直すとき、上限に二重には数えない', () => {
  const c = start();
  past(c, 2, NOW - HOUR);
  c.records.push({
    ...{ order: idOf('o1'), amount: 5_000, refunded: 0, at: NOW - HOUR, askedAt: NOW - HOUR },
    ...{ isSigned: false, unsigned: 0, all: 180 },
  });
  expect(outcome(c)).toEqual(waits('next_day'));
  c.records.splice(0, 1);
  expect(outcome(c)).toEqual(sent('o1'));
});

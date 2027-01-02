/**
 * 振込のプログラムを、乱数で決めた中身で、何か月分も1日ずつ動かす。
 * 台帳、返金の依頼、振込の依頼には、正しいものも、でたらめなものも入れる。
 * 守られたかは、プログラムの計算や控えを使わず、決済会社に残ったお金の動きだけから見る。
 */
import {
  closingPayout,
  developerShare,
  paymentFee,
  payoutPeriod,
  requestKey,
  termsFor,
} from '@game-api/core';
import type { ApprovedPayout, LedgerRow } from '@game-api/core';
import type { RefundList } from '@game-api/contracts';
import { expect, test } from 'vitest';
import { dice } from './support/dice.ts';
import { payoutRules as rules } from './support/harness.ts';
import { overpaid } from './support/payout-loss.ts';
import { LIMITS, payoutWorld } from './support/payout-world.ts';

const DEVELOPERS = ['a', 'b'].map((name) => `00000000-0000-4000-8000-00000000000${name}`);
const START = new Date('2027-01-01T03:12:00Z');
const KINDS = ['sale', 'refund', 'restore', 'undo'] as const;

const sum = (list: number[]) => list.reduce((total, one) => total + one, 0);

/**
 * signs は、運営の署名のしかた。all は、出されたものに何でも署名する。
 * careful は、不足額か戻した分のある振込と、返金の一覧には署名しない。
 */
async function simulate(seed: number, signs: 'all' | 'careful', days: number) {
  const { chance, pick, one } = dice(seed);
  const w = payoutWorld(START);
  w.company.lag = one([0, 0, 3_600_000]);
  const { company, work } = w;
  /** 送った振込が、注文ごとに数えた額。 */
  const counted = new Map<string, Map<string, number>>();
  const failed: ApprovedPayout[] = [];
  const history = new Map<string, number[]>();
  const count = { sent: 0, refunded: 0, worst: 0, crashes: 0, again: 0 };
  /** ときどき、頼みが届いたあとで落ちる。 */
  for (const name of ['refund', 'send', 'listMoney'] as const) {
    const work = company[name].bind(company) as (...args: unknown[]) => Promise<unknown>;
    const crashing = async (...args: unknown[]) => {
      const answer = await work(...args);
      if (!chance(0.02)) return answer;
      count.crashes += 1;
      throw new Error('crash');
    };
    Object.assign(company, { [name]: crashing });
  }
  let list: RefundList = [];
  const all = () => [...company.payments.values()];
  const isCounted = (order: string) => counted.has(order);
  for (const id of DEVELOPERS)
    await w.book.payee.put(id, {
      ...{ account: `acct_${id}`, bankId: 'ba_1', amount: 0 },
      mail: w.company.mail(`acct_${id}`),
    });

  /** 台帳の行から、サーバーと同じに額を出す。 */
  const priced = (rows: LedgerRow[]) => {
    const share = developerShare(rules, sum(rows.map(({ amount }) => amount)));
    return closingPayout(termsFor(rules, 'JP'), share - sum(rows.map(({ fee }) => fee)));
  };
  const askPayout = () => {
    const [id, developerId] = [w.newId(), one(DEVELOPERS)];
    const until = payoutPeriod(new Date(company.now));
    // 引く行を入れ忘れることも、知らない行が混ざることもある。
    const [forgets, extra] = [chance(0.3), chance(0.2) ? 1 + pick(2) : 0];
    for (const row of work.rows) {
      const payment = company.payments.get(row.order);
      if (row.payoutId !== null || row.developer !== developerId || !payment) continue;
      if (payment.paidAt < until && payment.dispute !== 'open' && !(forgets && row.amount < 0))
        row.payoutId = id;
    }
    const isStray = chance(0.1);
    const own = all().filter(
      ({ developer, paidAt }) => isStray || (developer === developerId && paidAt < until),
    );
    for (let i = 0; i < extra && own.length > 0; i += 1) {
      const paid = own.filter(({ order }) => isCounted(order));
      const { order, captured, refunded } = one(paid.length > 0 && chance(0.6) ? paid : own);
      const [kind, amount] = isStray
        ? [one(KINDS), one([captured, -captured, refunded, 1])]
        : [one(['restore', 'restore', 'refund'] as const), one([refunded, 0, captured])];
      const signed = kind === 'refund' ? -amount : amount;
      work.rows.push(w.row(order, kind, signed, id, isStray ? one([0, -500, 100]) : 0));
    }
    const { amount, fee } = priced(work.rows.filter(({ payoutId }) => payoutId === id));
    if (amount > 0) work.payouts.push({ id, developerId, attempt: 1, amount, fee, signed: null });
    else for (const row of work.rows) if (row.payoutId === id) row.payoutId = null;
  };

  /** 注文ごとに見た、払いすぎの合計。銀行から戻った振込は、払ったことにしない。 */
  const byOrder = () => {
    const isLive = new Set(
      company.transfers.flatMap((one) => (one.isTakenBack ? [] : [one.payoutId])),
    );
    const left = (order: string) => company.of(order).captured - company.of(order).refunded;
    const paid = new Map(
      [...counted].map(([order, parts]) => [
        order,
        sum([...parts].map(([id, one]) => (isLive.has(id) ? one : 0))),
      ]),
    );
    // 戻った振込が差し引いた分は、同じ振込の、まだこちらに残っている売上で埋める。
    const back = new Set([...counted.values()].flatMap((parts) => [...parts.keys()]));
    for (const id of back) {
      if (isLive.has(id)) continue;
      const own = [...counted].flatMap(([order, parts]) => [[order, parts.get(id) ?? 0] as const]);
      let held = sum(own.map(([order, n]) => (n > 0 ? Math.min(n, left(order)) : 0)));
      for (const [order, n] of own) {
        const was = paid.get(order) ?? 0;
        const covered = Math.min(Math.max(0, -n), Math.max(0, was - left(order)), held);
        paid.set(order, was - covered);
        held -= covered;
      }
    }
    const gaps = [...paid].map(([order, amount]) => Math.max(0, amount - left(order)));
    return 0 - developerShare(rules, 0 - sum(gaps));
  };

  let poorUntil = 0;
  for (let day = 0; day < days; day += 1, w.nextDay()) {
    // 残高が足りない日。返金は保留になり、足りるようになった日に、まとめて動く。
    if (day >= poorUntil && chance(0.03)) poorUntil = day + 1 + pick(40);
    company.short = day < poorUntil ? 'pending' : null;
    if (!company.short)
      for (const { order } of all().filter(({ paymentId }) => company.pending.has(paymentId)))
        company.change(order, { refunded: company.of(order).captured });
    for (let i = pick(4); i > 0; i -= 1) {
      const [order, captured] = [w.newId(), one([500, 1_200, 1_200, 5_000, 20_000])];
      const paidAt = new Date(company.now - pick(12) * 3_600_000);
      company.pay(order, { developer: one(DEVELOPERS), captured, paidAt });
      work.rows.push(w.row(order, 'sale', captured, null));
    }
    for (const { order, dispute, refunded, captured } of all()) {
      if (dispute === 'open' && chance(0.05)) {
        const isLost = chance(0.6);
        company.change(order, { dispute: isLost ? 'lost' : null });
        if (isLost) work.rows.push(w.row(order, 'refund', -captured, null));
      } else if (dispute === null && refunded === 0 && chance(0.0005))
        company.change(order, { dispute: 'open' });
    }
    // 振り込んだあとの注文の返金を、多めに頼む。
    const open = all().filter(({ refunded, dispute }) => refunded === 0 && dispute === null);
    for (let i = chance(0.4) ? 1 + pick(3) : 0; i > 0 && open.length > 0; i -= 1) {
      const paid = open.filter(({ order }) => isCounted(order));
      const { order } = one(paid.length > 0 && chance(0.4) ? paid : open);
      if (!work.refunds.some((request) => request.order === order))
        work.refunds.push(w.ask(order, chance(0.7)));
    }
    if (day > 55 && chance(0.3)) askPayout();
    // 口座を直すまで、何十日もかかることがある。
    for (const payout of chance(0.1) ? failed.splice(0) : [])
      work.payouts.push({ ...payout, attempt: payout.attempt + 1, signed: null });

    // 前の回が画面に出した数に、運営が署名する。返金の一覧は、1回分だけ。
    for (const { payoutId, expected } of w.news.payouts) {
      const payout = work.payouts.find(({ id }) => id === payoutId);
      const isPlain = expected?.shortage === 0 && expected.restored === 0;
      if (payout && expected && (signs === 'all' || isPlain)) w.sign(payout, expected);
    }
    work.refundApprovals = [];
    if (signs === 'all' && list.length > 0) w.signRefunds(list);

    const [refundedBefore, sentBefore] = [company.refunds.length, company.transfers.length];
    const result = await w.run().catch((error: unknown) => {
      if (!(error instanceof Error) || error.message !== 'crash') throw error;
      return null;
    });
    // 途中で落ちた日もあるので、したことは、プログラムの答えではなく、会社の側の記録から見る。
    for (const { order } of company.refunds.slice(refundedBefore)) {
      const { captured } = company.of(order);
      work.refunds = work.refunds.filter((request) => request.order !== order);
      work.rows.push(w.row(order, 'refund', -captured, null));
      count.refunded += 1;
    }
    list = w.news.refunds.flatMap((one) =>
      one.type === 'wait' && ['signature', 'next_day'].includes(one.wait.why)
        ? [
            {
              order: one.order,
              refunded: one.wait.refunded,
              amount: one.wait.amount,
              loss: one.wait.loss,
            },
          ]
        : [],
    );
    for (const { payoutId: id, key } of company.transfers.slice(sentBefore)) {
      const payout = work.payouts.find((one) => one.id === id);
      if (!payout) throw new Error(`頼んでいない振込 ${id}`);
      work.payouts.splice(work.payouts.indexOf(payout), 1);
      for (const [order, rows] of Map.groupBy(
        work.rows.filter(({ payoutId }) => payoutId === id),
        (row) => row.order,
      )) {
        const parts = counted.get(order) ?? new Map<string, number>();
        counted.set(order, parts.set(id, sum(rows.map(({ amount }) => amount))));
        const { captured, developer, paidAt } = company.of(order);
        expect(developer).toBe(payout.developerId);
        expect(paidAt < payoutPeriod(new Date(company.now))).toBe(true);
        expect(sum([...parts.values()])).toBeLessThanOrEqual(captured);
      }
      count.sent += 1;
      expect(key).toBe(requestKey(payout));
      if (payout.attempt > 1) count.again += 1;
      // 送り直しも、また断られることがある。
      if (chance(0.3)) {
        company.results.set(key, 'failed');
        failed.push(payout);
      }
    }
    // 送ったお金の合計は、数えた売上の取り分まで。
    for (const id of DEVELOPERS) {
      const money = company.transfers.filter((t) => t.account === `acct_${id}` && !t.isTakenBack);
      const sales = [...counted].filter(([order]) => company.of(order).developer === id);
      const share = developerShare(rules, sum(sales.flatMap(([, parts]) => [...parts.values()])));
      expect(sum(money.map(({ amount }) => amount))).toBeLessThanOrEqual(share);
    }
    // 払いすぎになった額と、返金で戻らない手数料。どの30日でも、上限より多くは増えない。
    // 注文ごと、開発者ごと、サービスの全体の3つで見る。
    const feesOf = (refunds: { amount: number }[]) =>
      signs === 'all' ? sum(refunds.map(({ amount }) => paymentFee(rules, amount))) : 0;
    const each = DEVELOPERS.map((id) => ({
      lost: overpaid(w, id),
      fees: feesOf(company.refunds.filter(({ order }) => company.of(order).developer === id)),
    }));
    const fees = feesOf(company.refunds);
    const today = {
      orders: byOrder() + fees,
      ...Object.fromEntries(each.map((one, i) => [`developer${i}`, one.lost + one.fees])),
      service: sum(each.map(({ lost }) => lost)) + fees,
    };
    for (const [name, lost] of Object.entries(today)) {
      const past = history.get(name) ?? [0];
      history.set(name, [...past, lost]);
      const grown = lost - Math.min(...past.slice(-30));
      count.worst = Math.max(count.worst, grown);
      expect(grown, name).toBeLessThanOrEqual(signs === 'all' ? LIMITS.loss : LIMITS.unsignedLoss);
    }
    if (result && result.stopped.length > 0) break;
  }
  return count;
}

test.each(['all', 'careful'] as const)(
  'TC-161-40: 台帳と依頼に何が書かれても、二重に送らず、損は、どの30日でも上限に収まる(署名: %s)',
  async (signs) => {
    const runs = Number(process.env.PAYOUT_RUNS ?? 30);
    const total = { sent: 0, refunded: 0, worst: 0, crashes: 0, again: 0 };
    for (let i = 0; i < runs; i += 1) {
      const seed = Number(process.env.PAYOUT_SEED ?? 1) * 1_000 + i + 1;
      const count = await simulate(seed, signs, 130).catch((error: unknown) => {
        throw new Error(`種 ${seed}`, { cause: error });
      });
      for (const key of ['sent', 'refunded', 'crashes', 'again'] as const) total[key] += count[key];
      total.worst = Math.max(total.worst, count.worst);
    }
    // 何も送らずに守れただけ、とならないように。
    expect(total.sent).toBeGreaterThan(runs);
    expect(total.refunded).toBeGreaterThan(runs);
    expect(total.crashes).toBeGreaterThan(runs);
    expect(total.again).toBeGreaterThan(0);
    if (process.env.PAYOUT_RUNS) console.log(signs, total);
  },
  120_000,
);

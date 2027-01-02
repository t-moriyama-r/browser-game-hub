/**
 * 振込、差し引き、返金、銀行からの戻りを混ぜて、乱数で200日続ける。
 * すべてを止めるような行は混ぜない(混ぜるのは payout-days)。損は、実際に動いた円だけで測る。
 */
import {
  closingPayout,
  developerShare,
  paymentFee,
  payoutPeriod,
  requestKey,
  termsFor,
  type ApprovedPayout,
} from '@game-api/core';
import { expect, test } from 'vitest';
import { dice } from './support/dice.ts';
import { payoutRules as rules } from './support/harness.ts';
import { overpaid } from './support/payout-loss.ts';
import { LIMITS, payoutWorld } from './support/payout-world.ts';

const DEVELOPERS = ['a', 'b', 'c'].map((name) => `00000000-0000-4000-8000-00000000000${name}`);
const DAYS = 200;
const sum = (list: Iterable<number>) => [...list].reduce((total, one) => total + one, 0);

/** signs は、運営の署名のしかた。careful は、不足額か戻した分のある振込と、返金の一覧には署名しない。 */
async function simulate(seed: number, signs: 'all' | 'careful') {
  const { roll, chance, pick, one } = dice(seed);
  const w = payoutWorld(new Date('2027-01-01T03:12:00Z'));
  const { company, work } = w;
  company.lag = one([0, 0, 3_600_000]);
  for (const id of DEVELOPERS) {
    const account = `acct_${id}`;
    const known = { account, bankId: 'ba_1', mail: company.mail(account), amount: 0 };
    await w.book.payee.put(id, known);
  }
  // 筋書きごとに、引く、また数える、断られる、の多さを変える。
  const rate = { offset: roll(), again: roll(), fails: roll() * 0.8, refund: 0.2 + roll() * 0.8 };
  const price = one([5_000, 5_000, 2_500, 10_000]);
  /** 振込ごとの、注文と数えた額。 */
  const parts = new Map<string, Map<string, number>>();
  const failed: ApprovedPayout[] = [];
  /** 送った依頼と、銀行に断られる日。 */
  const asked = new Map<string, ApprovedPayout>();
  const willFail = new Map<string, number>();
  const all = () => [...company.payments.values()];
  const count = { sent: 0, refunded: 0, again: 0, worst: 0 };
  const history = new Map<string, number[]>();

  const askPayout = () => {
    const developerId = one(DEVELOPERS);
    if (work.payouts.some((payout) => payout.developerId === developerId)) return;
    const until = payoutPeriod(new Date(company.now));
    const own = all().filter((one) => one.developer === developerId && one.paidAt < until);
    const totalOf = (order: string) => sum([...parts.values()].map((m) => m.get(order) ?? 0));
    const isSeen = (order: string) => [...parts.values()].some((m) => m.has(order));
    const [id, mine, most] = [w.newId(), new Map<string, number>(), 2 + pick(16)];
    for (const { order, captured, refunded } of own)
      if (mine.size < most && totalOf(order) <= 0 && (refunded === 0 || chance(0.5)))
        if (chance(isSeen(order) ? rate.again : 0.9)) mine.set(order, captured);
    let less = mine.size - 3;
    for (const { order, captured, refunded } of own)
      if (less > 0 && !mine.has(order) && totalOf(order) > 0)
        if (chance(refunded > 0 ? rate.offset : rate.offset * 0.3)) {
          mine.set(order, -captured);
          less -= 1;
        }
    const share = developerShare(rules, sum(mine.values()));
    const { amount, fee } = closingPayout(termsFor(rules, 'JP'), share);
    if (amount <= 0) return;
    parts.set(id, mine);
    for (const [order, counted] of mine)
      work.rows.push(w.row(order, counted < 0 ? 'refund' : one(['undo', 'restore']), counted, id));
    work.payouts.push({ id, developerId, attempt: 1, amount, fee, signed: null });
  };

  for (let day = 0; day < DAYS; day += 1, w.nextDay()) {
    for (let i = day < 40 || chance(0.2) ? 2 + pick(3) : 0; i > 0; i -= 1) {
      const order = w.newId();
      company.pay(order, { developer: one(DEVELOPERS), captured: price });
      work.rows.push(w.row(order, 'sale', price, null));
    }
    company.short = chance(0.03) ? 'pending' : null;
    if (!company.short)
      for (const { order, captured, paymentId } of all())
        if (company.pending.has(paymentId)) company.change(order, { refunded: captured });
    if (day > 58 && chance(0.4)) askPayout();
    if (chance(0.15))
      for (const payout of failed.splice(0, 1 + pick(3)))
        work.payouts.push({ ...payout, attempt: payout.attempt + 1, signed: null });
    // 払った注文の返金を、まとめて頼む。
    const sentIds = new Set(company.transfers.map(({ payoutId }) => payoutId));
    const paid = all().filter(
      ({ order, refunded, paymentId }) =>
        refunded === 0 &&
        !company.pending.has(paymentId) &&
        !work.refunds.some((request) => request.order === order) &&
        [...parts].some(([id, m]) => sentIds.has(id) && (m.get(order) ?? 0) > 0),
    );
    for (let i = chance(rate.refund) ? pick(6) : 0; i > 0 && paid.length > 0; i -= 1)
      for (const { order } of paid.splice(pick(paid.length), 1))
        work.refunds.push(w.ask(order, chance(0.5)));

    for (const { payoutId, expected } of w.news.payouts) {
      const payout = work.payouts.find(({ id }) => id === payoutId);
      const isPlain = expected?.shortage === 0 && expected.restored === 0;
      if (payout && expected && (signs === 'all' || isPlain)) w.sign(payout, expected);
    }
    work.refundApprovals = [];
    const list = w.news.refunds.flatMap((news) =>
      news.type === 'wait' && ['signature', 'next_day'].includes(news.wait.why)
        ? [
            {
              order: news.order,
              refunded: news.wait.refunded,
              amount: news.wait.amount,
              loss: news.wait.loss,
            },
          ]
        : [],
    );
    if (signs === 'all' && list.length > 0) w.signRefunds(list);

    const [refundedBefore, sentBefore] = [company.refunds.length, company.transfers.length];
    expect((await w.run()).stopped).toEqual([]);
    for (const { order } of company.refunds.slice(refundedBefore)) {
      work.refunds = work.refunds.filter((request) => request.order !== order);
      work.rows.push(w.row(order, 'refund', -price, null));
      count.refunded += 1;
    }
    for (const { payoutId, key } of company.transfers.slice(sentBefore)) {
      const payout = work.payouts.find(({ id }) => id === payoutId);
      if (!payout) throw new Error(`頼んでいない振込 ${payoutId}`);
      expect(key).toBe(requestKey(payout));
      work.payouts.splice(work.payouts.indexOf(payout), 1);
      count.sent += 1;
      if (payout.attempt > 1) count.again += 1;
      if (chance(rate.fails)) willFail.set(key, day + pick(33));
      asked.set(key, payout);
    }
    for (const [key, at] of willFail) {
      const payout = asked.get(key);
      if (at > day || !payout) continue;
      company.results.set(key, 'failed');
      willFail.delete(key);
      failed.push(payout);
    }
    const live = company.transfers.filter(({ isTakenBack }) => !isTakenBack);
    expect(new Set(live.map(({ payoutId }) => payoutId)).size).toBe(live.length);

    const isAll = signs === 'all';
    const fees = isAll ? sum(company.refunds.map(({ amount }) => paymentFee(rules, amount))) : 0;
    const lost = DEVELOPERS.map((id) => [id, overpaid(w, id)] as const);
    const total = sum(lost.map(([, amount]) => amount)) + fees;
    for (const [name, amount] of [...lost, ['service', total] as const]) {
      const past = history.get(name) ?? [0];
      history.set(name, [...past, amount]);
      const grown = amount - Math.min(...past.slice(-30));
      count.worst = Math.max(count.worst, grown);
      expect(grown, `${name} ${day}日目`).toBeLessThanOrEqual(
        isAll ? LIMITS.loss : LIMITS.unsignedLoss,
      );
    }
  }
  return count;
}

test.each(['all', 'careful'] as const)(
  'TC-161-86: 振込、返金、銀行からの戻りが何か月も重なっても、実際に動いた円で測った損は、どの30日でも上限に収まる(署名: %s)',
  async (signs) => {
    const runs = Number(process.env.PAYOUT_RUNS ?? 20);
    const total = { sent: 0, refunded: 0, again: 0, worst: 0 };
    for (let i = 0; i < runs; i += 1) {
      const seed = Number(process.env.PAYOUT_SEED ?? 1) * 10_000 + i + 1;
      const count = await simulate(seed, signs).catch((error: unknown) => {
        throw new Error(`種 ${seed}`, { cause: error });
      });
      for (const key of ['sent', 'refunded', 'again'] as const) total[key] += count[key];
      total.worst = Math.max(total.worst, count.worst);
    }
    // 何も動かさずに守れただけ、とならないように。
    expect(total.sent).toBeGreaterThan(runs * 3);
    expect(total.refunded).toBeGreaterThan(runs * 3);
    expect(total.again).toBeGreaterThan(0);
    if (process.env.PAYOUT_RUNS) console.log(signs, total);
  },
  120_000,
);

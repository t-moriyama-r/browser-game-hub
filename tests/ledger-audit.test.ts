/** 台帳と、注文と振込の控えの突き合わせ。ふつうの動きでは何も出ず、1行でもずれると見つかる。 */
import { randomUUID } from 'node:crypto';
import { and, eq, like, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { OperatorAlert } from '@game-api/core';
import { schema } from '@game-api/db';
import { createHarness, payoutRules } from './support/harness.ts';

const { ledgerEntries, ledgerTransactions, orders, payouts } = schema;
const REASON = { operatorId: randomUUID(), reason: '確かめた' };
const jst = (date: string) => new Date(`${date}T12:00:00+09:00`);

async function office() {
  const alerts: OperatorAlert[] = [];
  const t = await createHarness({
    payoutRules: { ...payoutRules, paymentFeePercent: 3.6 },
    sellerRules: { newDeveloperMonthlySales: 1_000_000, stopSalesAfterReports: 99 },
    onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
  });
  const { developer, game } = await t.newGame();
  const buy = async (paidAt = jst('2026-01-10')) => {
    const order = await t.buy(await t.newPlayer(game.id), 'stage2');
    await t.db.update(orders).set({ paidAt }).where(eq(orders.id, order.id));
    return order;
  };
  /**
   * この注文か振込の、この口座の行を書き換える。返した関数で元に戻す。
   * ふだんはデータベースの守りが断るので、守りを外して直接書き換えられたことにする。
   */
  const bend = async (id: string, account: string, by: number) => {
    const [row] = await t.db
      .select({ id: ledgerEntries.id })
      .from(ledgerEntries)
      .innerJoin(ledgerTransactions, eq(ledgerTransactions.id, ledgerEntries.transactionId))
      .where(
        and(
          sql`${id} in (${ledgerTransactions.orderId}::text, ${ledgerTransactions.payoutId}::text)`,
          like(ledgerEntries.account, account),
        ),
      );
    if (!row) throw new Error(`${account} の行がありません`);
    const add = (amount: number) =>
      t.db.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx
          .update(ledgerEntries)
          .set({ amount: sql`${ledgerEntries.amount} + ${amount}` })
          .where(eq(ledgerEntries.id, row.id));
      });
    await add(by);
    return () => add(-by);
  };
  return { ...t, alerts, developer, game, buy, bend };
}
type Office = Awaited<ReturnType<typeof office>>;

describe('台帳の突き合わせ', { timeout: 20_000 }, () => {
  let t: Office;
  const seen: Record<'paid' | 'refunded' | 'payout', string> = {
    paid: '',
    refunded: '',
    payout: '',
  };

  beforeAll(async () => {
    t = await office();
    const [paid, refunded, disputed, won, lost, returned, broken, mistaken] = [
      ...(await Promise.all(Array.from({ length: 8 }, () => t.buy()))),
    ] as Awaited<ReturnType<Office['buy']>>[];
    if (!paid || !refunded || !disputed || !won || !lost || !returned || !broken || !mistaken) {
      throw new Error('注文がありません');
    }
    await t.refund(refunded.id, refunded.amount);
    for (const { id } of [disputed, won, lost]) await t.risk('payment.disputed', id);
    await t.risk('payment.dispute_won', won.id);
    await t.risk('payment.dispute_lost', lost.id);
    // 返金が買った人に届かず、戻ってきた。
    await t.refund(returned.id, returned.amount);
    await t.risk('payment.refund_failed', returned.id, { amount: returned.amount });
    // 動かないとして返し、手数料を引いた分と、それが間違いだった分。
    for (const { id, amount } of [broken, mistaken]) {
      await t.core.requestRefund(id, REASON, 'broken');
      await t.refund(id, amount);
    }
    await t.core.restoreRefundedShare(mistaken.id, REASON);
    // 払っていない注文、テスト購入、二重の支払い。
    await t.order(await t.newPlayer(t.game.id), 'stage2');
    await t.pay(paid.id, paid.amount, { paymentId: `second_${paid.id}` });

    for (let i = 0; i < 25; i += 1) await t.buy(jst('2026-02-10'));
    await t.core.settlePayouts(jst('2026-03-31'));
    const [payout] = await t.db.query.payouts.findMany({
      where: eq(payouts.developerId, t.developer.developerId),
    });
    if (!payout) throw new Error('振込がありません');
    await t.core.approvePayout(payout.id, REASON);
    await t.payoutEvent({ id: randomUUID(), type: 'payout.failed', payoutId: payout.id });
    await t.core.approvePayout(payout.id, REASON);
    await t.payoutEvent({ id: randomUUID(), type: 'payout.paid', payoutId: payout.id });
    // 振り込んだあとの返金と、次の振込の下書き。
    const late = await t.db.query.orders.findFirst({ where: eq(orders.id, won.id) });
    if (late) await t.refund(late.id, late.amount);
    for (let i = 0; i < 25; i += 1) await t.buy(jst('2026-03-10'));
    await t.core.settlePayouts(jst('2026-04-30'));
    Object.assign(seen, { paid: paid.id, refunded: refunded.id, payout: payout.id });
    t.alerts.length = 0;
  }, 60_000);

  afterAll(() => t.close());

  test('TC-64-01: 売り買い、返金、申し立て、返金の失敗、取り分の戻し、振込のあとでは、何も知らせない', async () => {
    expect(await t.db.$count(payouts, eq(payouts.developerId, t.developer.developerId))).toBe(2);
    expect(await t.core.auditLedger()).toEqual([]);
    expect(t.alerts).toEqual([]);
  });

  test.each([
    ['売れた注文の、受け取った額', 'paid', 'provider:%'],
    ['売れた注文の、ゲームの分', 'paid', 'game:%:unallocated'],
    ['返金した注文の、返した額', 'refunded', 'provider:%'],
    ['振込の、開発者の分', 'payout', 'developer:%'],
    ['振込の、サービスの分', 'payout', 'service:revenue'],
  ] as const)('TC-64-02: %s を1円ずらすと、どれか分かる知らせが届く', async (_, name, account) => {
    const restore = await t.bend(seen[name], account, 1);
    t.alerts.length = 0;
    try {
      const gaps = await t.core.auditLedger();
      expect(gaps.map(({ id }) => id)).toContain(seen[name]);
      expect(t.alerts).toMatchObject([{ kind: 'ledger_mismatch' }]);
      expect(t.alerts[0]).toHaveProperty('ids', expect.arrayContaining([seen[name]]));
    } finally {
      await restore();
    }
    expect(await t.core.auditLedger()).toEqual([]);
  });

  test('TC-64-03: 合計が0のまま、2つの口座を一緒にずらしても見つかる', async () => {
    const undo = [
      await t.bend(seen.paid, 'provider:%', 100),
      await t.bend(seen.paid, 'game:%:unallocated', -100),
    ];
    // この売上は、もう振込にも入っている。
    expect(await t.core.auditLedger()).toEqual([
      { kind: 'order', id: seen.paid },
      { kind: 'payout', id: seen.payout },
    ]);
    for (const restore of undo) await restore();

    // 受け取った額だけがずれ、差がほかの口座に入った。合計は0なので、データベースは断らない。
    const sale = await t.db.query.ledgerTransactions.findFirst({
      where: and(eq(ledgerTransactions.orderId, seen.paid), eq(ledgerTransactions.kind, 'sale')),
    });
    const slip = (amount: number) =>
      t.db.insert(ledgerEntries).values(
        [
          { account: 'provider:fake', amount },
          { account: 'service:revenue', amount: -amount },
        ].map((row) => ({ ...row, transactionId: sale?.id ?? '', currency: 'JPY' as const })),
      );
    await slip(100);
    expect(await t.core.auditLedger()).toEqual([{ kind: 'order', id: seen.paid }]);
    await slip(-100);
  });

  test('TC-64-04: 注文か振込の控えだけが書き換わっても見つかる', async () => {
    const order = eq(orders.id, seen.paid);
    await t.db.update(orders).set({ status: 'refunded', refundedAt: new Date() }).where(order);
    expect(await t.core.auditLedger()).toEqual([{ kind: 'order', id: seen.paid }]);
    await t.db.update(orders).set({ status: 'paid', refundedAt: null }).where(order);

    const payout = eq(payouts.id, seen.payout);
    await t.db.update(payouts).set({ status: 'approved' }).where(payout);
    expect(await t.core.auditLedger()).toEqual([{ kind: 'payout', id: seen.payout }]);
    await t.db.update(payouts).set({ status: 'paid' }).where(payout);
    expect(await t.core.auditLedger()).toEqual([]);
  });
});

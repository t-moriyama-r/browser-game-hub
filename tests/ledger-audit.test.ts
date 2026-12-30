/** 台帳と、注文と振込の控えの突き合わせ。ふつうの動きでは何も出ず、1行でもずれると見つかる。 */
import { randomUUID } from 'node:crypto';
import { and, eq, like, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { OperatorAlert } from '@game-api/core';
import { schema, type Transaction } from '@game-api/db';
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
  const buy = async (paidAt = jst('2026-01-10'), gameId = game.id) => {
    const order = await t.buy(await t.newPlayer(gameId), 'stage2');
    await t.db.update(orders).set({ paidAt }).where(eq(orders.id, order.id));
    return order;
  };
  /** ふだんはデータベースの守りが断るので、守りを外して直接書き換えられたことにする。 */
  const unguarded = (work: (tx: Transaction) => Promise<unknown>) =>
    t.ownerDb.transaction(async (tx) => {
      await tx.execute(sql`set local session_replication_role = replica`);
      await work(tx);
    });
  /** この注文か振込の、この口座の行を書き換える。返した関数で元に戻す。 */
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
      unguarded((tx) =>
        tx
          .update(ledgerEntries)
          .set({ amount: sql`${ledgerEntries.amount} + ${amount}` })
          .where(eq(ledgerEntries.id, row.id)),
      );
    await add(by);
    return () => add(-by);
  };
  /** 合計を 0 に保ったまま、取引の中の額を口座の間で動かす。戻すときは、もう一度逆に動かす。 */
  const slip = async (
    id: string,
    kind: 'sale' | 'refund' | 'settlement' | 'payout',
    from: string,
    to: string,
    moved = 7,
  ) => {
    const [row] = await t.db
      .select({ transactionId: ledgerTransactions.id })
      .from(ledgerTransactions)
      .where(
        and(
          sql`${id} in (${ledgerTransactions.orderId}::text, ${ledgerTransactions.payoutId}::text)`,
          eq(ledgerTransactions.kind, kind),
        ),
      );
    if (!row) throw new Error(`${kind} の取引がありません`);
    const move = (amount: number) =>
      t.db.insert(ledgerEntries).values([
        { ...row, account: from, amount: -amount, currency: 'JPY' as const },
        { ...row, account: to, amount, currency: 'JPY' as const },
      ]);
    await move(moved);
    return () => move(-moved);
  };
  return { ...t, alerts, developer, game, buy, bend, slip, unguarded };
}
type Office = Awaited<ReturnType<typeof office>>;

describe('台帳の突き合わせ', { timeout: 20_000 }, () => {
  let t: Office;
  const seen: Record<string, string> = {};

  beforeAll(async () => {
    t = await office();
    const paid = await t.buy();
    const refunded = await t.buy();
    const disputed = await t.buy();
    const won = await t.buy();
    const lost = await t.buy();
    const returned = await t.buy();
    const broken = await t.buy();
    const mistaken = await t.buy();
    const early = await t.buy();
    const late = await t.buy();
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
    // 間違いだったと認めたあとで、返金の結果が届く前か、返金が失敗したあとに、申し立てに負けた。
    await t.core.requestRefund(early.id, REASON, 'broken');
    await t.core.restoreRefundedShare(early.id, REASON);
    await t.core.requestRefund(late.id, REASON, 'broken');
    await t.refund(late.id, late.amount);
    await t.core.restoreRefundedShare(late.id, REASON);
    await t.risk('payment.refund_failed', late.id, { amount: late.amount });
    for (const { id } of [early, late]) {
      await t.risk('payment.disputed', id);
      await t.risk('payment.dispute_lost', id);
    }
    // 払っていない注文、テスト購入、二重の支払い。
    await t.order(await t.newPlayer(t.game.id), 'stage2');
    await t.pay(paid.id, paid.amount, { paymentId: `second_${paid.id}` });

    for (let i = 0; i < 25; i += 1) await t.buy(jst('2026-02-10'));
    // 少しだけ売ってやめた人には、実費を引いて振り込む。
    const leaver = await t.newGame();
    for (let i = 0; i < 3; i += 1) await t.buy(undefined, leaver.game.id);
    await t.core.setClosed(leaver.developer, true);
    const created = await t.core.settlePayouts(jst('2026-03-31'));
    expect(created.some(({ fee }) => fee > 0)).toBe(true);
    const [payout] = await t.db.query.payouts.findMany({
      where: eq(payouts.developerId, t.developer.developerId),
    });
    if (!payout) throw new Error('振込がありません');
    await t.core.approvePayout(payout.id, REASON);
    await t.payoutEvent({ id: randomUUID(), type: 'payout.failed', payoutId: payout.id });
    await t.core.approvePayout(payout.id, REASON);
    await t.payoutEvent({ id: randomUUID(), type: 'payout.paid', payoutId: payout.id });
    // 銀行から戻されて、もう一度送る。
    await t.payoutEvent({ id: randomUUID(), type: 'payout.failed', payoutId: payout.id });
    await t.core.approvePayout(payout.id, REASON);
    await t.payoutEvent({ id: randomUUID(), type: 'payout.paid', payoutId: payout.id });
    // 振り込んだあとの返金と、次の振込の下書き。
    const paidOut = await t.db.query.orders.findFirst({ where: eq(orders.id, won.id) });
    if (paidOut) await t.refund(paidOut.id, paidOut.amount);
    for (let i = 0; i < 25; i += 1) await t.buy(jst('2026-03-10'));
    await t.core.settlePayouts(jst('2026-04-30'));
    Object.assign(seen, {
      paid: paid.id,
      refunded: refunded.id,
      broken: broken.id,
      payout: payout.id,
    });
    t.alerts.length = 0;
  }, 60_000);

  afterAll(() => t.close());

  test('TC-64-01: 売り買い、返金、申し立て、返金の失敗、取り分の戻し、振込のあとでは、何も知らせない', async () => {
    expect(await t.db.$count(payouts, eq(payouts.developerId, t.developer.developerId))).toBe(2);
    expect(await t.core.auditLedger()).toEqual([]);
    expect(t.alerts).toEqual([]);
  });

  /** 合わないものとして出た番号。知らせにも、同じ番号が入っている。 */
  const found = async () => {
    t.alerts.length = 0;
    const gaps = await t.core.auditLedger();
    const [alert] = t.alerts;
    const told = alert?.kind === 'ledger_mismatch' ? [alert.orders, alert.payouts] : [];
    expect(told.flatMap(({ ids }) => ids)).toEqual(gaps.map(({ id }) => id));
    return gaps.map(({ id }) => id);
  };
  const idOf = (name: string) => seen[name] ?? '';

  test.each([
    ['売れた注文の、受け取った額', 'paid', 'provider:%'],
    ['返金した注文の、返した額', 'refunded', 'provider:%'],
    ['振込の、開発者の分', 'payout', 'developer:%'],
  ] as const)('TC-64-02: %s を1円ずらすと、どれか分かる知らせが届く', async (_, name, account) => {
    const restore = await t.bend(idOf(name), account, 1);
    expect(await found()).toContain(idOf(name));
    await restore();
    expect(await found()).toEqual([]);
  });

  // 合計は 0 のままなので、データベースは断らない。
  test.each([
    ['受け取った額', 'paid', 'sale', 'provider:fake', 'service:revenue'],
    ['受け取った会社', 'paid', 'sale', 'provider:fake', 'provider:stripe'],
    ['ゲームの分', 'paid', 'sale', 'game:MINE:unallocated', 'game:OTHER:unallocated'],
    ['返した額', 'refunded', 'refund', 'provider:fake', 'service:mistakes'],
    ['手数料を持つゲーム', 'broken', 'sale', 'game:MINE:refund-fees', 'game:OTHER:refund-fees'],
    ['要らない手数料', 'paid', 'sale', 'game:MINE:refund-fees', 'service:refund-fees'],
    ['開発者の分', 'payout', 'settlement', 'developer:MINE:payable', 'service:revenue'],
    ['引いたゲーム', 'payout', 'settlement', 'game:MINE:unallocated', 'game:OTHER:unallocated'],
    ['サービスの分', 'payout', 'settlement', 'game:MINE:unallocated', 'service:revenue'],
    ['引いた実費', 'payout', 'settlement', 'service:payout-fees', 'service:revenue'],
    ['振り込んだ会社', 'payout', 'payout', 'payout-provider:fake', 'payout-provider:stripe'],
  ] as const)(
    'TC-64-03: 合計が0のまま、%s だけがほかの口座に入っても見つかる',
    async (_, name, kind, from, to) => {
      const fill = (account: string) =>
        account
          .replace('developer:MINE', `developer:${t.developer.developerId}`)
          .replace('MINE', t.game.id)
          .replace('OTHER', randomUUID());
      const restore = await t.slip(idOf(name), kind, fill(from), fill(to));
      expect(await found()).toContain(idOf(name));
      await restore();
      expect(await found()).toEqual([]);
    },
  );

  test('TC-64-07: 動かなかった品の手数料が、注文の額を超えても、もらう側になっても見つかる', async () => {
    const mine = `game:${t.game.id}:refund-fees`;
    for (const [from, to] of [
      ['service:refund-fees', mine],
      [mine, 'service:refund-fees'],
    ] as const) {
      const restore = await t.slip(idOf('broken'), 'sale', from, to, 300);
      expect(await found()).toContain(idOf('broken'));
      await restore();
      expect(await found()).toEqual([]);
    }
  });

  test.each([
    ['額', { gross: 1_000_000 }],
    ['実費', { fee: 1 }],
    ['手数料', { refundFees: 1 }],
    ['振り込む額', { amount: 1 }],
    ['状態', { status: 'approved' }],
    ['会社', { provider: 'stripe' }],
  ] as const)('TC-64-04: 振込の控えの%sだけが違っても見つかる', async (_, change) => {
    const mine = eq(payouts.id, idOf('payout'));
    const before = await t.db.query.payouts.findFirst({ where: mine });
    if (!before) throw new Error('振込がありません');
    await t.unguarded((tx) => tx.update(payouts).set(change).where(mine));
    expect(await found()).toEqual([idOf('payout')]);
    await t.db.update(payouts).set(before).where(mine);
    expect(await found()).toEqual([]);
  });

  test('TC-64-05: ほかの開発者への振込になっていたり、注文の状態だけが違ったりしても見つかる', async () => {
    const mine = eq(payouts.id, idOf('payout'));
    const { developer } = await t.newGame();
    const swap = async (from: string, to: string) => {
      await t.unguarded(async (tx) => {
        await tx.update(payouts).set({ developerId: to }).where(mine);
        await tx
          .update(ledgerEntries)
          .set({ account: `developer:${to}:payable` })
          .where(eq(ledgerEntries.account, `developer:${from}:payable`));
      });
    };
    await swap(t.developer.developerId, developer.developerId);
    expect(await found()).toContain(idOf('payout'));
    await swap(developer.developerId, t.developer.developerId);

    const order = eq(orders.id, idOf('paid'));
    await t.db.update(orders).set({ status: 'refunded', refundedAt: new Date() }).where(order);
    expect(await found()).toEqual([idOf('paid')]);
    await t.db.update(orders).set({ status: 'paid', refundedAt: null }).where(order);
    // テスト購入では、お金が動かないので、台帳に何もないはず。
    const before = await t.db.query.orders.findFirst({ where: order });
    if (!before) throw new Error('注文がありません');
    const test = { isTest: true, provider: null, providerReference: null, paymentId: null };
    await t.db.update(orders).set(test).where(order);
    expect(await found()).toEqual([idOf('paid')]);
    await t.db.update(orders).set(before).where(order);
    expect(await found()).toEqual([]);
  });

  test('TC-64-06: 売上の取引が消えても、注文の番号が分かる', async () => {
    const sale = and(
      eq(ledgerTransactions.orderId, idOf('refunded')),
      eq(ledgerTransactions.kind, 'sale'),
    );
    await t.unguarded((tx) =>
      tx.update(ledgerTransactions).set({ kind: 'refund_fee' }).where(sale),
    );
    expect(await found()).toEqual([idOf('refunded')]);
    await t.unguarded((tx) =>
      tx
        .update(ledgerTransactions)
        .set({ kind: 'sale' })
        .where(
          and(
            eq(ledgerTransactions.orderId, idOf('refunded')),
            eq(ledgerTransactions.kind, 'refund_fee'),
          ),
        ),
    );
    expect(await found()).toEqual([]);
  });
});

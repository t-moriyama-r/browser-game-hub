/** 済んだはずの返金が、買った人に届かなかったとき。お金も品も宙に浮かせず、もう一度返せるようにする。 */
import { and, eq, ne, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import type { OperatorAlert } from '@game-api/core';
import { schema } from '@game-api/db';
import { by, payoutRules, temporaryHarness } from './support/harness.ts';

const { ledgerEntries, ledgerTransactions, mails, orders } = schema;
const MINUTE = 60_000;
const applied = { status: 'applied' };

async function setup(options = {}) {
  const alerts: OperatorAlert[] = [];
  const t = await temporaryHarness({
    onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
    ...options,
  });
  const start = Date.now();
  const at = (minute: number) => new Date(start + minute * MINUTE);
  const { developer, game } = await t.newGame();
  const player = await t.newPlayer(game.id);
  const fail = (id: string, minute?: number, amount = 300) =>
    t.risk('payment.refund_failed', id, {
      amount,
      ...(minute === undefined ? {} : { occurredAt: at(minute) }),
    });
  const refund = (id: string, minute?: number, amount = 300) =>
    t.refund(id, amount, minute === undefined ? {} : { occurredAt: at(minute) });
  const find = (id: string) => t.db.query.orders.findFirst({ where: eq(orders.id, id) });
  /** 売上のほかの、口座ごとの合計。 */
  const moved = async (id: string) =>
    Object.fromEntries(
      (
        await t.db
          .select({
            account: ledgerEntries.account,
            amount: sql`sum(${ledgerEntries.amount})`.mapWith(Number),
          })
          .from(ledgerEntries)
          .innerJoin(ledgerTransactions, eq(ledgerTransactions.id, ledgerEntries.transactionId))
          .where(and(eq(ledgerTransactions.orderId, id), ne(ledgerTransactions.kind, 'sale')))
          .groupBy(ledgerEntries.account)
      ).map(({ account, amount }) => [account.replace(game.id, 'g'), 0 + amount]),
    );
  const todos = async (order: string) =>
    (await t.core.listTodos()).filter((todo) =>
      [todo.id, 'orderId' in todo ? todo.orderId : null].includes(order),
    );
  return { ...t, alerts, developer, game, player, at, fail, refund, find, moved, todos };
}

describe('返金が後から失敗したとき', () => {
  test('TC-40-01: 品と台帳が返金の前に戻り、運営に知らせが届き、もう一度返金できる', async () => {
    const t = await setup();
    const { id } = await t.buy(t.player, 'stage2');
    await t.core.requestRefund(id, by());
    await t.refund(id, 0);
    expect(await t.quantities(t.player.id)).toEqual({});

    expect(await t.fail(id, 1)).toEqual(applied);
    expect(await t.quantities(t.player.id)).toEqual({ stage2: 1 });
    expect(await t.find(id)).toMatchObject({
      ...{ status: 'paid', refundedAt: null, refundRequestedAt: null },
    });
    expect(await t.moved(id)).toEqual({ 'provider:fake': 0, 'game:g:unallocated': 0 });
    expect(t.alerts).toEqual([{ kind: 'payment_review', reason: 'refund_failed', orderId: id }]);
    expect(await t.todos(id)).toMatchObject([{ kind: 'order', id, reason: 'refund_failed' }]);

    // すぐに頼み直せて、済めば品が消え、台帳も返金の1回分になる。
    await t.core.requestRefund(id, by());
    expect(t.provider.refundRequests).toHaveLength(2);
    expect(await t.refund(id, 2)).toEqual(applied);
    expect(await t.quantities(t.player.id)).toEqual({});
    expect(await t.moved(id)).toEqual({ 'provider:fake': -300, 'game:g:unallocated': 300 });
    expect(await t.todos(id)).toEqual([]);
    const sent = (await t.db.select().from(mails)).filter(({ letter }) => letter.kind === 'refund');
    expect(sent).toHaveLength(2);

    // 何度失敗しても、同じように戻る。同じ通知の重なりは、1回だけ。
    expect(await t.fail(id, 3)).toEqual(applied);
    expect(await t.moved(id)).toEqual({ 'provider:fake': 0, 'game:g:unallocated': 0 });
    expect(await t.quantities(t.player.id)).toEqual({ stage2: 1 });
  });

  test('TC-40-02: 通知の順番が入れ替わっても、最後に起きたほうの状態になる', async () => {
    const t = await setup();
    // 失敗が、済んだ知らせより先に届く。
    const first = await t.buy(t.player, 'stage2');
    await t.core.requestRefund(first.id, by());
    expect(await t.fail(first.id, 1)).toEqual(applied);
    expect(await t.find(first.id)).toMatchObject({ refundRequestedAt: null });
    expect(await t.refund(first.id, 0)).toEqual({ status: 'ignored', reason: 'refund_failed' });
    expect(await t.quantities(t.player.id)).toEqual({ stage2: 1 });
    expect(await t.refund(first.id, 2)).toEqual(applied);
    // やり直しが済んだあとで、前の失敗が届く。
    expect(await t.fail(first.id, 1)).toEqual({ status: 'ignored', reason: 'refunded_again' });
    expect(await t.quantities(t.player.id)).toEqual({});

    // 2回目が済んだ知らせのほうが先に着いて、数えていなくても同じ。
    const second = await t.buy(t.player, 'stage2');
    await t.refund(second.id, 0);
    expect(await t.refund(second.id, 2)).toMatchObject({ reason: 'already_refunded' });
    expect(await t.fail(second.id, 1)).toMatchObject({ reason: 'refunded_again' });
    expect(await t.quantities(t.player.id)).toEqual({});

    // 額の合わない返金は、やり直しとは数えない。
    const odd = await t.buy(await t.newPlayer(t.game.id), 'stage2');
    await t.refund(odd.id, 0);
    expect(await t.refund(odd.id, 2, 100)).toMatchObject({ reason: 'amount_mismatch' });
    expect(await t.fail(odd.id, 1)).toEqual(applied);

    // どちらも、支払いの通知より先に届く。
    const { id } = await t.order(t.player, 'stage2');
    await t.core.startCheckout(t.player.userId, id);
    expect(await t.refund(id, 0)).toEqual({ status: 'deferred' });
    expect(await t.fail(id, 1)).toMatchObject({ reason: 'unknown_payment' });
    await t.pay(id, 300);
    expect(await t.find(id)).toMatchObject({ status: 'paid', reviewReason: 'refund_failed' });
    expect(await t.moved(id)).toEqual({ 'provider:fake': 0, 'game:g:unallocated': 0 });
  });

  test('TC-40-03: 一部だけの失敗と、申し立てに負けた分は、戻さない', async () => {
    const t = await setup();
    const part = await t.buy(t.player, 'stage2');
    await t.refund(part.id, 0);
    expect(await t.fail(part.id, 1, 100)).toEqual({
      ...{ status: 'needs_review', reason: 'refund_failed_partly' },
    });
    expect(await t.find(part.id)).toMatchObject({ status: 'refunded' });
    expect(await t.todos(part.id)).toMatchObject([
      { kind: 'payment', reason: 'refund_failed_partly', amount: 100, orderId: part.id },
    ]);

    const lost = await t.buy(await t.newPlayer(t.game.id), 'stage2');
    await t.risk('payment.disputed', lost.id);
    await t.risk('payment.dispute_lost', lost.id);
    expect(await t.fail(lost.id, 1)).toMatchObject({ reason: 'already_refunded' });
    expect(await t.find(lost.id)).toMatchObject({ status: 'refunded' });
    expect(await t.moved(lost.id)).toEqual({ 'provider:fake': -300, 'game:g:unallocated': 300 });

    // 申し立ての最中なら、品は止めたまま、返金を頼んだ印だけを外す。
    const open = await t.buy(await t.newPlayer(t.game.id), 'stage2');
    await t.core.requestRefund(open.id, by());
    await t.risk('payment.disputed', open.id);
    expect(await t.fail(open.id, 1)).toEqual(applied);
    expect(await t.find(open.id)).toMatchObject({ status: 'disputed', refundRequestedAt: null });
    await t.risk('payment.dispute_won', open.id);
    expect(await t.todos(open.id)).toMatchObject([{ kind: 'order', reason: 'refund_failed' }]);
  });

  test('TC-40-09: 返金のあとに申し立てられ、負けたあとで失敗が届いても、二重には戻さない', async () => {
    const t = await setup();
    const { id } = await t.buy(t.player, 'stage2');
    await t.refund(id, 0);
    await t.risk('payment.disputed', id, { disputeId: `dp_${id}` });
    await t.risk('payment.dispute_lost', id, { disputeId: `dp_${id}` });
    expect(await t.fail(id, 1)).toEqual({ status: 'ignored', reason: 'already_refunded' });
    expect(await t.find(id)).toMatchObject({ status: 'refunded' });
    expect(await t.moved(id)).toEqual({ 'provider:fake': -300, 'game:g:unallocated': 300 });
  });

  test.each([
    ['返金が済む前', false, 'won'],
    ['返金が済む前', false, 'lost'],
    ['返金が済んだあと', true, 'won'],
    ['返金が済んだあと', true, 'lost'],
  ] as const)(
    'TC-40-10: %sに申し立てられて失敗したら、結果が出るまで品を止める(%s、%s)',
    async (_, isRefundedFirst, result) => {
      const t = await setup();
      const { id } = await t.buy(t.player, 'stage2');
      const dispute = { disputeId: `dp_${id}` };
      const steps = [() => t.refund(id, 0), () => t.risk('payment.disputed', id, dispute)];
      for (const step of isRefundedFirst ? steps : steps.toReversed()) await step();
      expect(await t.fail(id, 1)).toEqual(applied);
      expect(await t.find(id)).toMatchObject({ status: 'disputed' });
      expect(await t.quantities(t.player.id)).toEqual({});
      await t.risk(`payment.dispute_${result}`, id, dispute);
      const isWon = result === 'won';
      expect(await t.find(id)).toMatchObject({ status: isWon ? 'paid' : 'refunded' });
      expect(await t.quantities(t.player.id)).toEqual(isWon ? { stage2: 1 } : {});
      const sum = isWon ? 0 : 300;
      expect(await t.moved(id)).toEqual({ 'provider:fake': 0 - sum, 'game:g:unallocated': sum });
    },
  );

  test('TC-40-11: 申し立てに勝ったあとの失敗では、前に止めた品も使えるように戻す', async () => {
    const t = await setup();
    const { id } = await t.buy(t.player, 'stage2');
    await t.risk('payment.disputed', id, { disputeId: `dp_${id}` });
    await t.refund(id, 0);
    await t.risk('payment.dispute_won', id, { disputeId: `dp_${id}` });
    expect(await t.fail(id, 1)).toEqual(applied);
    expect(await t.find(id)).toMatchObject({ status: 'paid' });
    expect(await t.quantities(t.player.id)).toEqual({ stage2: 1 });
  });

  test('TC-40-14: 勝ちの通知が、申し立ての通知より先に届いていても、失敗で戻した品は止まったままにならない', async () => {
    const t = await setup();
    const { id } = await t.buy(t.player, 'stage2');
    const dispute = { disputeId: `dp_${id}` };
    await t.refund(id, 0);
    await t.risk('payment.dispute_won', id, dispute);
    await t.fail(id, 1);
    await t.risk('payment.disputed', id, dispute);
    expect(await t.find(id)).toMatchObject({ status: 'paid' });
    expect(await t.quantities(t.player.id)).toEqual({ stage2: 1 });
  });

  test('TC-40-12: 二重の支払いの返金が届かなければ、元の注文の番号を付けて、もう一度出す', async () => {
    const t = await setup();
    const { id } = await t.buy(t.player, 'stage2');
    const paymentId = `pay_second_${id}`;
    await t.pay(id, 300, { paymentId });
    const refunded = (minute: number) =>
      t.core.handleWebhook(
        'fake',
        t.webhook('payment.refunded', id, 300, { paymentId, occurredAt: t.at(minute) }),
      );
    expect(await refunded(0)).toMatchObject({ reason: 'second_payment_refunded' });
    expect(await t.todos(id)).toEqual([]);
    const failed = (minute: number) => t.fail(`second_${id}`, minute);
    const review = { status: 'needs_review', reason: 'second_refund_failed' };
    expect(await failed(1)).toEqual(review);
    expect(await t.todos(id)).toMatchObject([{ reason: 'second_refund_failed', orderId: id }]);
    expect(t.alerts.at(-1)).toMatchObject({ reason: 'second_refund_failed', orderId: id });
    // 失敗より前の返金の通知では片付かず、やり直した分で片付く。
    expect(await refunded(0)).toEqual({ status: 'ignored', reason: 'refund_failed' });
    expect(await t.todos(id)).toHaveLength(1);
    await refunded(2);
    expect(await t.todos(id)).toEqual([]);
    expect(await failed(1)).toMatchObject({ reason: 'refunded_again' });
    expect(await t.quantities(t.player.id)).toEqual({ stage2: 1 });
  });

  test('TC-40-13: 1人の精算でつまずいても、ほかの開発者の分は進み、運営に知らせる', async () => {
    const t = await setup();
    const paidAt = new Date('2026-01-10T12:00:00+09:00');
    const products = { big: { name: '高い品', price: 10_000 }, odd: { name: 'x', price: 10_001 } };
    const made = await Promise.all([1, 2, 3].map(() => t.newGame({ products })));
    const inOrder = made.toSorted((a, b) =>
      a.developer.developerId < b.developer.developerId ? -1 : 1,
    );
    // 精算の順番で、まん中の人だけがつまずくようにする。
    for (const [i, { game }] of inOrder.entries()) {
      const { id } = await t.buy(await t.newPlayer(game.id), i === 1 ? 'odd' : 'big');
      await t.db.update(orders).set({ paidAt }).where(eq(orders.id, id));
    }
    const [first, stuck, last] = inOrder.map(({ developer }) => developer.developerId);
    await t.db.execute(sql`create function refuse() returns trigger language plpgsql as
      $$ begin raise exception 'refused'; end $$`);
    await t.db.execute(sql`create trigger refuse before insert on payouts
      for each row when (new.gross = 10001) execute function refuse()`);
    try {
      const settled = await t.core.settlePayouts(new Date('2026-02-28T12:00:00+09:00'));
      const ids = settled.map(({ developerId }) => developerId);
      expect(ids.filter((id) => [first, stuck, last].includes(id))).toEqual([first, last]);
    } finally {
      await t.db.execute(sql`drop function refuse cascade`);
    }
    expect(t.alerts).toEqual([{ kind: 'settlement_failed', developerId: stuck, reason: 'P0001' }]);
  });

  test('TC-40-04: 人が決めるまで振り込まず、返金しないと決めたら次の振込に入る', async () => {
    const cost = { fixed: 450, percent: 0.25 };
    const terms = { JP: { minimum: 100, cost }, other: { minimum: 100, cost } };
    const t = await setup({ payoutRules: { ...payoutRules, terms } });
    const { id } = await t.buy(t.player, 'stage2');
    const paidAt = new Date('2026-01-10T12:00:00+09:00');
    await t.db.update(orders).set({ paidAt }).where(eq(orders.id, id));
    await t.refund(id, 0);
    await t.fail(id, 1);
    const settle = async () =>
      (await t.core.settlePayouts(new Date('2026-02-28T12:00:00+09:00'))).filter(
        ({ developerId }) => developerId === t.developer.developerId,
      );
    expect(await settle()).toEqual([]);
    await t.core.markOrderReviewed(id, by('ほかの方法で返した'));
    expect(await settle()).toMatchObject([{ gross: 300 }]);
  });
});

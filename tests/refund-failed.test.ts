/** 済んだはずの返金が買った人に届かなかったとき。お金も品も宙に浮かせず、もう一度返せるようにする。 */
import { and, eq, ne, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import type { Mailer, OperatorAlert } from '@game-api/core';
import { schema } from '@game-api/db';
import { by, payoutRules, temporaryHarness } from './support/harness.ts';
import { notify } from './support/notify.ts';

const {
  auditLogs,
  itemReports,
  ledgerEntries,
  ledgerTransactions,
  mails,
  orders,
  productVersions,
} = schema;
const MINUTE = 60_000;
const applied = { status: 'applied' };

async function setup(options = {}) {
  const alerts: OperatorAlert[] = [];
  const sent: Parameters<Mailer['send']>[0][] = [];
  const t = await temporaryHarness({
    onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
    mailer: { send: (mail) => Promise.resolve(void sent.push(mail)) },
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
  /** 買った品の、返金が届かなかったところまで。 */
  const returned = async (player = t.newPlayer(game.id)) => {
    const order = await t.buy(await player, 'stage2');
    await t.core.requestRefund(order.id, by());
    await refund(order.id, 0);
    expect(await fail(order.id, 1)).toEqual(applied);
    return order;
  };
  /** 「使えない」と知らせて、自動の返金を頼んでいる途中。 */
  const reportOf = async (orderId: string) => {
    const [bought] = await t.db
      .select({ productId: productVersions.productId, userId: orders.userId })
      .from(orders)
      .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
      .where(eq(orders.id, orderId));
    if (!bought) throw new Error('注文がありません');
    const report = { orderId, ...bought, symptom: 'missing' as const, automatic: true };
    await t.db.insert(itemReports).values({ ...report, status: 'refunded' });
  };
  /** 送り待ちのメールを届け、この注文の分だけを返す。 */
  const letters = async (id: string) => {
    await t.core.deliverMails();
    return sent.filter(({ text }) => text.includes(id));
  };
  return {
    ...t,
    returned,
    reportOf,
    letters,
    alerts,
    developer,
    game,
    player,
    at,
    fail,
    refund,
    find,
    moved,
    todos,
  };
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
      notify(
        t.core,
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
    await t.ownerDb.execute(sql`create function refuse() returns trigger language plpgsql as
      $$ begin raise exception 'refused'; end $$`);
    await t.ownerDb.execute(sql`create trigger refuse before insert on payouts
      for each row when (new.gross = 10001) execute function refuse()`);
    try {
      const settled = await t.core.settlePayouts(new Date('2026-02-28T12:00:00+09:00'));
      const ids = settled.map(({ developerId }) => developerId);
      expect(ids.filter((id) => [first, stuck, last].includes(id))).toEqual([first, last]);
    } finally {
      await t.ownerDb.execute(sql`drop function refuse cascade`);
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

describe('ほかの方法で返したとき', () => {
  const { operatorId } = by();
  const elsewhere = { 'game:g:unallocated': 300, 'service:other-refunds': -300 };

  test('TC-57-01: 品が消え、取り分から引かれ、台帳は合わせて0のままで、誰がどう返したかが残る', async () => {
    const t = await setup();
    const { id } = await t.returned(Promise.resolve(t.player));
    const view = async () => (await t.core.findOrders(id))[0];
    expect(await view()).toMatchObject({ canRefundOtherwise: true, refundMethod: null });
    await t.core.recordOtherRefund(id, 'bank_transfer', by());

    expect(await t.quantities(t.player.id)).toEqual({});
    // 決済会社には、受け取ったお金が残っている。
    expect(await t.moved(id)).toEqual({ ...elsewhere, 'provider:fake': 0 });
    expect(await t.core.auditLedger()).toEqual([]);
    expect(await view()).toMatchObject({
      ...{ status: 'refunded', refund: null },
      ...{ canRefundOtherwise: false, refundMethod: 'bank_transfer' },
    });
    expect(await t.todos(id)).toEqual([]);
    const logs = await t.db.query.auditLogs.findMany({
      where: and(eq(auditLogs.subjectId, id), eq(auditLogs.action, 'order.refunded_otherwise')),
    });
    expect(logs).toMatchObject([
      { actor: `operator:${operatorId}`, detail: { amount: 300, method: 'bank_transfer' } },
    ]);
    const mail = (await t.letters(id)).at(-1);
    expect(mail?.subject).toContain('返金のお知らせ');
    expect(mail?.text).toContain('カードに返金できなかったため、銀行振込で返金しました。');
    expect(mail?.text).not.toContain('カードの明細に表示される');
  });

  test('TC-57-02: 振り込んだあとなら、次の売上から引く', async () => {
    const cost = { fixed: 450, percent: 0.25 };
    const terms = { JP: { minimum: 100, cost }, other: { minimum: 100, cost } };
    const t = await setup({ payoutRules: { ...payoutRules, terms } });
    const sell = async (month: string) => {
      const order = await t.buy(await t.newPlayer(t.game.id), 'stage2');
      const paidAt = new Date(`2026-${month}-10T12:00:00+09:00`);
      await t.db.update(orders).set({ paidAt }).where(eq(orders.id, order.id));
      return order;
    };
    const settle = async (day: string) =>
      (await t.core.settlePayouts(new Date(`2026-${day}T12:00:00+09:00`))).filter(
        ({ developerId }) => developerId === t.developer.developerId,
      );
    const { id } = await sell('01');
    expect(await settle('02-28')).toMatchObject([{ gross: 300 }]);
    await t.refund(id, 0);
    await t.fail(id, 1);
    await t.core.recordOtherRefund(id, 'other', by());
    for (let i = 0; i < 3; i += 1) await sell('02');
    expect(await settle('03-31')).toMatchObject([{ gross: 600 }]);
    expect(await t.core.auditLedger()).toEqual([]);
  });

  test('TC-57-03: 動かなかった品なら手数料も引き、間違いだったなら取り分を残す', async () => {
    const t = await setup({ payoutRules: { ...payoutRules, paymentFeePercent: 3.6 } });
    const fee = { 'game:g:refund-fees': 11, 'service:refund-fees': -11 };
    const restored = {
      ...{ 'game:g:unallocated': 0, 'service:other-refunds': -300, 'service:mistakes': 300 },
      ...{ 'provider:fake': 0, 'game:g:refund-fees': 0, 'service:refund-fees': 0 },
    };
    const broken = async () => {
      const { id } = await t.buy(await t.newPlayer(t.game.id), 'stage2');
      await t.core.requestRefund(id, by(), 'broken');
      await t.refund(id, 0);
      await t.fail(id, 1);
      return id;
    };
    const after = await broken();
    await t.core.recordOtherRefund(after, 'registered_mail', by());
    expect(await t.moved(after)).toEqual({ ...elsewhere, ...fee, 'provider:fake': 0 });
    expect(await t.core.auditLedger()).toEqual([]);
    await t.core.restoreRefundedShare(after, by());
    expect(await t.moved(after)).toEqual(restored);

    const before = await broken();
    await t.core.restoreRefundedShare(before, by());
    await t.core.recordOtherRefund(before, 'registered_mail', by());
    expect(await t.moved(before)).toEqual(restored);
    expect(await t.core.auditLedger()).toEqual([]);
  });

  test('TC-57-04: 決済会社に頼んでいない、結果を待っている、申し立ての途中、返金済み、テスト購入の注文には記録できない', async () => {
    const t = await setup();
    const record = (id: string) => t.core.recordOtherRefund(id, 'bank_transfer', by());
    const refused = async (id: string) => {
      const before = await t.find(id);
      expect((await t.core.findOrders(id))[0]).toMatchObject({ canRefundOtherwise: false });
      await expect(record(id)).rejects.toMatchObject({ code: 'conflict' });
      expect(await t.find(id)).toEqual(before);
    };
    const buy = async () => (await t.buy(await t.newPlayer(t.game.id), 'stage2')).id;
    await refused(await buy());

    const waiting = await buy();
    await t.core.requestRefund(waiting, by());
    await refused(waiting);
    // 結果が遅れていても、済んでいるかもしれない。
    const long = new Date(Date.now() - 60 * MINUTE);
    await t.db.update(orders).set({ refundRequestedAt: long }).where(eq(orders.id, waiting));
    await refused(waiting);
    await t.refund(waiting, 0);
    await refused(waiting);

    const disputed = await t.returned();
    await t.risk('payment.disputed', disputed.id);
    await refused(disputed.id);

    // テスト購入では、お金が動いていない。
    const practice = await buy();
    const real = await t.find(practice);
    const isTest = { isTest: true, provider: null, providerReference: null, paymentId: null };
    const asked = { ...isTest, refundCause: 'operator' as const };
    await t.db.update(orders).set(asked).where(eq(orders.id, practice));
    await refused(practice);
    if (real) await t.db.update(orders).set(real).where(eq(orders.id, practice));
    await expect(record('00000000-0000-4000-8000-000000000001')).rejects.toMatchObject({
      code: 'not_found',
    });

    // 「使えない」からの自動の返金を、まだ頼み直している。
    const { id: retried } = await t.returned();
    await t.reportOf(retried);
    await refused(retried);
    await t.db
      .update(itemReports)
      .set({ status: 'person' })
      .where(eq(itemReports.orderId, retried));
    await record(retried);
    await expect(record(retried)).rejects.toThrow('すでに返金が済んでいます');

    // 頼めなかっただけのときも、ほかの方法で返せる。2人が同時に押しても1回になる。
    const down = await buy();
    t.provider.refund = () => Promise.reject(new Error('down'));
    await expect(t.core.requestRefund(down, by())).rejects.toThrow('down');
    const pressed = await Promise.allSettled([record(down), record(down)]);
    expect(pressed.map(({ status }) => status).toSorted()).toEqual(['fulfilled', 'rejected']);
    expect(await t.moved(down)).toEqual(elsewhere);
  });

  test('TC-57-05: 記録したあとで決済会社からもお金が戻ったら、人が見る。遅れて届いた失敗では戻さない', async () => {
    const t = await setup();
    const review = { status: 'needs_review', reason: 'returned_twice' };
    const twice = await t.returned();
    await t.core.recordOtherRefund(twice.id, 'bank_transfer', by());
    // 前に失敗した返金の知らせが遅れて届いても、二重とは数えない。
    expect(await t.refund(twice.id, 0)).toEqual({ status: 'ignored', reason: 'refund_failed' });
    expect(await t.refund(twice.id, 2)).toEqual(review);
    expect(await t.todos(twice.id)).toMatchObject([{ kind: 'payment', reason: 'returned_twice' }]);
    expect(t.alerts.at(-1)).toEqual({
      ...{ kind: 'payment_review', reason: 'returned_twice', orderId: twice.id },
    });

    // その返金も届かなければ、二重にはなっていない。失敗が先に届いても同じ。
    await t.fail(twice.id, 3);
    expect(await t.todos(twice.id)).toEqual([]);
    expect(await t.refund(twice.id, 2)).toEqual({ status: 'ignored', reason: 'refund_failed' });

    const lost = await t.returned();
    await t.core.recordOtherRefund(lost.id, 'bank_transfer', by());
    await t.risk('payment.disputed', lost.id);
    const settled = { occurredAt: t.at(2) };
    expect(await t.risk('payment.dispute_lost', lost.id, settled)).toEqual(review);

    // 申し立てで戻ったお金と、一部だけの失敗では、二重のままなので残す。
    await t.fail(lost.id, 5);
    expect(await t.todos(lost.id)).toMatchObject([
      { reason: 'disputed_after_refund' },
      { reason: 'returned_twice' },
    ]);
    const part = await t.returned();
    await t.core.recordOtherRefund(part.id, 'bank_transfer', by());
    await t.refund(part.id, 2);
    expect(await t.fail(part.id, 3, 100)).toEqual({
      ...{ status: 'ignored', reason: 'partly_refunded_otherwise' },
    });
    expect(await t.todos(part.id)).toMatchObject([{ reason: 'returned_twice' }]);

    const late = await t.returned();
    await t.core.recordOtherRefund(late.id, 'bank_transfer', by());
    expect(await t.fail(`${late.id}`, 3)).toEqual({
      ...{ status: 'ignored', reason: 'refunded_otherwise' },
    });
    for (const { id } of [twice, lost, late]) {
      expect(await t.find(id)).toMatchObject({ status: 'refunded' });
      expect(await t.moved(id)).toEqual({ ...elsewhere, 'provider:fake': 0 });
    }
    expect(await t.core.auditLedger()).toEqual([]);
  });

  test('TC-57-06: 返金が届かなかったことを、返金したと知らせた人にだけ、失敗のたびに1通知らせる', async () => {
    const t = await setup();
    const { id } = await t.returned();
    await t.fail(id, 1);
    const failures = async (order: string) =>
      (await t.letters(order)).filter(({ subject }) => subject.includes('返金が届きませんでした'));
    const [mail, ...more] = await failures(id);
    expect(more).toEqual([]);
    expect(mail?.text).toContain('300円');
    expect(mail?.text).toContain('いまは、商品を前と同じように使えます。');
    await t.refund(id, 2);
    await t.fail(id, 3);
    expect(await failures(id)).toHaveLength(2);

    // 申し立てが続いていれば、品は止まっている。
    const open = await t.buy(await t.newPlayer(t.game.id), 'stage2');
    await t.refund(open.id, 0);
    await t.risk('payment.disputed', open.id, { disputeId: `dp_${open.id}` });
    await t.fail(open.id, 1);
    const [held] = await failures(open.id);
    expect(held?.text).toContain('もう一度お知らせします');
    expect(held?.text).not.toContain('前と同じように使えます');

    // 動かないと認めた品を、使えるとは書かない。
    const broken = await t.buy(await t.newPlayer(t.game.id), 'stage2');
    await t.core.requestRefund(broken.id, by(), 'broken');
    await t.refund(broken.id, 0);
    await t.fail(broken.id, 1);
    expect((await failures(broken.id))[0]?.text).not.toContain('前と同じように使えます');

    const unknown = await t.buy(await t.newPlayer(t.game.id), 'stage2');
    await t.core.requestRefund(unknown.id, by());
    await t.fail(unknown.id, 1);
    expect(await failures(unknown.id)).toEqual([]);
  });

  test('TC-57-09: 頼み直したあとで前の失敗が届いても、いまの依頼の結果を待ち続ける', async () => {
    const t = await setup();
    const { id } = await t.buy(t.player, 'stage2');
    await t.core.requestRefund(id, by());
    const late = new Date(Date.now() - 60 * MINUTE);
    await t.db.update(orders).set({ refundRequestedAt: late }).where(eq(orders.id, id));
    await t.core.requestRefund(id, by());
    expect(await t.fail(id, -30)).toEqual(applied);
    expect((await t.core.findOrders(id))[0]).toMatchObject({
      ...{ refund: 'waiting', canRefundOtherwise: false },
    });
    await t.refund(id, 1);
    expect(await t.find(id)).toMatchObject({ status: 'refunded', refundMethod: null });

    // 「使えない」からの自動の返金でも同じで、知らせは人に回る。
    const automatic = await t.buy(await t.newPlayer(t.game.id), 'stage2');
    await t.reportOf(automatic.id);
    await t.core.requestRefund(automatic.id, by());
    expect(await t.fail(automatic.id, -30)).toEqual(applied);
    expect((await t.core.findOrders(automatic.id))[0]).toMatchObject({ refund: 'waiting' });
    const mine = eq(itemReports.orderId, automatic.id);
    expect(await t.db.query.itemReports.findFirst({ where: mine })).toMatchObject({
      ...{ status: 'person', cause: 'refund_returned' },
    });

    // 時計が少しずれているか、頼んですぐに失敗したときは、いまの依頼の失敗とみる。
    const quick = await t.buy(await t.newPlayer(t.game.id), 'stage2');
    await t.core.requestRefund(quick.id, by());
    expect(await t.fail(quick.id, -0.5)).toEqual(applied);
    expect(await t.find(quick.id)).toMatchObject({ refundRequestedAt: null });
  });
});

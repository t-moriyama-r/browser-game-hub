import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { schema, type OperatorAlert } from '@game-api/db';
import { by, temporaryHarness, useHarness } from './support/harness.ts';
import { notify } from './support/notify.ts';

const alerts: OperatorAlert[] = [];
const h = await useHarness({
  onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
});

/** 支払いを始めたところまで進めた注文。 */
const started = async (product: string) => {
  const { developer, game } = await h.newGame();
  const player = await h.newPlayer(game.id);
  const order = await h.order(player, product);
  await h.core.startCheckout(player.userId, order.id);
  const status = async () => (await h.core.getOrder(order.id, { playerId: player.id })).status;
  return { developer, game, player, order, status };
};

const ledgerOf = (orderId: string) =>
  h.db
    .select({
      kind: schema.ledgerTransactions.kind,
      account: schema.ledgerEntries.account,
      amount: schema.ledgerEntries.amount,
    })
    .from(schema.ledgerEntries)
    .innerJoin(
      schema.ledgerTransactions,
      eq(schema.ledgerTransactions.id, schema.ledgerEntries.transactionId),
    )
    .where(eq(schema.ledgerTransactions.orderId, orderId))
    .orderBy(schema.ledgerTransactions.kind, schema.ledgerEntries.amount);

const reviewReason = async (orderId: string) =>
  (await h.db.query.orders.findFirst({ where: eq(schema.orders.id, orderId) }))?.reviewReason;

/** 「要対応」のうち、その注文のもの。 */
const doubtsAbout = async (orderId: string) =>
  (await h.core.listTodos()).filter(
    (todo) => todo.id === orderId || ('orderId' in todo && todo.orderId === orderId),
  );
const alertsAbout = (orderId: string) =>
  alerts.flatMap((alert) =>
    alert.kind === 'payment_review' && alert.orderId === orderId ? [alert.reason] : [],
  );

describe('決済の通知', () => {
  test('TC-PAY-01: 支払いが確定して初めてアイテムが付き、台帳に載る', async () => {
    const { game, player, order, status } = await started('stage2');
    expect(await h.quantities(player.id)).toEqual({});
    expect(await h.pay(order.id, 300)).toEqual({ status: 'applied' });
    expect(await status()).toBe('paid');
    expect(await h.quantities(player.id)).toEqual({ stage2: 1 });
    expect(await ledgerOf(order.id)).toEqual([
      { kind: 'sale', account: `game:${game.id}:unallocated`, amount: -300 },
      { kind: 'sale', account: 'provider:fake', amount: 300 },
    ]);
  });

  test('TC-PAY-02: 同じ通知が同時に5回届いても、付与と記録は1回', async () => {
    const { player, order } = await started('potions');
    const event = h.webhook('payment.succeeded', order.id, 100);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => notify(h.core, 'fake', event)),
    );
    expect(results.map((r) => r.status).sort()).toEqual([
      'applied',
      ...Array<string>(4).fill('duplicate'),
    ]);
    expect(await h.quantities(player.id)).toEqual({ potion: 5 });
    expect(await ledgerOf(order.id)).toHaveLength(2);
  });

  test('TC-PAY-03: 番号の違う通知でも、同じ支払いなら1回だけ付く', async () => {
    const { player, order } = await started('potions');
    const results = await Promise.all([h.pay(order.id, 100), h.pay(order.id, 100)]);
    expect(results.map((r) => r.status).sort()).toEqual(['applied', 'ignored']);
    expect(await h.quantities(player.id)).toEqual({ potion: 5 });
  });

  test('TC-PAY-04: 同じ注文に別の支払いが来たら、付けずに確認待ちにする', async () => {
    const { player, order } = await started('potions');
    await h.pay(order.id, 100);
    expect(await h.pay(order.id, 100, { paymentId: 'pay_other' })).toEqual({
      status: 'needs_review',
      reason: 'second_payment',
    });
    expect(await h.quantities(player.id)).toEqual({ potion: 5 });
  });

  test.each([
    ['額が1円少ない', { amount: 299 }],
    ['額が1円多い', { amount: 301 }],
    ['通貨が違う', { currency: 'USD' }],
  ])('TC-PAY-05: %s なら付けない', async (_name, extra) => {
    const { player, order, status } = await started('stage2');
    expect(await h.pay(order.id, 300, extra)).toEqual({
      status: 'needs_review',
      reason: 'amount_mismatch',
    });
    expect(await status()).toBe('created');
    expect(await h.quantities(player.id)).toEqual({});
  });

  test('TC-PAY-06: 知らない注文、支払いを始めていない注文の通知は確認待ちにする', async () => {
    expect(await h.pay(randomUUID(), 10)).toEqual({
      status: 'needs_review',
      reason: 'unknown_order',
    });
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    const order = await h.order(player, 'gacha');
    expect(await h.pay(order.id, 10)).toEqual({
      status: 'needs_review',
      reason: 'provider_mismatch',
    });
    expect(await h.quantities(player.id)).toEqual({});
  });

  test('TC-PAY-07: 失敗の後にやり直して成功すれば付く', async () => {
    const { player, order, status } = await started('stage2');
    const failed = await notify(h.core, 'fake', h.webhook('payment.failed', order.id, 300));
    expect(failed).toEqual({ status: 'ignored', reason: 'payment_failed' });
    expect(await status()).toBe('created');
    await h.pay(order.id, 300);
    expect(await h.quantities(player.id)).toEqual({ stage2: 1 });
  });

  test('TC-PAY-08: 取り消した後に支払いが届いたら、付けたうえで運営に知らせる', async () => {
    const { player, order, status } = await started('stage2');
    await h.core.cancelOrder(player.userId, order.id);
    await h.pay(order.id, 300);
    expect(await status()).toBe('paid');
    expect(await h.quantities(player.id)).toEqual({ stage2: 1 });
    expect(await reviewReason(order.id)).toBe('paid_after_cancel');
  });

  test('TC-33-01: 取り消したあとに払われた注文は、要対応と知らせに出て、返金すると消える', async () => {
    const { player, order } = await started('stage2');
    await h.core.cancelOrder(player.userId, order.id);
    expect(await doubtsAbout(order.id)).toEqual([]);
    await h.pay(order.id, 300);
    expect(await doubtsAbout(order.id)).toMatchObject([
      { kind: 'order', reason: 'paid_after_cancel', amount: 300 },
    ]);
    expect(alertsAbout(order.id)).toEqual(['paid_after_cancel']);
    await h.core.requestRefund(order.id, by());
    await h.refund(order.id, 300);
    expect(await doubtsAbout(order.id)).toEqual([]);
  });

  test('TC-33-02: 取り消して買い直し、前の画面でも払ったら、1件だけが出て、確かめると消える', async () => {
    const { player, order } = await started('stage2');
    await h.core.cancelOrder(player.userId, order.id);
    const second = await h.order(player, 'stage2');
    await h.core.startCheckout(player.userId, second.id);
    await h.pay(second.id, 300);
    expect(await doubtsAbout(second.id)).toEqual([]);
    await h.pay(order.id, 300);
    expect(await doubtsAbout(order.id)).toMatchObject([{ reason: 'paid_after_cancel' }]);
    expect(alertsAbout(second.id)).toEqual([]);
    expect(alertsAbout(order.id)).toEqual(['paid_after_cancel']);

    await h.core.markOrderReviewed(order.id, by());
    expect(await doubtsAbout(order.id)).toEqual([]);
    await expect(h.core.markOrderReviewed(order.id, by())).rejects.toMatchObject({
      code: 'not_found',
    });
    const log = await h.db.query.auditLogs.findFirst({
      where: and(
        eq(schema.auditLogs.subjectId, order.id),
        eq(schema.auditLogs.action, 'order.reviewed'),
      ),
    });
    expect(log?.detail).toMatchObject({ reason: by().reason });
  });

  test('TC-33-03: 1つの注文に2回払われたら、要対応と知らせに1回だけ出て、返すと消える', async () => {
    const { player, order, status } = await started('stage2');
    await h.pay(order.id, 300);
    const again = h.webhook('payment.succeeded', order.id, 300, { paymentId: randomUUID() });
    expect(await notify(h.core, 'fake', again)).toMatchObject({ reason: 'second_payment' });
    expect(await notify(h.core, 'fake', again)).toEqual({ status: 'duplicate' });
    expect(await doubtsAbout(order.id)).toMatchObject([
      { kind: 'payment', reason: 'second_payment', amount: 300 },
    ]);
    expect(alertsAbout(order.id)).toEqual(['second_payment']);
    // 案内のとおりに2回目の分だけを返すと、それだけが片付き、1回目の分と品は残る。
    const { paymentId } = JSON.parse(again.rawBody) as { paymentId: string };
    expect(await h.refund(order.id, 300, { paymentId })).toEqual({
      status: 'ignored',
      reason: 'second_payment_refunded',
    });
    expect(await doubtsAbout(order.id)).toEqual([]);
    expect(alertsAbout(order.id)).toHaveLength(1);
    expect(await status()).toBe('paid');
    expect(await h.quantities(player.id)).toEqual({ stage2: 1 });
    expect((await ledgerOf(order.id)).map(({ kind }) => kind)).toEqual(['sale', 'sale']);
  });

  test('TC-33-08: 2回払われた分を両方返しても、どちらも残らない', async () => {
    const { order, status } = await started('stage2');
    const extra = { paymentId: randomUUID() };
    await h.pay(order.id, 300);
    await h.pay(order.id, 300, extra);
    await h.refund(order.id, 300);
    await h.refund(order.id, 300, extra);
    expect(await status()).toBe('refunded');
    expect(await doubtsAbout(order.id)).toEqual([]);
  });

  test('TC-33-05: 同じ品の付く2つの注文が同時に払われても、片方だけが出る', async () => {
    const { game } = await h.newGame({
      items: { sword: { name: '剣' } },
      products: {
        one: { name: '剣', price: 300, grants: { sword: 1 } },
        two: { name: '剣(お祝い)', price: 400, grants: { sword: 1 } },
      },
    });
    for (let round = 0; round < 5; round += 1) {
      const player = await h.newPlayer(game.id);
      const both = [await h.order(player, 'one'), await h.order(player, 'two')];
      for (const { id } of both) await h.core.startCheckout(player.userId, id);
      await Promise.all(both.map(({ id, amount }) => h.pay(id, amount)));
      const doubts = await Promise.all(both.map(({ id }) => doubtsAbout(id)));
      expect(doubts.flat()).toMatchObject([{ kind: 'order', reason: 'already_owned' }]);
      expect(both.flatMap(({ id }) => alertsAbout(id))).toEqual(['already_owned']);
    }
  });

  test('TC-33-06: 額の違う支払いは、届いた額を見せる', async () => {
    const { order } = await started('stage2');
    await h.pay(order.id, 500);
    expect(await doubtsAbout(order.id)).toMatchObject([{ reason: 'amount_mismatch', amount: 500 }]);
  });

  test('TC-33-07: 返金まで済んだ分と、返金を頼んだ分と、テスト購入は出さない', async () => {
    const { player, order } = await started('stage2');
    await h.core.cancelOrder(player.userId, order.id);
    await h.refund(order.id, 300);
    await h.pay(order.id, 300);
    expect(await doubtsAbout(order.id)).toEqual([]);
    expect(alertsAbout(order.id)).toEqual([]);

    const asked = await started('stage2');
    await h.core.cancelOrder(asked.player.userId, asked.order.id);
    await h.pay(asked.order.id, 300);
    await h.core.requestRefund(asked.order.id, by());
    expect(await doubtsAbout(asked.order.id)).toEqual([]);

    const tried = await h.newPlayer(asked.game.id, undefined, 'http://localhost:3000');
    const free = await h.buy({ ...tried, origin: 'http://localhost:3000' }, 'stage2');
    expect(free.isTest).toBe(true);
    await h.db
      .update(schema.orders)
      .set({ reviewReason: 'already_owned' })
      .where(eq(schema.orders.id, free.id));
    expect(await doubtsAbout(free.id)).toEqual([]);
  });

  test('TC-PAY-09: 署名の違う通知は、何も残さずに断る', async () => {
    const { order, status } = await started('stage2');
    const { headers, rawBody } = h.webhook('payment.succeeded', order.id, 300);
    const tampered = { headers, rawBody: rawBody.replace('300', '301') };
    await expect(notify(h.core, 'fake', tampered)).rejects.toMatchObject({
      code: 'invalid_signature',
    });
    await expect(notify(h.core, 'fake', { headers: new Headers(), rawBody })).rejects.toMatchObject(
      { code: 'invalid_signature' },
    );
    await expect(notify(h.core, 'unknown', { headers, rawBody })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(await status()).toBe('created');
  });
});

describe('返金', () => {
  test('TC-REF-01: 権利が消え、台帳は打ち消されて合計0になる', async () => {
    const { game, player, order, status } = await started('stage2');
    await h.pay(order.id, 300);
    await h.core.requestRefund(order.id, by());
    expect(await status()).toBe('paid');
    expect(await h.refund(order.id, 300)).toEqual({ status: 'applied' });
    expect(await status()).toBe('refunded');
    expect(await h.quantities(player.id)).toEqual({});
    expect(await h.core.ledgerBalance(`game:${game.id}:unallocated`)).toBe(0);
    expect(await ledgerOf(order.id)).toHaveLength(4);
  });

  test('TC-REF-02: 返金の通知が支払いより先に届いても、最後は返金済みで権利は残らない', async () => {
    const { game, player, order, status } = await started('stage2');
    expect(await h.refund(order.id, 300)).toEqual({ status: 'deferred' });
    expect(await status()).toBe('created');
    await h.pay(order.id, 300);
    expect(await status()).toBe('refunded');
    expect(await h.quantities(player.id)).toEqual({});
    expect(await h.core.ledgerBalance(`game:${game.id}:unallocated`)).toBe(0);
  });

  test('TC-REF-03: 支払いと返金が同時に届いても、結果は同じ', async () => {
    for (let i = 0; i < 10; i += 1) {
      const { player, order, status } = await started('gacha');
      await Promise.all([h.refund(order.id, 10), h.pay(order.id, 10)]);
      expect(await status()).toBe('refunded');
      expect(await h.quantities(player.id)).toEqual({});
      expect(await ledgerOf(order.id)).toHaveLength(4);
    }
  });

  test('TC-REF-04: 返金の通知が2回来ても、打ち消しは1回', async () => {
    const { order } = await started('stage2');
    await h.pay(order.id, 300);
    await h.refund(order.id, 300);
    expect(await h.refund(order.id, 300)).toEqual({
      status: 'ignored',
      reason: 'already_refunded',
    });
    expect(await ledgerOf(order.id)).toHaveLength(4);
  });

  test('TC-REF-05: 一部だけの返金は、自動では処理せず確認待ちにする', async () => {
    const { player, order } = await started('stage2');
    await h.pay(order.id, 300);
    expect(await h.refund(order.id, 100)).toEqual({
      status: 'needs_review',
      reason: 'amount_mismatch',
    });
    expect(await h.quantities(player.id)).toEqual({ stage2: 1 });
  });

  test('TC-REF-06: 返金した後は、同じアンロックをもう一度買える', async () => {
    const { player, order } = await started('stage2');
    await h.pay(order.id, 300);
    await h.refund(order.id, 300);
    expect((await h.buy(player, 'stage2')).status).toBe('paid');
    expect(await h.quantities(player.id)).toEqual({ stage2: 1 });
  });

  test('TC-REF-07: 支払いの前や返金の後には、返金を依頼できない', async () => {
    const { order } = await started('stage2');
    await expect(h.core.requestRefund(order.id, by())).rejects.toMatchObject({ code: 'conflict' });
    await h.pay(order.id, 300);
    await h.refund(order.id, 300);
    await expect(h.core.requestRefund(order.id, by())).rejects.toMatchObject({ code: 'conflict' });
  });

  test('TC-REF-08: 同時に何度頼んでも依頼と記録は1つで、知らせが重なっても1回しか返らない', async () => {
    const { order, player } = await started('stage2');
    await h.pay(order.id, 300);
    const requests = async () => (await h.refundsAsked()).filter((r) => r.orderId === order.id);
    const logs = () =>
      h.db.query.auditLogs.findMany({ where: eq(schema.auditLogs.subjectId, order.id) });
    const find = async () => (await h.core.findOrders(order.id))[0];
    expect(await find()).toMatchObject({ refund: 'available' });

    await Promise.all([1, 2, 3, 4, 5].map(() => h.core.requestRefund(order.id, by())));
    await h.core.requestRefund(order.id, by());
    expect(await requests()).toHaveLength(1);
    expect(await logs()).toHaveLength(1);
    expect(await find()).toMatchObject({ status: 'paid', refund: 'requested' });

    await Promise.all([h.refund(order.id, 300), h.refund(order.id, 300)]);
    expect(await find()).toMatchObject({ status: 'refunded', refund: null });
    expect(await h.quantities(player.id)).toEqual({});
    const refunds = await h.db.query.ledgerTransactions.findMany({
      where: and(
        eq(schema.ledgerTransactions.orderId, order.id),
        eq(schema.ledgerTransactions.kind, 'refund'),
      ),
    });
    expect(refunds).toHaveLength(1);
  });

  test('TC-REF-09: 決済会社に断られたら人に戻り、頼み終えて10分たっても結果が届かなければ要対応に出て頼み直せる', async () => {
    const t = await temporaryHarness({});
    const order = await t.buy(await t.newPlayer((await t.newGame()).game.id), 'stage2');
    const find = async () => (await t.core.findOrders(order.id))[0];
    const todos = async () => (await t.core.listTodos()).filter(({ id }) => id === order.id);
    t.payoutSender.refusing.add(order.id);
    await t.core.requestRefund(order.id, by());
    await t.payOut();
    expect(await find()).toMatchObject({ refund: 'available', canRefundOtherwise: true });
    expect(await todos()).toMatchObject([{ kind: 'order', reason: 'refund_refused' }]);

    t.payoutSender.refusing.clear();
    await t.core.requestRefund(order.id, by());
    await t.payOut();
    expect(await find()).toMatchObject({ refund: 'sent', canRefundOtherwise: false });
    expect(await todos()).toEqual([]);
    await t.db
      .update(schema.orders)
      .set({ refundSentAt: new Date(Date.now() - 11 * 60_000) })
      .where(eq(schema.orders.id, order.id));
    expect(await todos()).toMatchObject([{ kind: 'refund', state: 'overdue', amount: 300 }]);
    expect(await find()).toMatchObject({ refund: 'overdue' });
    await t.core.requestRefund(order.id, by());
    expect(await find()).toMatchObject({ refund: 'requested' });
    await t.payOut();
    // お金はもう動いているので、もう一度は返さない。
    expect(t.payoutSender.refundRequests).toHaveLength(1);
    expect(await find()).toMatchObject({ refund: 'sent' });
    expect(await todos()).toEqual([]);
  });

  test('TC-REF-10: 運営が頼んだあとに不正利用の警告が来ても、依頼は1つのまま', async () => {
    const { order } = await started('stage2');
    await h.pay(order.id, 300);
    await h.core.requestRefund(order.id, by());
    await h.risk('payment.fraud_warning', order.id);
    expect((await h.refundsAsked()).filter((r) => r.orderId === order.id)).toHaveLength(1);
  });
});

describe('台帳', () => {
  test('TC-LED-01: 書き換え、削除、合計が0でない取引を DB が断る', async () => {
    const { order } = await started('stage2');
    await h.pay(order.id, 300);
    const cause = (message: string) => ({
      cause: expect.objectContaining({
        message: expect.stringContaining(message) as string,
      }) as Error,
    });
    await expect(
      h.ownerDb.execute(sql`update ledger_entries set amount = amount + 1`),
    ).rejects.toMatchObject(cause('append-only'));
    await expect(h.ownerDb.execute(sql`delete from ledger_transactions`)).rejects.toMatchObject(
      cause('append-only'),
    );
    await expect(
      h.db.execute(sql`
        insert into ledger_entries (transaction_id, account, amount, currency)
        select id, 'x', 1, 'JPY' from ledger_transactions where order_id = ${order.id}`),
    ).rejects.toMatchObject(cause('does not balance'));
  });
});

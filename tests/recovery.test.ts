/** 決済会社の通知が届かなかった、または処理できなかったときの知らせと取り直し。 */
import { eq, like } from 'drizzle-orm';
import type Stripe from 'stripe';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { OperatorAlert } from '@game-api/core';
import { schema } from '@game-api/db';
import {
  FakePaymentProvider,
  InvalidSignatureError,
  StripePaymentProvider,
  type CheckoutState,
  type RiskEvent,
  type SettlementEvent,
} from '@game-api/payments';
import { temporaryHarness } from './support/harness.ts';
import { notify } from './support/notify.ts';

const { orders, paymentSweeps, providerEvents, rateLimits } = schema;
const MINUTE = 60_000;
afterEach(() => void vi.useRealTimers());
const travel = (ms: number) => vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });

class Unsteady extends FakePaymentProvider {
  isDown = false;
  /** true の間は、一覧にまだ何も載らない。 */
  isLate = false;
  states: Record<string, CheckoutState> = {};
  readonly asked: string[] = [];
  override async listEvents(range: { since: Date; until: Date }) {
    if (this.isDown) throw new Error('決済会社につながらない');
    return this.isLate ? [] : super.listEvents(range);
  }
  override async checkoutState(reference: string) {
    this.asked.push(reference);
    return this.states[reference] ?? super.checkoutState(reference);
  }
}

async function shop() {
  const provider = new Unsteady({ secret: 'test-secret' });
  const alerts: OperatorAlert[] = [];
  const t = await temporaryHarness({
    providers: [provider],
    onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
  });
  // ほかのテストと同じデータベースなので、見終えた所と、知らせた記録を初めに戻す。
  await t.db.delete(paymentSweeps);
  await t.db.delete(rateLimits).where(like(rateLimits.key, 'alert:%'));
  const { game } = await t.newGame();
  const player = await t.newPlayer(game.id);
  const open = async (product = 'potions') => {
    const order = await t.order(player, product);
    await t.core.startCheckout(player.userId, order.id);
    return order;
  };
  /** 決済会社では起きたが、まだ受け口に届いていない通知。 */
  const happen = (order: { id: string; amount: number }, type: SettlementEvent['type']) => {
    const { headers, body } = provider.signedEvent({
      ...{ type, orderId: order.id, amount: order.amount },
    });
    return () => notify(t.core, 'fake', { headers: new Headers(headers), rawBody: body });
  };
  const risk = (type: RiskEvent['type'], orderId: string, more: { disputeId: string }) => {
    const { headers, body } = provider.signedRiskEvent(type, orderId, more);
    return notify(t.core, 'fake', { headers: new Headers(headers), rawBody: body });
  };
  const statusOf = async (id: string) =>
    (await t.db.query.orders.findFirst({ where: eq(orders.id, id) }))?.status;
  /** stage2 の額の通知だけ、書き込めないようにする。 */
  const breaking = async <T>(work: () => Promise<T>): Promise<T> => {
    await t.ownerDb.execute(
      'alter table provider_events add constraint broken check (amount <> 300) not valid',
    );
    try {
      return await work();
    } finally {
      await t.ownerDb.execute('alter table provider_events drop constraint broken');
    }
  };
  const kinds = () => alerts.map(({ kind }) => kind);
  return { ...t, provider, alerts, kinds, player, open, happen, risk, statusOf, breaking };
}

describe('届かなかった通知', () => {
  test('TC-42-01: 通知の処理に失敗すると知らせ、続いている間は重ねない。取り直すと1回だけ埋まる', async () => {
    const s = await shop();
    const order = await s.open('stage2');
    const arrive = s.happen(order, 'payment.succeeded');
    await s.breaking(async () => {
      await expect(arrive()).rejects.toThrow();
      await expect(arrive()).rejects.toThrow();
    });
    expect(s.alerts).toEqual([{ kind: 'webhook_failed', provider: 'fake' }]);
    expect(await s.statusOf(order.id)).toBe('created');

    travel(6 * MINUTE);
    expect(await s.core.recoverPayments()).toBe(1);
    expect(await s.statusOf(order.id)).toBe('paid');
    // 決済会社の送り直しが、あとから届いてもよい。
    expect(await arrive()).toEqual({ status: 'duplicate' });
    expect(await s.core.recoverPayments()).toBe(0);
    expect(await s.db.$count(providerEvents, eq(providerEvents.orderId, order.id))).toBe(1);
    expect(s.alerts.slice(1)).toEqual([{ kind: 'events_recovered', provider: 'fake', count: 1 }]);
  });

  test('TC-42-02: 署名の違う通知は誰でも送れるので、知らせない', async () => {
    const s = await shop();
    const forged = { headers: new Headers(), rawBody: '{}' };
    await expect(notify(s.core, 'fake', forged)).rejects.toMatchObject({
      code: 'invalid_signature',
    });
    expect(s.alerts).toEqual([]);
  });

  test('TC-42-03: 支払いと返金の両方が抜けても、起きた順に埋まる', async () => {
    const s = await shop();
    const order = await s.open();
    s.happen(order, 'payment.succeeded');
    s.happen(order, 'payment.refunded');
    travel(6 * MINUTE);
    expect(await s.core.recoverPayments()).toBe(2);
    expect(await s.statusOf(order.id)).toBe('refunded');
  });

  test('TC-42-04: 起きたばかりの出来事は、通知が届くのを待つ', async () => {
    const s = await shop();
    const order = await s.open();
    s.happen(order, 'payment.succeeded');
    travel(4 * MINUTE);
    expect(await s.core.recoverPayments()).toBe(0);
    travel(2 * MINUTE);
    expect(await s.core.recoverPayments()).toBe(1);
  });

  test('TC-42-05: 1つでつまずいても残りは埋め、つまずいた分は、時間がたっても次に取り直す', async () => {
    const s = await shop();
    const [bad, good] = [await s.open('stage2'), await s.open()];
    s.happen(bad, 'payment.succeeded');
    travel(1000);
    s.happen(good, 'payment.succeeded');
    travel(6 * MINUTE);
    const fail = () => expect(s.core.recoverPayments()).rejects.toThrow(AggregateError);
    await s.breaking(fail);
    expect(await s.statusOf(good.id)).toBe('paid');
    expect(s.kinds()).toEqual(['events_recovered', 'recovery_failed']);
    travel(60 * MINUTE);
    await s.breaking(fail);
    travel(60 * MINUTE);
    expect(await s.core.recoverPayments()).toBe(1);
    expect(await s.statusOf(bad.id)).toBe('paid');
  });

  test('TC-42-06: 決済会社につながらなければ知らせ、つながったら、その間の分も取り直す', async () => {
    const s = await shop();
    await s.core.recoverPayments();
    const order = await s.open();
    s.happen(order, 'payment.succeeded');
    s.provider.isDown = true;
    for (let i = 0; i < 3; i += 1) {
      travel(20 * MINUTE);
      await expect(s.core.recoverPayments()).rejects.toThrow(AggregateError);
    }
    expect(s.alerts).toEqual([{ kind: 'recovery_failed', provider: 'fake' }]);
    s.provider.isDown = false;
    expect(await s.core.recoverPayments()).toBe(1);
  });

  test('TC-42-07: 同時に取り直しても、品と台帳は1回分になる', async () => {
    const s = await shop();
    const order = await s.open();
    s.happen(order, 'payment.succeeded');
    travel(6 * MINUTE);
    const counts = await Promise.all(Array.from({ length: 4 }, () => s.core.recoverPayments()));
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(1);
    expect(await s.core.listItems(s.player.id)).toMatchObject([{ id: 'potion', count: 5 }]);
  });
});

describe('取り直しと、ほかの処理の重なり', () => {
  test('TC-42-12: 警告の返金を頼んでいる間に同じ警告が届き、返金に失敗しても、次に頼み直す', async () => {
    const s = await shop();
    const order = await s.open();
    await s.happen(order, 'payment.succeeded')();
    const { headers, body } = s.provider.signedRiskEvent('payment.fraud_warning', order.id);
    const arrive = () => notify(s.core, 'fake', { headers: new Headers(headers), rawBody: body });
    travel(6 * MINUTE);
    const refund = vi.spyOn(s.provider, 'refund').mockImplementationOnce(async () => {
      expect(await arrive()).toEqual({ status: 'applied' });
      throw new Error('返金できない');
    });
    await expect(s.core.recoverPayments()).rejects.toThrow(AggregateError);
    travel(20 * MINUTE);
    expect(await s.core.recoverPayments()).toBe(1);
    expect(refund).toHaveBeenCalledTimes(2);
  });

  test('TC-42-16: つまずいた回と重なったほかの回が、つまずいた所を飛ばして先へ進まない', async () => {
    const s = await shop();
    await s.core.recoverPayments();
    const [first, second] = [await s.open(), await s.open()];
    for (const order of [first, second]) {
      await s.happen(order, 'payment.succeeded')();
      s.provider.signedRiskEvent('payment.fraud_warning', order.id);
    }
    travel(30 * MINUTE);
    const gates = [first, second].map(() => Promise.withResolvers<undefined>());
    const asked: string[] = [];
    const reached = [first, second].map(() => Promise.withResolvers<undefined>());
    const refund = vi.spyOn(s.provider, 'refund').mockImplementation(async ({ orderId }) => {
      asked.push(orderId);
      const n = orderId === first.id ? 0 : 1;
      reached[n]?.resolve(undefined);
      await gates[n]?.promise;
    });
    // 1つ目の回が first の返金を待つ間に、2つ目の回が first を済みと見て、second の返金を待つ。
    const failing = s.core.recoverPayments();
    await reached[0]?.promise;
    const passing = s.core.recoverPayments();
    await reached[1]?.promise;
    gates[0]?.reject(new Error('返金できない'));
    await expect(failing).rejects.toThrow(AggregateError);
    gates[1]?.resolve(undefined);
    await passing;

    refund.mockImplementation(({ orderId }) => Promise.resolve(void asked.push(orderId)));
    travel(20 * MINUTE);
    await s.core.recoverPayments();
    expect(asked.filter((id) => id === first.id)).toHaveLength(2);
  });

  test('TC-42-13: 勝った申し立てのあとで古い警告を取り直しても、自動では返金せず、人に回す', async () => {
    const s = await shop();
    const order = await s.open();
    await s.happen(order, 'payment.succeeded')();
    s.provider.signedRiskEvent('payment.fraud_warning', order.id);
    const dispute = { disputeId: `dp_${order.id}` };
    await s.risk('payment.disputed', order.id, dispute);
    await s.risk('payment.dispute_won', order.id, dispute);
    travel(6 * MINUTE);
    s.alerts.length = 0;
    expect(await s.core.recoverPayments()).toBe(1);
    expect(s.provider.refundRequests).toEqual([]);
    expect(s.alerts).toContainEqual({
      ...{ kind: 'payment_review', reason: 'fraud_warning', orderId: order.id },
    });
  });

  test('TC-42-14: 一覧に遅れて載った出来事も、次の回に拾う', async () => {
    const s = await shop();
    const order = await s.open();
    s.happen(order, 'payment.succeeded');
    travel(6 * MINUTE);
    s.provider.isLate = true;
    expect(await s.core.recoverPayments()).toBe(0);
    s.provider.isLate = false;
    travel(5 * MINUTE);
    expect(await s.core.recoverPayments()).toBe(1);
  });
});

describe('支払ったのに品が付かない注文', () => {
  test('TC-42-08: 決済会社で払われていれば、1回だけ知らせる。払われていなければ知らせない', async () => {
    const s = await shop();
    const [paid, unpaid, waiting] = [await s.open(), await s.open(), await s.open()];
    const held = await s.open();
    for (const { id } of [paid, unpaid, waiting, held]) {
      await s.core.markSubmitted(s.player.userId, id);
    }
    s.provider.states = {
      ...{ [`fake_${paid.id}`]: 'paid', [`fake_${unpaid.id}`]: 'closed' },
      // カードの枠を押さえたまま、引き落とせていない。
      [`fake_${held.id}`]: 'held',
    };
    travel(29 * MINUTE);
    await s.core.recoverPayments();
    expect(s.provider.asked).toEqual([]);
    travel(2 * MINUTE);
    await s.core.recoverPayments();
    // いま払ったばかりかもしれないので、もう一度確かめるまで知らせない。
    expect(s.alerts).toEqual([]);
    travel(11 * MINUTE);
    await s.core.recoverPayments();
    expect(s.alerts).toHaveLength(2);
    for (const { id } of [paid, held]) {
      expect(s.alerts).toContainEqual({ kind: 'payment_stuck', orderId: id });
    }
    s.provider.asked.length = 0;
    await s.core.recoverPayments();
    // まだ払えるものだけ、もう一度確かめる。
    expect(s.provider.asked).toEqual([`fake_${waiting.id}`]);
    expect(s.alerts).toHaveLength(2);
  });

  test('TC-42-09: 品が付いた注文と、もう人に回した支払いは、確かめない', async () => {
    const s = await shop();
    const [done, odd] = [await s.open(), await s.open()];
    for (const { id } of [done, odd]) await s.core.markSubmitted(s.player.userId, id);
    await s.happen(done, 'payment.succeeded')();
    await s.happen({ ...odd, amount: 1 }, 'payment.succeeded')();
    expect(s.kinds()).toEqual(['payment_review']);
    travel(31 * MINUTE);
    await s.core.recoverPayments();
    const mine = [done, odd].map(({ id }) => `fake_${id}`);
    expect(s.provider.asked.filter((asked) => mine.includes(asked))).toEqual([]);
    expect(s.kinds()).toEqual(['payment_review']);
  });
});

describe('Stripe からの取り直し', () => {
  const stripe = (respond: (url: URL) => unknown) => {
    const urls: URL[] = [];
    const fetch = (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input);
      urls.push(url);
      return Promise.resolve(Response.json(respond(url)));
    };
    const provider = new StripePaymentProvider({
      ...{ secretKey: 'sk_test_only', publishableKey: 'pk_test_only', webhookSecret: 'whsec_x' },
      fetch: fetch,
    });
    return { provider, urls };
  };

  test('TC-42-10: 受け口と同じ種類の出来事を、最後のページまで、起きた順に取り出す', async () => {
    const event = (n: number, type: string, object: object) => ({
      ...{ id: `evt_${n}`, object: 'event', type, created: 1_800_000_000 + n },
      data: { object },
    });
    const charge = {
      ...{ captured: true, payment_intent: 'pi_1', amount_captured: 300, currency: 'jpy' },
      metadata: { order_id: 'order-1' },
    };
    const pages = [
      [event(3, 'charge.dispute.closed', { status: 'other' }), event(2, 'refund.failed', {})],
      [event(1, 'charge.captured', charge)],
    ];
    const { provider, urls } = stripe((url) => {
      const isNext = url.searchParams.has('starting_after');
      return { object: 'list', data: pages[isNext ? 1 : 0], has_more: !isNext };
    });
    const range = { since: new Date(1_800_000_000_900), until: new Date(1_800_000_600_000) };
    const events = await provider.listEvents(range);
    expect(events.map(({ id }) => id)).toEqual(['evt_1', 'evt_2', 'evt_3']);
    expect(events[0]).toMatchObject({ createdAt: new Date(1_800_000_001_000) });
    expect(events.map(({ read }) => read())).toEqual([
      {
        ...{ id: 'evt_1', type: 'payment.succeeded', orderId: 'order-1', paymentId: 'pi_1' },
        ...{ amount: 300, currency: 'JPY' },
      },
      null,
      null,
    ]);
    expect(urls).toHaveLength(2);
    const query = urls[0]?.searchParams;
    expect(query?.get('created[gte]')).toBe('1800000000');
    expect(query?.get('created[lt]')).toBe('1800000600');
    expect([...(query ?? [])].filter(([key]) => key.startsWith('types'))).toHaveLength(7);
  });

  test('TC-42-15: 崩れた署名は、どれも署名の誤りとして断る', async () => {
    const { provider } = stripe(() => ({}));
    for (const signature of ['', 'x', 't=1', 't=1,v1', 't=1,v1=', 't=1,v1=ab', 't=,v1=ab']) {
      const headers = new Headers({ 'stripe-signature': signature });
      await expect(provider.parseEvent({ headers, rawBody: '{}' })).rejects.toThrow(
        InvalidSignatureError,
      );
    }
  });

  test('TC-42-11: 画面のいまを、払い終えた、まだ払える、もう払えないに分ける', async () => {
    let session: Partial<Stripe.Checkout.Session> = {};
    const { provider } = stripe(() => session);
    const stateOf = (status: 'open' | 'complete' | 'expired', payment: string | null) => {
      session = {
        status,
        payment_intent: payment === null ? null : ({ status: payment } as Stripe.PaymentIntent),
      };
      return provider.checkoutState('cs_1');
    };
    expect(await stateOf('complete', 'succeeded')).toBe('paid');
    // 枠を押さえただけで、引き落としていない。
    expect(await stateOf('complete', 'requires_capture')).toBe('held');
    expect(await stateOf('open', null)).toBe('open');
    expect(await stateOf('expired', null)).toBe('closed');
    expect(await stateOf('complete', 'canceled')).toBe('closed');
  });
});

import { eq } from 'drizzle-orm';
import Stripe from 'stripe';
import { describe, expect, test } from 'vitest';
import { schema } from '@game-api/db';
import { StripePaymentProvider, StripePayoutSender } from '@game-api/payments';
import { by, catalog, temporaryHarness } from './support/harness.ts';
import { notify as deliver } from './support/notify.ts';

const WEBHOOK_SECRET = 'whsec_test_only';
const signer = new Stripe('sk_test_only');
const EXPIRES_AT = Math.floor(Date.now() / 1000) + 24 * 60 * 60;

interface StripeRequest {
  method: string;
  path: string;
  key: string | null;
  form: Record<string, string>;
}

/** Stripe の API の代わり。届いた依頼を控え、決まった形で返す。通信はしない。 */
function fakeStripe(respond?: (request: StripeRequest) => Response | undefined) {
  const requests: StripeRequest[] = [];
  const fetch = (input: string | URL | Request, init?: RequestInit) => {
    const request = {
      method: init?.method ?? 'GET',
      path: new URL(input instanceof Request ? input.url : input).pathname,
      key: new Headers(init?.headers).get('idempotency-key'),
      form: Object.fromEntries(new URLSearchParams(init?.body as string)),
    };
    requests.push(request);
    const id = request.form['metadata[order_id]'];
    const body = request.path.endsWith('/sessions')
      ? { id: `cs_${id}`, client_secret: `cs_${id}_secret`, expires_at: EXPIRES_AT }
      : request.method === 'GET'
        ? { object: 'list', data: [] }
        : { id: 're_1' };
    return Promise.resolve(respond?.(request) ?? Response.json(body));
  };
  return { requests, fetch: fetch as typeof globalThis.fetch };
}

/** 冪等キーには、頼んだ日が付く。 */
const TODAY = new Date().toISOString().slice(0, 10);
const keys = {
  secretKey: 'sk_test_only',
  publishableKey: 'pk_test_only',
  webhookSecret: WEBHOOK_SECRET,
};

/** Stripe で払える、50円からの回数。 */
const prices = { 5: 50, 30: 300 };

async function shop(respond?: (request: StripeRequest) => Response | undefined) {
  const stripe = fakeStripe(respond);
  const provider = new StripePaymentProvider({ ...keys, fetch: stripe.fetch });
  const sender = new StripePayoutSender({ ...keys, fetch: stripe.fetch });
  /** 振込のプログラムが、残っている全額を返す。 */
  const giveBack = ({ id, amount }: { id: string; amount: number }) =>
    sender.refund({ order: id, paymentId: `pi_${id}`, sale: amount, total: amount, amount });
  const h = await temporaryHarness({ providers: [provider] });
  const { products, ...rest } = catalog;
  const { developer, game } = await h.newGame({
    ...{ ...rest, products: { ...products, gacha: { ...products.gacha, prices } } },
  });
  const player = await h.newPlayer(game.id);

  let count = 0;
  const notify = async (
    type: string,
    object: Record<string, unknown>,
    { secret = WEBHOOK_SECRET, tamper = (body: string) => body, timestamp = Date.now() } = {},
  ) => {
    count += 1;
    const payload = JSON.stringify({
      ...{ id: `evt_${player.userId}_${count}`, object: 'event', type },
      created: Math.floor(timestamp / 1000),
      data: { object },
    });
    const signature = await signer.webhooks.generateTestHeaderStringAsync({
      ...{ payload, secret, timestamp: Math.floor(timestamp / 1000) },
    });
    return deliver(h.core, 'stripe', {
      headers: new Headers({ 'stripe-signature': signature }),
      rawBody: tamper(payload),
    });
  };
  /** 枠を押さえただけの支払い。 */
  const held = (order: { id: string; amount: number }, country: string | null = 'JP') => ({
    ...{ object: 'charge', payment_intent: `pi_${order.id}`, captured: false },
    ...{ amount: order.amount, amount_captured: 0, amount_refunded: 0, currency: 'jpy' },
    // 決済会社がカードに付ける番号。
    ...{
      payment_method_details: {
        type: 'card',
        card: { country, fingerprint: `fp-${player.userId}` },
      },
    },
    metadata: { order_id: order.id },
  });
  /** 引き落とした支払い。 */
  const captured = (order: { id: string; amount: number }) => ({
    ...{ ...held(order), captured: true, amount_captured: order.amount },
  });
  const charge = (order: { id: string; amount: number }, amount_refunded: number) => ({
    ...{ ...captured(order), amount_refunded },
  });
  return {
    ...h,
    developer,
    game,
    player,
    notify,
    held,
    captured,
    charge,
    giveBack,
    requests: stripe.requests,
  };
}

describe('Stripe での支払い', () => {
  test('TC-STR-01: 価格と注文の番号を渡し、画面の中に出す入力欄の鍵を返す', async () => {
    const { core, developer, player, order, requests } = await shop();
    const created = await order(player, 'gacha', { draws: 5 });
    const { action } = await core.startCheckout(player.userId, created.id);
    expect(action).toEqual({
      ...{ type: 'stripe', publishableKey: 'pk_test_only' },
      clientSecret: `cs_${created.id}_secret`,
    });
    expect(requests).toEqual([
      {
        ...{ method: 'POST', path: '/v1/checkout/sessions' },
        key: `checkout-${created.id}`,
        form: {
          mode: 'payment',
          ui_mode: 'embedded_page',
          redirect_on_completion: 'never',
          locale: 'ja',
          expires_at: expect.stringMatching(/^\d{10}$/) as string,
          'allowed_payment_method_types[0]': 'card',
          'payment_method_options[card][request_three_d_secure]': 'any',
          'adaptive_pricing[enabled]': 'false',
          'wallet_options[link][display]': 'never',
          'line_items[0][quantity]': '1',
          'line_items[0][price_data][currency]': 'jpy',
          'line_items[0][price_data][unit_amount]': '50',
          'line_items[0][price_data][product_data][name]': '武器ガチャ',
          client_reference_id: `${created.id}.${developer.developerId}`,
          'metadata[order_id]': created.id,
          'payment_intent_data[metadata][order_id]': created.id,
          'payment_intent_data[capture_method]': 'manual',
        },
      },
    ]);
    // Stripe が受ける、いちばん短い30分よりは長く、書かないときの24時間よりはずっと短い。
    const left = Number(requests[0]?.form.expires_at) - Date.now() / 1000;
    expect(left).toBeGreaterThan(40 * 60);
    expect(left).toBeLessThan(46 * 60);
    // 開き直しても、新しい支払いは作らない。
    expect((await core.startCheckout(player.userId, created.id)).action).toEqual(action);
    expect(requests).toHaveLength(1);
  });

  test('TC-46-14: 取り消すと Stripe の画面も閉じる。払い終えていて閉じられなければ、閉じたことにしない', async () => {
    let status = 'expired';
    const s = await shop(({ path }) => {
      if (path.endsWith('/expire') && status === 'complete') {
        return Response.json({ error: { type: 'invalid_request_error' } }, { status: 400 });
      }
      const payment_intent = status === 'complete' ? { status: 'succeeded' } : null;
      return /\/sessions\/[^/]+(\/expire)?$/.test(path)
        ? Response.json({ status, payment_intent })
        : undefined;
    });
    const cancel = async () => {
      const order = await s.order(s.player, 'potions');
      await s.core.startCheckout(s.player.userId, order.id);
      await s.core.cancelOrder(s.player.userId, order.id);
      const calls = s.requests.splice(0).map(({ method, path }) => `${method} ${path}`);
      const row = await s.db.query.orders.findFirst({ where: eq(schema.orders.id, order.id) });
      return { calls: calls.slice(1), session: `/v1/checkout/sessions/cs_${order.id}`, row };
    };
    const closed = await cancel();
    expect(closed.calls).toEqual([`POST ${closed.session}/expire`]);
    expect(closed.row?.checkoutExpiresAt).toBeNull();

    status = 'complete';
    const paid = await cancel();
    expect(paid.calls).toEqual([`POST ${paid.session}/expire`, `GET ${paid.session}`]);
    expect(paid.row?.checkoutExpiresAt).not.toBeNull();
  });

  test('TC-STR-02: 支払いの通知で品が付き、返金の通知で消える', async () => {
    const s = await shop();
    const order = await s.order(s.player, 'stage2');
    await s.core.startCheckout(s.player.userId, order.id);
    // 枠を押さえたらすぐに付け、引き落としも頼む。
    expect(await s.notify('charge.succeeded', s.held(order))).toEqual({ status: 'applied' });
    expect(s.requests.at(-1)).toMatchObject({
      ...{ method: 'POST', path: `/v1/payment_intents/pi_${order.id}/capture` },
      form: { amount_to_capture: '300' },
    });
    expect(await s.quantities(s.player.id)).toEqual({ stage2: 1 });
    const paid = s.captured(order);
    expect(await s.notify('charge.captured', paid)).toEqual({ status: 'applied' });
    // 別の番号の通知で同じ支払いが届いても、二重には付かない。
    expect(await s.notify('charge.captured', paid)).toMatchObject({ reason: 'already_paid' });
    expect(await s.quantities(s.player.id)).toEqual({ stage2: 1 });

    // サーバーは返金すると決めるだけで、お金は動かさない。
    const before = s.requests.length;
    await s.core.requestRefund(order.id, by());
    expect(s.requests).toHaveLength(before);
    await s.giveBack(order);
    expect(s.requests.at(-1)).toEqual({
      ...{ method: 'POST', path: '/v1/refunds' },
      key: `refund-${order.id}-0-${TODAY}`,
      form: { 'expand[0]': 'balance_transaction', payment_intent: `pi_${order.id}`, amount: '300' },
    });
    expect(await s.quantities(s.player.id)).toEqual({ stage2: 1 });
    expect(await s.notify('charge.refunded', s.charge(order, 300))).toEqual({ status: 'applied' });
    expect(await s.quantities(s.player.id)).toEqual({});
  });

  test('TC-264-19: カード会社の枠の期限が短ければ、その1日前までに決める', async () => {
    const s = await shop();
    const order = await s.order(s.player, 'stage2');
    await s.core.startCheckout(s.player.userId, order.id);
    const until = Math.floor(Date.now() / 1000) + 30 * 60 * 60;
    const base = s.held(order);
    const { card } = base.payment_method_details;
    const charge = {
      ...base,
      payment_method_details: { type: 'card', card: { ...card, capture_before: until } },
    };
    expect(await s.notify('charge.succeeded', charge)).toEqual({ status: 'applied' });
    const { cardHolds } = schema;
    const row = await s.db.query.cardHolds.findFirst({ where: eq(cardHolds.id, order.id) });
    expect(row?.holdUntil.getTime()).toBe(until * 1000);
    expect(row?.closeBy.getTime()).toBe((until - 24 * 60 * 60) * 1000);
  });

  test('TC-140-11: カードの番号の代わりに Stripe が付けた番号で見分ける。消したあとの申し立てでは、聞き直す', async () => {
    let isGone = false;
    const s = await shop(({ method, path }) => {
      if (method !== 'GET' || !path.startsWith('/v1/payment_intents/')) return undefined;
      return isGone
        ? Response.json({ error: { type: 'invalid_request_error' } }, { status: 404 })
        : Response.json({
            latest_charge: {
              payment_method_details: { card: { fingerprint: `fp-${s.player.userId}` } },
            },
          });
    });
    const order = await s.order(s.player, 'stage2');
    await s.core.startCheckout(s.player.userId, order.id);
    await s.notify('charge.succeeded', s.held(order));
    await s.notify('charge.captured', s.captured(order));
    const { orders, stoppedCards } = schema;
    const markOf = async () =>
      (await s.db.query.orders.findFirst({ where: eq(orders.id, order.id) }))?.cardMark;
    const mark = await markOf();
    expect(mark).toMatch(/^[\w-]{8}\.[\w-]{43}$/);
    await s.db.update(orders).set({ cardMark: null }).where(eq(orders.id, order.id));
    const dispute = {
      id: 'dp_1',
      object: 'dispute',
      payment_intent: `pi_${order.id}`,
      amount: 300,
    };
    await s.notify('charge.dispute.created', { ...dispute, status: 'needs_response' });
    const stopped = () =>
      s.db.query.stoppedCards.findFirst({ where: eq(stoppedCards.orderId, order.id) });
    // 支払いがもう見つからなくても、つまずかない。
    isGone = true;
    await s.core.tidyCards();
    expect(await stopped()).toMatchObject({ mark: null });
    isGone = false;
    await s.core.tidyCards();
    expect(await stopped()).toMatchObject({ mark });
  });

  test.each([
    ['開いていない国の', 'US', 'card_country'],
    ['発行国の分からない', null, 'card_unknown'],
  ])('TC-48-10: %sカードでは、引き落とさずに枠を放す', async (_, country, reason) => {
    const s = await shop();
    const order = await s.order(s.player, 'stage2');
    await s.core.startCheckout(s.player.userId, order.id);
    expect(await s.notify('charge.succeeded', s.held(order, country))).toEqual({
      ...{ status: 'ignored', reason },
    });
    const calls = s.requests.slice(1).map(({ method, path }) => `${method} ${path}`);
    expect(calls).toEqual([`POST /v1/payment_intents/pi_${order.id}/cancel`]);
    // カード以外の形で届いても、発行国は分からないものとして扱う。
    const bare = { ...s.held(order), payment_method_details: null };
    expect(await s.notify('charge.succeeded', bare)).toMatchObject({ status: 'ignored' });
    // こちらで枠だけを押さえる前の形で、もう引き落とした支払いは、そのまま受け取る。
    const other = await s.order(s.player, 'potions');
    await s.core.startCheckout(s.player.userId, other.id);
    expect(await s.notify('charge.succeeded', s.captured(other))).toEqual({ status: 'applied' });
    expect(await s.quantities(s.player.id)).toEqual({ potion: expect.any(Number) as number });
  });

  test.each([
    ['もう引き落とした', 'succeeded', { status: 'applied' }],
    ['期限が切れた', 'canceled', { status: 'ignored', reason: 'expired' }],
  ])('TC-48-11: %s支払いに引き落としを頼み、断られたとき', async (_, status, expected) => {
    let isOver = true;
    const s = await shop(({ method, path }) => {
      if (path.endsWith('/capture')) {
        return Response.json({ error: { type: 'invalid_request_error' } }, { status: 400 });
      }
      return method === 'GET' && path.includes('/payment_intents/')
        ? Response.json({ status: isOver ? status : 'requires_capture' })
        : undefined;
    });
    const order = await s.order(s.player, 'stage2');
    await s.core.startCheckout(s.player.userId, order.id);
    // まだ終わっていないのに断られたのなら、失敗として、通知を送り直してもらう。
    isOver = false;
    await expect(s.notify('charge.succeeded', s.held(order))).rejects.toThrow();
    isOver = true;
    expect(await s.notify('charge.succeeded', s.held(order))).toEqual(expected);
  });

  test.each([
    ['もう引き落とした', 'succeeded', { status: 'applied' }, null],
    [
      'もう放した',
      'canceled',
      { status: 'ignored', reason: 'card_country' },
      'card_country' as const,
    ],
  ])('TC-48-15: %s支払いに取り消しを頼み、断られたとき', async (_, status, expected, refused) => {
    let isOver = false;
    const s = await shop(({ method, path }) => {
      if (path.endsWith('/cancel')) {
        return Response.json({ error: { type: 'invalid_request_error' } }, { status: 400 });
      }
      return method === 'GET' && path.includes('/payment_intents/')
        ? Response.json({ status: isOver ? status : 'processing' })
        : undefined;
    });
    const order = await s.order(s.player, 'stage2');
    await s.core.startCheckout(s.player.userId, order.id);
    const refusedReason = async () =>
      (await s.db.query.orders.findFirst({ where: eq(schema.orders.id, order.id) }))?.refusedReason;
    await expect(s.notify('charge.succeeded', s.held(order, 'US'))).rejects.toThrow();
    expect(await refusedReason()).toBeNull();
    isOver = true;
    expect(await s.notify('charge.succeeded', s.held(order, 'US'))).toEqual(expected);
    expect(await refusedReason()).toBe(refused);
  });

  test('TC-STR-03: 署名の違い、書き換え、古い通知、署名なしを断る', async () => {
    const s = await shop();
    const order = await s.order(s.player, 'stage2');
    await s.core.startCheckout(s.player.userId, order.id);
    const send = (options: Parameters<typeof s.notify>[2]) =>
      s.notify('charge.captured', s.captured(order), options);
    const refused = { code: 'invalid_signature' };
    await expect(send({ secret: 'whsec_other' })).rejects.toMatchObject(refused);
    await expect(send({ tamper: (b) => b.replace('300', '301') })).rejects.toMatchObject(refused);
    await expect(send({ timestamp: Date.now() - 60 * 60_000 })).rejects.toMatchObject(refused);
    const unsigned = { headers: new Headers(), rawBody: '{}' };
    await expect(deliver(s.core, 'stripe', unsigned)).rejects.toMatchObject(refused);
    expect(await s.quantities(s.player.id)).toEqual({});
  });

  test('TC-STR-04: まだ払われていない通知と、この仕組みの外の支払いでは、何も付かない', async () => {
    const s = await shop();
    const order = await s.order(s.player, 'stage2');
    await s.core.startCheckout(s.player.userId, order.id);
    const paid = s.captured(order);
    const unrelated = { status: 'ignored', reason: 'unrelated' };
    const notify = (object: Record<string, unknown>) => s.notify('charge.captured', object);
    expect(await notify({ ...paid, metadata: {} })).toEqual(unrelated);
    expect(await s.notify('customer.created', { object: 'customer' })).toEqual(unrelated);
    // 引き落とさずに枠を放したときも、返金と同じ種類の通知が届く。
    const released = { ...s.held(order), amount_refunded: order.amount };
    expect(await s.notify('charge.refunded', released)).toEqual(unrelated);
    // 額か通貨が注文と違えば、渡さずに人の確認へ回す。
    const mismatch = { status: 'needs_review', reason: 'amount_mismatch' };
    expect(await notify({ ...paid, amount_captured: 50 })).toEqual(mismatch);
    expect(await notify({ ...paid, currency: 'usd' })).toEqual(mismatch);
    expect(await s.quantities(s.player.id)).toEqual({});
  });

  test('TC-STR-05: 一部だけの返金は確認に回し、全額に達したら品を消す', async () => {
    const s = await shop();
    const order = await s.order(s.player, 'stage2');
    await s.core.startCheckout(s.player.userId, order.id);
    await s.notify('charge.captured', s.captured(order));
    expect(await s.notify('charge.refunded', s.charge(order, 100))).toMatchObject({
      ...{ status: 'needs_review', reason: 'amount_mismatch' },
    });
    expect(await s.quantities(s.player.id)).toEqual({ stage2: 1 });
    expect(await s.notify('charge.refunded', s.charge(order, 300))).toEqual({ status: 'applied' });
    expect(await s.quantities(s.player.id)).toEqual({});
  });

  test('TC-40-06: 返金が後から失敗した通知で品が戻り、もう一度返金できる', async () => {
    const past = { object: 'list', data: [{ status: 'failed', amount: 300 }] };
    const s = await shop((request) =>
      request.method === 'GET' && request.path === '/v1/refunds' ? Response.json(past) : undefined,
    );
    const order = await s.order(s.player, 'stage2');
    await s.core.startCheckout(s.player.userId, order.id);
    await s.notify('charge.captured', s.captured(order));
    const at = Date.now();
    await s.notify('charge.refunded', s.charge(order, 300), { timestamp: at - 60_000 });
    const failed = {
      ...{ id: 're_1', object: 'refund', status: 'failed', failure_reason: 'declined' },
      ...{ payment_intent: `pi_${order.id}`, amount: 300, currency: 'jpy', metadata: {} },
    };
    expect(await s.notify('refund.failed', failed, { timestamp: at - 30_000 })).toEqual({
      status: 'applied',
    });
    expect(await s.quantities(s.player.id)).toEqual({ stage2: 1 });

    await s.core.requestRefund(order.id, by());
    await s.giveBack(order);
    expect(s.requests.at(-1)).toMatchObject({ key: `refund-${order.id}-1-${TODAY}` });
    expect(await s.notify('charge.refunded', s.charge(order, 300), { timestamp: at })).toEqual({
      status: 'applied',
    });
    // この仕組みの外で受けた支払いの返金は、こちらに関係がない。
    expect(await s.notify('refund.failed', { ...failed, payment_intent: null })).toMatchObject({
      reason: 'unrelated',
    });
  });

  test.each([
    ['もう全額を返した', [{ status: 'succeeded', amount: 300 }], null],
    ['返している途中', [{ status: 'pending', amount: 300 }], null],
    ['一部だけ返した', [{ status: 'succeeded', amount: 100 }], { key: 1, amount: '200' }],
    ['前の返金が失敗した', [{ status: 'failed', amount: 300 }], { key: 1, amount: '300' }],
  ])('TC-STR-12: %sとき、足りない分だけを頼む', async (_, past, expected) => {
    const s = await shop((request) =>
      request.method === 'GET' && request.path === '/v1/refunds'
        ? Response.json({ object: 'list', data: past })
        : undefined,
    );
    const order = await s.order(s.player, 'stage2');
    await s.core.startCheckout(s.player.userId, order.id);
    await s.notify('charge.captured', s.captured(order));
    await s.giveBack(order);
    const asked = s.requests.filter((r) => r.method === 'POST' && r.path === '/v1/refunds');
    expect(asked.map(({ key, form }) => ({ key, amount: form.amount }))).toEqual(
      expected ? [{ ...expected, key: `refund-${order.id}-${expected.key}-${TODAY}` }] : [],
    );
  });

  test('TC-STR-06: Stripe が断っても注文は残り、もう一度始められる', async () => {
    let refuse = true;
    const s = await shop(() =>
      refuse
        ? Response.json(
            { error: { type: 'invalid_request_error', message: 'refused' } },
            { status: 400 },
          )
        : undefined,
    );
    const order = await s.order(s.player, 'stage2');
    await expect(s.core.startCheckout(s.player.userId, order.id)).rejects.toThrow('refused');
    refuse = false;
    expect((await s.core.startCheckout(s.player.userId, order.id)).action.type).toBe('stripe');
    expect(new Set(s.requests.map((r) => r.key)).size).toBe(1);
  });

  test('TC-STR-07: テスト用と本番用の鍵の混ざりと、鍵でない値を、起動のときに断る', () => {
    const create = (options: Partial<typeof keys>) => () =>
      new StripePaymentProvider({ ...keys, ...options });
    expect(create({ publishableKey: 'pk_live_x' })).toThrow('混ざっています');
    expect(create({ secretKey: 'pk_test_x', publishableKey: '' })).toThrow('鍵の形');
    expect(create({ secretKey: 'rk_test_x' })).not.toThrow();
  });

  test('TC-15-10: Stripe では、50円より安い回数を登録できない', async () => {
    const { core, developer, game } = await shop();
    const { items, products } = catalog;
    const save = (price: number) =>
      core.putProduct(developer, game.id, 'gacha', {
        items,
        product: { ...products.gacha, prices: { ...prices, 1: price } },
      });
    await expect(save(49)).rejects.toThrow('gacha: 1回49円は、1回の支払いの最低額(50円)');
    const saved = (await save(50)).find((p) => p.id === 'gacha');
    expect(saved).toMatchObject({
      options: [
        { draws: 1, price: 50, payable: true },
        { draws: 5, price: 50, payable: true },
        { draws: 30, price: 300, payable: true },
      ],
    });
  });
});

describe('Stripe から届く、申し立てと不正利用の警告', () => {
  const dispute = (order: { id: string }, status: string, due_by: number | null = null) => ({
    ...{ object: 'dispute', payment_intent: `pi_${order.id}`, status },
    evidence_details: { due_by, has_evidence: false, past_due: false, submission_count: 0 },
  });
  const paidOrder = async (product: string, draws?: number) => {
    const s = await shop();
    const order = await s.order(s.player, product, draws === undefined ? {} : { draws });
    await s.core.startCheckout(s.player.userId, order.id);
    await s.notify('charge.captured', s.captured(order));
    const items = () => s.quantities(s.player.id);
    const status = async () => (await s.core.getOrder(order.id, { playerId: s.player.id })).status;
    return { ...s, order, items, status };
  };

  test.each(['won', 'warning_closed'])(
    'TC-STR-09: 申し立ての間は品を止め、%s で終われば戻す',
    async (result) => {
      const s = await paidOrder('stage2');
      await s.notify('charge.dispute.created', dispute(s.order, 'needs_response'));
      expect([await s.status(), await s.items()]).toEqual(['disputed', {}]);
      await s.notify('charge.dispute.closed', dispute(s.order, result));
      expect([await s.status(), await s.items()]).toEqual(['paid', { stage2: 1 }]);
    },
  );

  test.each([
    ['期限の秒', 1_930_000_000, '2031-02-27T23:06:40.000Z'],
    ['反論を受け付けないときの0', 0, null],
    ['期限なし', null, null],
  ])('TC-39-05: 申し立ての期限を受け取る(%s)', async (_, dueBy, respondBy) => {
    const s = await paidOrder('stage2');
    await s.notify('charge.dispute.created', dispute(s.order, 'needs_response', dueBy));
    const todos = await s.core.listTodos();
    expect(todos.find((todo) => 'orderId' in todo && todo.orderId === s.order.id)).toMatchObject({
      ...{ kind: 'dispute', respondBy, until: respondBy },
    });
  });

  test('TC-39-11: 期限の欄がまるごと欠けていても、品は止める', async () => {
    const s = await paidOrder('stage2');
    const bare = { ...dispute(s.order, 'needs_response'), evidence_details: undefined };
    await s.notify('charge.dispute.created', bare);
    expect([await s.status(), await s.items()]).toEqual(['disputed', {}]);
  });

  test('TC-STR-10: 負けたら品を消し、知らない終わり方では止めたままにする', async () => {
    const s = await paidOrder('stage2');
    await s.notify('charge.dispute.created', dispute(s.order, 'needs_response'));
    await s.notify('charge.dispute.closed', dispute(s.order, 'something_new'));
    expect(await s.status()).toBe('disputed');
    await s.notify('charge.dispute.closed', dispute(s.order, 'lost'));
    expect([await s.status(), await s.items()]).toEqual(['refunded', {}]);
  });

  test('TC-267-20: 一部だけの申し立てでは、Stripe に書かれた額だけを売上から引く。通貨が違えば全額とみる', async () => {
    for (const [currency, left] of [
      ['jpy', 250],
      ['usd', 0],
    ] as const) {
      const s = await paidOrder('stage2');
      const part = { id: `du_${s.order.id}`, amount: 50, currency };
      await s.notify('charge.dispute.created', {
        ...{ ...dispute(s.order, 'needs_response'), ...part },
      });
      const todos = await s.core.listTodos();
      expect(todos.find((todo) => 'orderId' in todo && todo.orderId === s.order.id)).toMatchObject({
        amount: 50,
      });
      await s.notify('charge.dispute.closed', { ...dispute(s.order, 'lost'), ...part });
      const balance = await s.core.ledgerBalance(`game:${s.player.gameId}:unallocated`);
      expect([await s.status(), 0 - balance]).toEqual(['refunded', left]);
    }
  });

  test('TC-STR-11: 少額の支払いに不正利用の警告が来たら、返金すると決める。サーバーからは返金を頼まない', async () => {
    const s = await paidOrder('stage2');
    const warning = { object: 'radar.early_fraud_warning', payment_intent: `pi_${s.order.id}` };
    await s.notify('radar.early_fraud_warning.created', warning);
    expect(await s.refundsAsked()).toEqual([{ orderId: s.order.id, amount: 300 }]);
    expect(s.requests.filter(({ path }) => path === '/v1/refunds')).toEqual([]);
  });
});

/** Stripe に、カードを残すことと外すことを頼む形。 */
import Stripe from 'stripe';
import { expect, test } from 'vitest';
import { StripePaymentProvider } from '@game-api/payments';

const KEYS = {
  ...{ secretKey: 'sk_test_only', publishableKey: 'pk_test_only' },
  webhookSecret: 'whsec_test_only',
};

interface Asked {
  call: string;
  form: Record<string, string>;
}

/** 依頼を控え、決まった形で返す Stripe の代わり。通信はしない。 */
function company(respond: (asked: Asked) => unknown) {
  const asked: Asked[] = [];
  const fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const form = new URLSearchParams(init?.method === 'POST' ? (init.body as string) : url.search);
    const one = {
      call: `${init?.method ?? 'GET'} ${url.pathname.replace('/v1/', '')}`,
      form: Object.fromEntries(form),
    };
    asked.push(one);
    const body = respond(one);
    return Promise.resolve(body instanceof Response ? body : Response.json(body ?? {}));
  };
  const provider = new StripePaymentProvider({ ...KEYS, fetch: fetch });
  return { provider, asked };
}
const list = (data: unknown[], has_more = false) => ({ object: 'list', data, has_more });
const gone = () =>
  Response.json(
    { error: { type: 'invalid_request_error', code: 'resource_missing', message: 'ない' } },
    { status: 404 },
  );
const INPUT = {
  ...{ orderId: 'o1', developerId: 'd1', amount: 300, currency: 'JPY' as const, description: '券' },
  ...{ expiresAt: new Date(Date.now() + 45 * 60_000), locale: 'ja' as const },
};
const session = { id: 'cs_1', client_secret: 'secret', expires_at: 2_000_000_000 };
const cardFields = (form: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(form).filter(([name]) =>
      /^(customer|saved_payment|custom_text|wallet|payment_intent_data\[setup)/.test(name),
    ),
  );

test('TC-215-41: 残すかを聞く画面では顧客を作り、欄の下に使い道を書く。残したカードの画面では、そのカードだけを出し、消す欄も足す欄も出さない', async () => {
  const s = company(() => session);
  await s.provider.createCheckout({ ...INPUT, card: { kind: 'offer', note: '使い道' } });
  await s.provider.createCheckout({ ...INPUT, card: { kind: 'saved', customer: 'cus_1' } });
  await s.provider.createCheckout(INPUT);
  const link = { 'wallet_options[link][display]': 'never' };
  expect(s.asked.map(({ form }) => cardFields(form))).toEqual([
    {
      ...link,
      customer_creation: 'always',
      'saved_payment_method_options[payment_method_save]': 'enabled',
      'custom_text[submit][message]': '使い道',
    },
    {
      ...link,
      customer: 'cus_1',
      'saved_payment_method_options[allow_redisplay_filters][0]': 'always',
      'saved_payment_method_options[payment_method_save]': 'disabled',
      'saved_payment_method_options[payment_method_remove]': 'disabled',
    },
    link,
  ]);
  // どの画面でも、毎回、本人確認を頼む。
  for (const { form } of s.asked)
    expect(form['payment_method_options[card][request_three_d_secure]']).toBe('any');
});

test('TC-215-42: 残すと選んだカードだけを読む。顧客がもうなければ、ないと答え、つながらなければ失敗にする', async () => {
  const card = { brand: 'visa', last4: '4242', exp_year: 2030, exp_month: 8 };
  let answer: () => unknown = () => list([{ id: 'pm_1', card }]);
  const s = company(() => answer());
  expect(await s.provider.savedCard('cus_1')).toEqual({
    ...{ brand: 'visa', last4: '4242', expiresYear: 2030, expiresMonth: 8 },
  });
  expect(s.asked[0]).toMatchObject({
    call: 'GET customers/cus_1/payment_methods',
    form: { allow_redisplay: 'always', type: 'card' },
  });
  answer = () => list([]);
  expect(await s.provider.savedCard('cus_1')).toBeNull();
  answer = gone;
  expect(await s.provider.savedCard('cus_1')).toBeNull();
  answer = () => Response.json({ error: { type: 'authentication_error' } }, { status: 401 });
  await expect(s.provider.savedCard('cus_1')).rejects.toThrow(Stripe.errors.StripeError);
});

test('TC-215-43: 外すときは、残すと選ばなかったカードも全部外してから、顧客の名前などを空にし、印を付ける。途中で断られたら、印を付けない', async () => {
  let isDown = false;
  const s = company(({ call, form }) => {
    if (call === 'GET customers/cus_1/payment_methods')
      return form.starting_after
        ? list([{ id: 'pm_3' }])
        : list([{ id: 'pm_1' }, { id: 'pm_2' }], true);
    if (!isDown && call.includes('pm_1')) return gone();
    if (isDown && call.includes('pm_2'))
      return Response.json({ error: { type: 'authentication_error' } }, { status: 401 });
    return {};
  });
  await s.provider.forgetCards('cus_1');
  const writes = () => s.asked.filter(({ call }) => call.startsWith('POST'));
  expect(writes()).toEqual([
    ...['pm_1', 'pm_2', 'pm_3'].map((id) => ({
      call: `POST payment_methods/${id}/detach`,
      form: {},
    })),
    {
      call: 'POST customers/cus_1',
      form: {
        // 空の文字を渡すと、その項目が消える。顧客の記録は、返金のために残す。
        ...{ name: '', email: '', phone: '', address: '', shipping: '' },
        'metadata[cards]': 'forgotten',
      },
    },
  ]);
  expect(s.asked[0]?.form.allow_redisplay).toBeUndefined();
  s.asked.length = 0;
  isDown = true;
  await expect(s.provider.forgetCards('cus_1')).rejects.toThrow(Stripe.errors.StripeError);
  expect(writes().map(({ call }) => call)).not.toContain('POST customers/cus_1');
  // もうない顧客は、外し終えたものとみなす。
  await company(gone).provider.forgetCards('cus_2');
});

test('TC-215-44: この仕組みの支払いでできて、まだカードを外していない顧客だけを探す', async () => {
  const paid = (customer: unknown, metadata: object = { order_id: 'o1' }) => ({
    ...{ id: `cs_${Math.random()}`, customer, metadata },
  });
  const person = (id: string, metadata: object = {}) => ({ id, metadata });
  const s = company(() =>
    list([
      ...[paid(person('cus_1')), paid(person('cus_1')), paid(null)],
      ...[paid(person('cus_2', { cards: 'forgotten' })), paid(person('cus_3'), {})],
      paid({ id: 'cus_4', deleted: true }),
    ]),
  );
  const range = { since: new Date(1_000_000), until: new Date(2_000_000) };
  expect(await s.provider.listCustomers(range)).toEqual(['cus_1']);
  expect(s.asked[0]).toMatchObject({
    call: 'GET checkout/sessions',
    form: { status: 'complete', 'created[gte]': '1000', 'created[lt]': '2000' },
  });
});

test('TC-215-45: 枠を押さえた知らせから、本人確認の結果と、できた顧客を読む', async () => {
  const { provider } = company(() => ({}));
  const read = async (card: object, customer: unknown) => {
    const payload = JSON.stringify({
      ...{ id: 'evt_1', object: 'event', type: 'charge.succeeded', created: 1 },
      data: {
        object: {
          ...{
            object: 'charge',
            id: 'ch_1',
            payment_intent: 'pi_1',
            captured: false,
            currency: 'jpy',
          },
          ...{ amount: 300, amount_captured: 0, amount_refunded: 0, metadata: { order_id: 'o1' } },
          payment_method_details: { type: 'card', card: { country: 'JP', ...card } },
          customer,
        },
      },
    });
    const signature = await new Stripe('sk_test_only').webhooks.generateTestHeaderStringAsync({
      ...{ payload, secret: KEYS.webhookSecret },
    });
    return provider.parseEvent({
      headers: new Headers({ 'stripe-signature': signature }),
      rawBody: payload,
    });
  };
  const done = { three_d_secure: { result: 'authenticated' } };
  expect(await read(done, 'cus_1')).toMatchObject({
    ...{ type: 'payment.authorized', authentication: 'authenticated', customer: 'cus_1' },
  });
  expect(await read({ three_d_secure: null }, { id: 'cus_2' })).toMatchObject({
    ...{ authentication: null, customer: 'cus_2' },
  });
  expect(await read({}, null)).toMatchObject({ authentication: null, customer: null });
});

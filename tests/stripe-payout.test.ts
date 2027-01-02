/** Stripe Connect での振込。Stripe の代わりを置き、送る依頼の形と、二重に送らないことを確かめる。 */
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { describe, expect, onTestFinished, test } from 'vitest';
import {
  BalanceShortError,
  BankGoneError,
  canMoveMoney,
  RefundRefusedError,
  StripePayoutProvider,
  StripePayoutSender,
  TransferMismatchError,
} from '@game-api/payments';
import { createHarness, temporaryHarness } from './support/harness.ts';
import { CardPayments, createService } from './support/service.ts';
import { notifyPayout } from './support/notify.ts';

const keys = {
  ...{ secretKey: 'sk_test_only', publishableKey: 'pk_test_only' },
  ...{ webhookSecret: 'whsec_payouts', accountWebhookSecret: 'whsec_accounts' },
};
const signer = new Stripe('sk_test_only');

interface StripeRequest {
  method: string;
  path: string;
  key: string | null;
  account: string | null;
  body: string;
}
type Item = Record<string, unknown>;

/** Stripe の残高と振込の代わり。冪等キーは覚えないので、日をまたいだやり直しと同じになる。 */
function fakeConnect() {
  const requests: StripeRequest[] = [];
  const transfers: Item[] = [];
  const payouts: Item[] = [];
  const newAccount = `acct_${randomUUID()}`;
  const flags = {
    capability: 'active',
    resolution: 'provide_info',
    failPayout: false,
    isBankGone: false,
    goneCode: 'resource_missing',
    schedule: 'daily',
    /** 送金の頼みを断る。 */
    refusal: null as string | null,
    refusalType: 'invalid_request_error',
    /** 開発者のアカウントを、もう見られない。 */
    isClosed: false,
  };
  const bank = (id: string, isDefault: boolean): Item => ({
    ...{ id, object: 'bank_account', default_for_currency: isDefault },
    ...{ account_holder_name: 'ヤマダ ハナ', bank_name: 'STRIPE TEST BANK', last4: '1234' },
    fingerprint: id.replace('ba_', 'fp_'),
  });
  const banks = [bank('ba_other', false), bank('ba_main', true)];
  const state = { ...flags, banks };
  const created = (form: Record<string, string>, id: string): Item => ({
    ...{ id, amount: Number(form.amount), currency: form.currency },
    ...{ transfer_group: form.transfer_group, destination: form.destination },
    ...{ source_transaction: null, reversed: false },
    metadata: { payout_id: form['metadata[payout_id]'], payout_key: form['metadata[payout_key]'] },
  });
  const answer = ({ method, path, body }: StripeRequest, query: URLSearchParams): Item => {
    const form = Object.fromEntries(new URLSearchParams(body));
    const list = (data: Item[]) => ({ object: 'list', data, has_more: false, url: path });
    if (path.endsWith('/external_accounts')) return list(state.banks);
    if (path.endsWith('/reversals')) {
      const moved = transfers.find(({ id }) => path.includes(`/${String(id)}/`));
      return Object.assign(moved ?? {}, { reversed: true });
    }
    switch (`${method} ${path}`) {
      case 'POST /v1/transfers':
        if (state.refusal)
          return {
            error: { type: state.refusalType, code: state.refusal, message: 'refused' },
          };
        transfers.push(created(form, `tr_${transfers.length}`));
        return transfers.at(-1) ?? {};
      case 'GET /v1/transfers':
        return list(transfers.filter((t) => t.transfer_group === query.get('transfer_group')));
      case 'POST /v1/payouts':
        if (state.isBankGone && form.destination) {
          const error = { type: 'invalid_request_error', code: state.goneCode };
          return { error: { ...error, param: 'destination', message: 'No such external account' } };
        }
        if (state.failPayout) throw new Error('connection reset');
        payouts.unshift(created(form, `po_${payouts.length}`));
        return payouts[0] ?? {};
      case 'GET /v1/payouts':
        return state.isClosed
          ? { error: { type: 'invalid_request_error', code: 'account_invalid', message: 'closed' } }
          : list(payouts);
      case 'POST /v1/account_sessions':
        return { client_secret: `secret_${requests.length}` };
      case 'POST /v1/balance_settings':
        state.schedule = form['payments[payouts][schedule][interval]'] ?? '';
        return {};
      case 'GET /v1/balance_settings':
        return { payments: { payouts: { schedule: { interval: state.schedule } } } };
      default: {
        const status = state.capability;
        const status_details =
          status === 'active' ? [] : [{ code: 'x', resolution: state.resolution }];
        const capability = { status, status_details };
        return {
          ...{ id: path.split('/')[4] ?? newAccount, object: 'v2.core.account' },
          identity: {
            individual: {
              ...{ given_name: '花', surname: '山田' },
              script_names: { kana: { given_name: 'ハナ', surname: 'ヤマダ' } },
            },
          },
          configuration: {
            recipient: {
              capabilities: {
                stripe_balance: { stripe_transfers: capability, payouts: capability },
              },
            },
          },
        };
      }
    }
  };
  const fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    const request = {
      ...{ method: init?.method ?? 'GET', path: url.pathname, body: (init?.body ?? '') as string },
      ...{ key: headers.get('idempotency-key'), account: headers.get('stripe-account') },
    };
    requests.push(request);
    // eslint-disable-next-line @typescript-eslint/require-await
    return (async () => {
      const body = answer(request, url.searchParams);
      return Response.json(body, { status: 'error' in body ? 400 : 200 });
    })();
  };
  const provider = new StripePayoutProvider({ ...keys, fetch });
  const sender = new StripePayoutSender({ ...keys, fetch });
  return { provider, sender, requests, transfers, payouts, state };
}

/** 会社の口座の動きの代わり。本物と同じく新しい順に、1ページに2件ずつ返し、続きは番号で頼ませる。 */
function fakeRecords(secretKey = keys.secretKey) {
  const requests: { method: string; path: string; key: string | null; form: URLSearchParams }[] =
    [];
  const state = {
    moves: [] as Item[],
    sessions: [] as Item[],
    refunds: [] as Item[],
    /** 返金と送金の頼みへの、断り方。 */
    refusal: null as { status: number; type: string; code?: string } | null,
  };
  const fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const form = new URLSearchParams((init?.body ?? '') as string);
    const key = new Headers(init?.headers).get('idempotency-key');
    const [method, path] = [init?.method ?? 'GET', url.pathname];
    requests.push({ method, path, key, form });
    const list = (data: Item[]) => {
      const payment = url.searchParams.get('payment_intent');
      const from = Number(url.searchParams.get('created[gte]') ?? 0);
      const found = data.filter(
        (item) => Number(item.created) >= from && (!payment || item.payment_intent === payment),
      );
      const next = url.searchParams.get('starting_after');
      const start = next ? found.findIndex(({ id }) => id === next) + 1 : 0;
      const has_more = found.length > start + 2;
      return { object: 'list', url: path, data: found.slice(start, start + 2), has_more };
    };
    const answer = () => {
      if (path === '/v1/balance_transactions') {
        // 中身を一緒に頼まなければ、番号しか返らない。
        expect(url.searchParams.getAll('expand[0]')).toEqual(['data.source']);
        return Response.json(
          list(state.moves.toSorted((x, y) => Number(y.created) - Number(x.created))),
        );
      }
      if (path === '/v1/checkout/sessions') return Response.json(list(state.sessions));
      if (state.refusal && (method === 'POST' || path === '/v1/transfers')) {
        const { status, type, code } = state.refusal;
        return Response.json({ error: { type, code, message: 'refused' } }, { status });
      }
      if (path === '/v1/transfers') return Response.json(list([]));
      if (path === '/v1/refunds' && method === 'POST') {
        const amount = Number(form.get('amount'));
        const moved = { id: 'txn_new', amount: -amount };
        return Response.json({ id: 're_new', amount, created: 9, balance_transaction: moved });
      }
      if (path === '/v1/refunds') return Response.json(list(state.refunds));
      throw new Error(`頼まれるはずのないもの ${path}`);
    };
    // eslint-disable-next-line @typescript-eslint/require-await
    return (async () => answer())();
  };
  const time = (day: number) => Date.UTC(2027, 0, day) / 1_000;
  const move = (type: string, day: number, amount: number, source: Item | null, more: Item = {}) =>
    state.moves.push({
      ...{ id: `txn_${state.moves.length}`, object: 'balance_transaction', type, amount, source },
      ...{ created: time(day), currency: 'jpy', exchange_rate: null, fee: 0, ...more },
    });
  /** day 日に払った、1,000円の支払い。引き落とし、支払いの画面、口座の動きの中身を、それぞれ替えられる。 */
  const sell = (name: string, day: number, { charge = {}, session = {}, moved = {} } = {}) => {
    const payment_intent = `pi_${name}`;
    const { type = 'charge', ...line } = moved as { type?: string };
    move(
      type,
      day,
      1_000,
      {
        ...{ id: `ch_${name}`, object: 'charge', payment_intent, currency: 'jpy' },
        ...{ amount: 1_000, amount_captured: 1_000, status: 'succeeded', captured: true },
        ...{ livemode: secretKey.includes('live'), payment_method_details: { type: 'card' } },
        ...{ transfer_data: null, on_behalf_of: null, application_fee_amount: null },
        // 支払いのあとで変えられる欄。判定に使ってはいけない。
        ...{ source_transfer: null, metadata: { order_id: 'forged' }, ...charge },
      },
      { fee: 36, ...line },
    );
    state.sessions.push({
      ...{ id: `cs_${name}`, object: 'checkout.session', created: time(day), payment_intent },
      ...{ client_reference_id: `${name}.maker`, currency: 'jpy', amount_total: 1_000 },
      ...{ mode: 'payment', metadata: { order_id: 'forged' }, ...session },
    });
  };
  const options = { ...keys, secretKey, publishableKey: secretKey.replace(/^.k/, 'pk'), fetch };
  const sender = new StripePayoutSender(options);
  const listed = (day: number, known: string[] = []) =>
    sender.listMoney(new Date(time(day) * 1_000), (id) => Promise.resolve(known.includes(id)));
  return { sender, options, requests, state, sell, move, time, listed };
}

const signed = (payload: Item, secret: string) => {
  const rawBody = JSON.stringify(payload);
  const signature = signer.webhooks.generateTestHeaderString({ payload: rawBody, secret });
  return { headers: new Headers({ 'stripe-signature': signature }), rawBody };
};
const payoutEvent = (type: string, payoutId: string | undefined, secret = keys.webhookSecret) =>
  signed(
    {
      ...{ id: `evt_${randomUUID()}`, object: 'event', type },
      data: {
        object: {
          id: 'po_1',
          metadata: payoutId ? { payout_id: payoutId, payout_key: 'key' } : {},
        },
      },
    },
    secret,
  );
const accountEvent = (reference: string, secret = keys.accountWebhookSecret) =>
  signed(
    {
      ...{ id: `evt_${randomUUID()}`, object: 'v2.core.event' },
      type: 'v2.core.account[configuration.recipient].capability_status_updated',
      related_object: { id: reference, type: 'v2.core.account', url: '/v2/core/accounts/x' },
    },
    secret,
  );

const send = {
  payoutId: randomUUID(),
  account: 'acct_1',
  amount: 5_000,
  currency: 'JPY',
  bankId: 'ba_main',
} as const;

describe('Stripe での振込', () => {
  test('TC-SPO-01: 登録では、日本の受け取り専用の口座を作り、続きからは作り直さない', async () => {
    const { provider, requests } = fakeConnect();
    const input = {
      developerId: randomUUID(),
      email: 'dev@example.com',
      country: 'JP',
      collectsBank: true,
    };
    const { reference, action } = await provider.startOnboarding({ ...input, reference: null });
    expect(action).toMatchObject({ type: 'stripe', publishableKey: 'pk_test_only' });
    const [create, session] = requests;
    expect(JSON.parse(create?.body ?? '')).toMatchObject({
      ...{ contact_email: 'dev@example.com', dashboard: 'none', identity: { country: 'jp' } },
      configuration: {
        recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } },
      },
    });
    expect(create?.key).toBe(`account-${input.developerId}`);
    expect(session?.path).toBe('/v1/account_sessions');
    const collects = '[external_account_collection]=true';
    expect(decodeURIComponent(session?.body ?? '')).toContain(collects);

    await provider.startOnboarding({ ...input, reference, collectsBank: false });
    expect(requests.slice(2).map(({ path }) => path)).toEqual(['/v1/account_sessions']);
    expect(decodeURIComponent(requests[2]?.body ?? '')).not.toContain(collects);
  });

  test('TC-117-14: 口座を替える入力欄は、登録とは別の部品で開き、初めの登録の続きでは口座の欄を出さない', async () => {
    const { provider, requests } = fakeConnect();
    expect(await provider.startBankChange('acct_1')).toMatchObject({
      ...{ type: 'stripe', component: 'account-management', clientSecret: 'secret_1' },
    });
    const body = decodeURIComponent(requests[0]?.body ?? '');
    expect(body).toContain('components[account_management][enabled]=true');
    expect(body).toContain('[external_account_collection]=true');
    expect(body).toContain('account=acct_1');
  });

  test('TC-117-18: 口座の出し入れの知らせが届くと、その人の口座を聞き直す', async () => {
    const { provider } = fakeConnect();
    const event = (account?: string) =>
      signed(
        {
          ...{ id: 'evt_bank', object: 'event', type: 'account.external_account.updated' },
          ...{ data: { object: { id: 'ba_2', object: 'bank_account' } }, account },
        },
        keys.webhookSecret,
      );
    expect(await provider.parseEvent(event('acct_1'))).toEqual({
      ...{ id: 'evt_bank', type: 'account.updated', reference: 'acct_1' },
    });
    expect(await provider.parseEvent(event())).toBeNull();
  });

  test('TC-SPO-02: 受け取りと銀行への振込の両方が使えて、初めて振り込める状態になる', async () => {
    const { provider, state } = fakeConnect();
    expect(await provider.getAccount('acct_1')).toEqual({
      status: 'ready',
      name: 'ヤマダ ハナ',
      bank: {
        ...{ id: 'ba_main', holder: 'ヤマダ ハナ', label: 'STRIPE TEST BANK 下4桁 1234' },
        last4: '1234',
        fingerprint: 'fp_main',
      },
    });
    state.capability = 'restricted';
    state.banks = [];
    expect(await provider.getAccount('acct_1')).toMatchObject({ status: 'incomplete', bank: null });
    state.resolution = 'contact_stripe';
    expect(await provider.getAccount('acct_1')).toMatchObject({ status: 'restricted' });
  });

  test('TC-SPO-03: 冪等キーが忘れられたあとに同じ依頼が来ても、もう一度は送らない', async () => {
    const { sender, transfers, payouts, state } = fakeConnect();
    await sender.send({ ...send, key: 'first' });
    await sender.send({ ...send, key: 'first' });
    expect(transfers).toMatchObject([{ amount: 5_000, currency: 'jpy', destination: 'acct_1' }]);
    expect(payouts).toMatchObject([{ amount: 5_000, currency: 'jpy' }]);
    // 残高に残った分が、自動で別の口座へ送られないように、先に切ってある。
    expect(state.schedule).toBe('manual');
    // 同じ振込として、違う額や、違う人へは送らない。
    for (const other of [{ amount: 4_999 }, { account: 'acct_2' }])
      await expect(sender.send({ ...send, ...other, key: 'first' })).rejects.toBeInstanceOf(
        TransferMismatchError,
      );
    // 前の依頼のお金を戻す前に、次の依頼を送ることはない。
    await expect(sender.send({ ...send, key: 'second' })).rejects.toBeInstanceOf(
      TransferMismatchError,
    );
    const first = { ...send, key: 'first' };
    expect([await sender.takeBack(first), await sender.takeBack(first)]).toEqual([true, true]);
    // この依頼で送っていなければ、戻る動きは出ないので、そう答える。
    expect(await sender.takeBack({ ...send, key: 'second' })).toBe(false);
    await sender.send({ ...send, key: 'second' });
    expect(transfers.map(({ reversed }) => reversed)).toEqual([true, false]);
    expect(payouts).toHaveLength(2);
    // 同じ振込として、戻していない送金がもう1つあるか、支払いと一緒に分けられた送金なら、使わない。
    transfers.push({ ...transfers[1], id: 'tr_x' });
    await expect(sender.send({ ...send, key: 'second' })).rejects.toBeInstanceOf(
      TransferMismatchError,
    );
    transfers.splice(1, 2, { ...transfers[1], source_transaction: 'ch_1' });
    await expect(sender.takeBack({ ...send, key: 'second' })).rejects.toBeInstanceOf(
      TransferMismatchError,
    );
  });

  test('TC-117-32: 確かめた口座を名指しして送り、その口座がもうなければ、送らずに伝える', async () => {
    const { sender, payouts, state } = fakeConnect();
    state.isBankGone = true;
    await expect(sender.send({ ...send, key: 'first' })).rejects.toBeInstanceOf(BankGoneError);
    state.goneCode = 'bank_account_unusable';
    await expect(sender.send({ ...send, key: 'first' })).rejects.toBeInstanceOf(BankGoneError);
    expect(payouts).toEqual([]);
    state.isBankGone = false;
    await sender.takeBack({ ...send, key: 'first' });
    await sender.send({ ...send, key: 'second' });
    expect(payouts).toMatchObject([{ destination: 'ba_main' }]);
  });

  test('TC-161-53: 会社の残高が足りないことと、相手の都合で送れないことを見分ける', async () => {
    const { sender, transfers, payouts, state } = fakeConnect();
    state.refusal = 'balance_insufficient';
    await expect(sender.send({ ...send, key: 'k' })).rejects.toBeInstanceOf(BalanceShortError);
    state.refusal = 'insufficient_capabilities_for_transfer';
    await expect(sender.send({ ...send, key: 'k' })).rejects.toBeInstanceOf(BankGoneError);
    // 同じ依頼が処理中か、前と中身が違うという答えは、断られたことにしない。前の送金が届いているかもしれない。
    state.refusalType = 'idempotency_error';
    const error = await sender.send({ ...send, key: 'k' }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(BankGoneError);
    expect([transfers, payouts]).toEqual([[], []]);
    // 閉じたアカウントの結果を聞いても、ほかの人の分まで止めないように、見分けられる誤りにする。
    state.isClosed = true;
    await expect(sender.resultOf({ ...send, key: 'k' })).rejects.toBeInstanceOf(BankGoneError);
  });

  test('TC-SPO-04: 残高へ移したあとで通信が切れても、続きから送れる', async () => {
    const { sender, transfers, payouts, state } = fakeConnect();
    state.failPayout = true;
    await expect(sender.send({ ...send, key: 'first' })).rejects.toThrow();
    state.failPayout = false;
    await sender.send({ ...send, key: 'first' });
    expect([transfers.length, payouts.length]).toEqual([1, 1]);
  });

  test('TC-161-82: 記録で見つけてある送金は、会社の一覧に出ていなくても、二度は送らない', async () => {
    const { sender, transfers, payouts } = fakeConnect();
    await sender.send({ ...send, key: 'known', isMoved: true });
    expect([transfers.length, payouts.length]).toEqual([0, 1]);
  });

  test('TC-161-27: 円で、カードで、押さえた額までを引き落とし、だれとも分けていない支払いだけを、売上として読む', async () => {
    const { sell, listed, time, requests } = fakeRecords();
    sell('whole', 3);
    const at = new Date(time(3) * 1_000);
    const sale = { type: 'sale', paymentId: 'pi_whole', order: 'whole', developer: 'maker' };
    expect(await listed(2)).toEqual([{ ...sale, id: 'txn_0', at, amount: 1_000, fee: 36 }]);
    // もう控えにあるものは、支払いの画面を引き直さない。
    requests.splice(0);
    expect(await listed(2, ['pi_whole'])).toEqual([]);
    expect(requests.map(({ path }) => path)).toEqual(['/v1/balance_transactions']);
    expect(await listed(4)).toEqual([]);

    const shapes: [name: string, more: Parameters<typeof sell>[2], wrong: string | null][] = [
      ['ほかの通貨', { charge: { currency: 'usd' } }, '通貨'],
      ['ほかの通貨の画面', { session: { currency: 'usd' } }, '通貨'],
      ['両替した動き', { moved: { exchange_rate: 1.5 } }, '通貨'],
      ['円でない口座の動き', { moved: { currency: 'usd' } }, '通貨'],
      ['動いた額と違う引き落とし', { charge: { amount_captured: 400 } }, '額'],
      ['頼んだ額と違う', { session: { amount_total: 400 } }, '額'],
      ['請求した額と違う', { charge: { amount: 2_000 } }, '額'],
      ['終わっていない', { charge: { status: 'pending' } }, '状態'],
      ['引き落としていない', { charge: { captured: false } }, '状態'],
      ['本番の鍵でないのに本番の支払い', { charge: { livemode: true } }, '状態'],
      ['カードでない', { charge: { payment_method_details: { type: 'konbini' } } }, '払い方'],
      ['カードでない動き', { moved: { type: 'payment' } }, '払い方'],
      ['定期の支払い', { session: { mode: 'subscription' } }, '払い方'],
      ['だれかと分ける', { charge: { transfer_data: { destination: 'acct_x' } } }, '別の口座'],
      ['だれかの代わり', { charge: { on_behalf_of: 'acct_x' } }, '別の口座'],
      ['手数料だけを取る', { charge: { application_fee_amount: 1 } }, '別の口座'],
      ['ほかの口座から', { charge: { source_transfer: 'tr_x' } }, '別の口座'],
      ['番号の形が違う', { session: { client_reference_id: 'only-order' } }, '番号'],
      ['番号がない', { session: { client_reference_id: null } }, null],
      ['PaymentIntent がない', { charge: { payment_intent: null } }, null],
    ];
    for (const [name, more, wrong] of shapes) {
      const fake = fakeRecords();
      fake.sell('one', 3, more);
      expect(await fake.listed(2), name).toMatchObject([
        wrong
          ? { type: 'odd', paymentId: 'pi_one', why: `形の違う支払い: pi_one（${wrong}）` }
          : { type: 'other', name: 'この仕組みの外の支払い' },
      ]);
    }
    const live = fakeRecords('rk_live_only');
    live.sell('one', 3);
    expect(await live.listed(2)).toMatchObject([{ type: 'sale' }]);
  });

  test('TC-262-01: 押さえた額より少なく引き落とした支払いは、引き落とした額の売上として読む。多ければ売上にしない', async () => {
    const { sell, listed } = fakeRecords();
    const held = { session: { amount_total: 500 }, moved: { amount: 350, fee: 13 } };
    sell('less', 3, { ...held, charge: { amount: 500, amount_captured: 350 } });
    sell('more', 4, {
      session: { amount_total: 300 },
      ...{ charge: { amount: 300, amount_captured: 350 }, moved: { amount: 350 } },
    });
    expect(await listed(1)).toMatchObject([
      { type: 'sale', order: 'less', developer: 'maker', amount: 350, fee: 13 },
      { type: 'odd', paymentId: 'pi_more', why: expect.stringContaining('額') as string },
    ]);
  });

  test('TC-262-02: 返金は、頼まれた合計に足りない分だけを頼む。もう届いていれば頼まない', async () => {
    const { sender, requests, state } = fakeRecords();
    const payment = { order: 'o', paymentId: 'pi_o', sale: 1_000 };
    const asked = () =>
      requests.flatMap(({ method, form }) => (method === 'POST' ? [form.get('amount')] : []));
    const past = (id: string, amount: number) => ({
      ...{ id, created: 1, payment_intent: 'pi_o', amount, status: 'succeeded' },
      balance_transaction: { id: `txn_${id}`, amount: -amount },
    });
    const first = { ...payment, total: 300, amount: 300 };
    await sender.refund(first);
    expect(asked()).toEqual(['300']);
    // 前の返金がまだ一覧に出ていなくても、今回の分より多くは頼まない。
    await sender.refund({ ...payment, total: 500, amount: 200 });
    expect(asked()).toEqual(['300', '200']);
    state.refunds = [past('re_1', 300)];
    expect(await sender.refund(first)).toMatchObject([{ amount: -300 }]);
    expect(asked()).toEqual(['300', '200']);
    await sender.refund({ ...payment, total: 500, amount: 200 });
    // 引き落とした額より多くは返さない。
    await sender.refund({ ...payment, total: 2_000, amount: 1_700 });
    expect(asked()).toEqual(['300', '200', '200', '700']);
  });

  test('TC-161-28: 返金と申し立ては、引かれた額と戻った額で読む。知らない出金と、読めない動きは、そう伝える', async () => {
    const { move, listed, sell } = fakeRecords();
    const refund = { id: 're_1', object: 'refund', payment_intent: 'pi_a' };
    const dispute = { id: 'dp_1', object: 'dispute', payment_intent: 'pi_a' };
    move('refund', 5, -300, refund);
    move('refund_failure', 6, 300, refund);
    move('adjustment', 7, -1_000, dispute, { fee: 1_500 });
    move('adjustment', 8, 1_000, dispute);
    move('refund', 9, -300, refund, { currency: 'usd' });
    move('adjustment', 10, -1, null);
    move('connect_collection_transfer', 11, -500, null);
    move('payout', 12, -9_000, { id: 'po_1', object: 'payout' });
    move('topup', 13, 9_000, null);
    // 送金が戻った動きは、どの送金の分かを読む。
    move('transfer_refund', 14, 900, {
      id: 'trr_1',
      object: 'transfer_reversal',
      transfer: 'tr_1',
    });
    move('transfer_failure', 14, 900, { id: 'tr_2', object: 'transfer' });
    move('transfer_refund', 14, 900, null);
    // 同じ時刻なら、支払いを先に読む。
    move('refund', 15, -1_000, { ...refund, payment_intent: 'pi_b' });
    sell('b', 15);
    const found = await listed(1);
    const back = { type: 'return', paymentId: 'pi_a' };
    expect(found).toMatchObject([
      { ...back, amount: -300, kind: 'refund', returnId: 're_1' },
      { ...back, amount: 300, kind: 'refund', returnId: 're_1' },
      { ...back, amount: -1_000, kind: 'dispute', returnId: 'dp_1' },
      { ...back, amount: 1_000, kind: 'dispute' },
      { type: 'odd', why: '円でない動き: txn_4', paymentId: null },
      { type: 'odd', why: '知らない出金: adjustment txn_5' },
      { type: 'odd', why: '知らない出金: connect_collection_transfer txn_6' },
      { type: 'other', name: 'payout' },
      { type: 'other', name: 'topup' },
      { type: 'odd', why: '読めない送金の戻り: txn_11' },
      { type: 'back', transferId: 'tr_1', amount: 900 },
      { type: 'back', transferId: 'tr_2', amount: 900 },
      { type: 'sale', paymentId: 'pi_b' },
      { type: 'return', paymentId: 'pi_b' },
    ]);
  });

  test('TC-161-52: 送金は、どの依頼として、だれに、いくら送ったかを読む。支払いと一緒に分けられた送金は、依頼とみなさない', async () => {
    const { move, listed } = fakeRecords();
    const transfer = {
      ...{ id: 'tr_1', object: 'transfer', destination: 'acct_1', transfer_group: 'p' },
      ...{ source_transaction: null, metadata: { payout_key: 'payout-p-1' } },
    };
    move('transfer', 3, -800, transfer);
    move('transfer', 4, -800, { ...transfer, source_transaction: 'ch_1' });
    move('transfer', 5, -800, { ...transfer, metadata: {}, transfer_group: null });
    move('transfer', 6, -800, transfer, { currency: 'usd' });
    const line = { type: 'transfer', transferId: 'tr_1', account: 'acct_1', amount: -800 };
    expect(await listed(1)).toMatchObject([
      { ...line, payoutId: 'p', key: 'payout-p-1' },
      { ...line, payoutId: 'p', key: null },
      { ...line, payoutId: null, key: null },
      { type: 'odd', why: '読めない送金: txn_3' },
    ]);
  });

  test('TC-161-32: 返金は、残っている額を1回だけ頼み、動いた額を答える。断られたら、やり直せるかを見分ける', async () => {
    const { sender, requests, state } = fakeRecords();
    const payment = { order: 'o', paymentId: 'pi_o', sale: 1_000, total: 1_000, amount: 1_000 };
    const asked = () =>
      requests.flatMap(({ method, form, key }) =>
        method === 'POST' ? [[form.get('payment_intent'), form.get('amount'), key]] : [],
      );
    const day = new Date().toISOString().slice(0, 10);
    const line = (id: string | null, returnId: string, amount: number) => ({
      ...{ id, returnId, kind: 'refund', amount },
    });
    expect(await sender.refund(payment)).toMatchObject([line('txn_new', 're_new', -1_000)]);
    expect(asked()).toEqual([['pi_o', '1000', `refund-o-0-${day}`]]);
    const past = (id: string, amount: number, status: string) => ({
      ...{ id, created: 1, payment_intent: 'pi_o', amount, status },
      balance_transaction: status === 'pending' ? null : { id: `txn_${id}`, amount: -amount },
    });
    // 返し終えた分は引き、失敗した分は、別の依頼として頼み直す。
    state.refunds = [past('re_1', 300, 'succeeded'), past('re_2', 700, 'failed')];
    expect(await sender.refund(payment)).toMatchObject([
      line('txn_re_1', 're_1', -300),
      line('txn_new', 're_new', -700),
    ]);
    expect(asked().at(-1)).toEqual(['pi_o', '700', `refund-o-2-${day}`]);
    // 頼まずに聞くだけなら、失敗した分を除いて、いまの返金を答える。
    const count = asked().length;
    expect(await sender.returnsOf(payment)).toMatchObject([line('txn_re_1', 're_1', -300)]);
    expect(asked()).toHaveLength(count);
    // 受け付けただけで、まだお金の動いていない返金は、そうと分かるように答える。
    state.refunds = [past('re_1', 300, 'succeeded'), past('re_3', 700, 'pending')];
    expect(await sender.refund(payment)).toMatchObject([
      line('txn_re_1', 're_1', -300),
      line(null, 're_3', -700),
    ]);
    expect(asked()).toHaveLength(2);

    state.refunds = [];
    const refusals: [refusal: typeof state.refusal, error: unknown][] = [
      [{ status: 400, type: 'invalid_request_error', code: 'charge_disputed' }, RefundRefusedError],
      // 残高が足りないか、つながらないだけなら、次の日にもう一度頼む。
      [
        { status: 400, type: 'invalid_request_error', code: 'balance_insufficient' },
        BalanceShortError,
      ],
      [{ status: 500, type: 'api_error' }, Stripe.errors.StripeAPIError],
    ];
    for (const [refusal, error] of refusals) {
      state.refusal = refusal;
      await expect(sender.refund(payment)).rejects.toBeInstanceOf(error);
    }
  });

  test('TC-161-33: 鍵で返金か送金ができるなら、お金を出せる鍵とみなす', async () => {
    const { options, state } = fakeRecords();
    state.refusal = {
      status: 403,
      type: 'invalid_request_error',
      code: 'more_permissions_required',
    };
    expect(await canMoveMoney(options)).toBe(false);
    // 権限があれば、支払いが見つからないと返る。
    state.refusal = { status: 404, type: 'invalid_request_error', code: 'resource_missing' };
    expect(await canMoveMoney(options)).toBe(true);
    state.refusal = null;
    expect(await canMoveMoney(options)).toBe(true);
    // 分からないときは、できないと決めつけない。
    state.refusal = { status: 500, type: 'api_error' };
    await expect(canMoveMoney(options)).rejects.toThrow();
  });

  test('TC-SPO-05: 知らせは、振込と口座で別の鍵で確かめ、関係のないものは受け流す', async () => {
    const { provider } = fakeConnect();
    const { payoutId } = send;
    expect(await provider.parseEvent(payoutEvent('payout.paid', payoutId))).toMatchObject({
      ...{ type: 'payout.paid', payoutId, key: 'key' },
    });
    expect(await provider.parseEvent(payoutEvent('payout.created', payoutId))).toBeNull();
    expect(await provider.parseEvent(payoutEvent('payout.failed', undefined))).toBeNull();
    expect(await provider.parseEvent(accountEvent('acct_9'))).toMatchObject({
      ...{ type: 'account.updated', reference: 'acct_9' },
    });
    for (const forged of [
      payoutEvent('payout.paid', payoutId, 'whsec_other'),
      payoutEvent('payout.paid', payoutId, keys.accountWebhookSecret),
      accountEvent('acct_9', keys.webhookSecret),
      { headers: new Headers(), rawBody: 'not json' },
    ]) {
      await expect(provider.parseEvent(forged)).rejects.toMatchObject({
        name: 'InvalidSignatureError',
      });
    }
  });

  test('TC-SPO-06: 知らせが届くと、売れる状態が切り替わる', async () => {
    const { provider, state } = fakeConnect();
    state.capability = 'pending';
    const h = await temporaryHarness({ payoutProviders: [provider] });
    const { developer } = await h.newGame(undefined, { selling: false });
    const { status } = await h.core.startSelling(developer, 'JP');
    expect(status).toBe('incomplete');
    const account = await h.db.query.payoutAccounts.findFirst({
      where: (row, { eq }) => eq(row.developerId, developer.developerId),
    });
    state.capability = 'active';
    await notifyPayout(h.core, 'stripe', accountEvent(account?.reference ?? ''));
    expect((await h.core.viewSeller(developer.developerId)).status).toBe('ready');
  });

  test('TC-SPO-07: 管理画面の中で入力欄が開き、入れ終えると販売できる', async () => {
    const { provider, state } = fakeConnect();
    state.capability = 'restricted';
    const h = await createHarness({
      providers: [new CardPayments({ secret: 'test-secret' })],
      payoutProviders: [provider],
    });
    onTestFinished(h.close);
    const { device, codes } = createService(h);
    const page = await device().openConsole();
    const email = `${randomUUID()}@example.com`;
    await page.type('email', email);
    await page.press('続ける');
    await page.see(`${email} に6桁の確認コードを送りました`);
    await page.type('code', codes.get(email) ?? '');
    await page.press('ログイン');
    await page.see('開発者として登録する');
    await page.type('name', 'きのこ');
    await page.press('登録する');
    await page.see('ゲームを登録');
    await page.press('販売と振込');
    await page.press('振込先を登録する');
    await page.see('account-onboarding secret_');
    state.capability = 'active';
    await page.wait(() => {
      const button = [...page.document.querySelectorAll('button')].find((b) =>
        b.textContent.startsWith('account-onboarding'),
      );
      if (!button) throw new Error('入力欄がありません');
      button.click();
    });
    await page.see('動作を確認できた商品を販売できます');
  });
});

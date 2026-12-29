/** Stripe Connect での振込。Stripe の代わりを置き、送る依頼の形と、二重に送らないことを確かめる。 */
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { describe, expect, onTestFinished, test } from 'vitest';
import { BankGoneError, StripePayoutProvider } from '@game-api/payments';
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
    metadata: { payout_id: form['metadata[payout_id]'], payout_key: form['metadata[payout_key]'] },
  });
  const answer = ({ method, path, body }: StripeRequest, query: URLSearchParams): Item => {
    const form = Object.fromEntries(new URLSearchParams(body));
    const list = (data: Item[]) => ({ object: 'list', data, has_more: false, url: path });
    if (path.endsWith('/external_accounts')) return list(state.banks);
    switch (`${method} ${path}`) {
      case 'POST /v1/transfers':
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
        return list(payouts);
      case 'POST /v1/account_sessions':
        return { client_secret: `secret_${requests.length}` };
      case 'POST /v1/balance_settings':
        return {};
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
  return { provider, requests, transfers, payouts, state };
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
  reference: 'acct_1',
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
    const [create, schedule, session] = requests;
    expect(JSON.parse(create?.body ?? '')).toMatchObject({
      ...{ contact_email: 'dev@example.com', dashboard: 'none', identity: { country: 'jp' } },
      configuration: {
        recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } },
      },
    });
    expect(create?.key).toBe(`account-${input.developerId}`);
    expect(schedule).toMatchObject({ path: '/v1/balance_settings', account: reference });
    expect(schedule?.body).toContain('manual');
    expect(session?.path).toBe('/v1/account_sessions');
    const collects = '[external_account_collection]=true';
    expect(decodeURIComponent(session?.body ?? '')).toContain(collects);

    await provider.startOnboarding({ ...input, reference, collectsBank: false });
    expect(requests.slice(3).map(({ path }) => path)).toEqual(['/v1/account_sessions']);
    expect(decodeURIComponent(requests[3]?.body ?? '')).not.toContain(collects);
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
    const { provider, transfers, payouts } = fakeConnect();
    await provider.send({ ...send, key: 'first' });
    await provider.send({ ...send, key: 'first' });
    expect(transfers).toMatchObject([{ amount: 5_000, currency: 'jpy', destination: 'acct_1' }]);
    expect(payouts).toMatchObject([{ amount: 5_000, currency: 'jpy' }]);
    // 銀行で断られたあとのやり直しは、開発者の残高に戻った分から送る。
    await provider.send({ ...send, key: 'second' });
    expect([transfers.length, payouts.length]).toEqual([1, 2]);
  });

  test('TC-117-32: 確かめた口座を名指しして送り、その口座がもうなければ、送らずに伝える', async () => {
    const { provider, payouts, state } = fakeConnect();
    state.isBankGone = true;
    await expect(provider.send({ ...send, key: 'first' })).rejects.toBeInstanceOf(BankGoneError);
    state.goneCode = 'bank_account_unusable';
    await expect(provider.send({ ...send, key: 'first' })).rejects.toBeInstanceOf(BankGoneError);
    expect(payouts).toEqual([]);
    state.isBankGone = false;
    await provider.send({ ...send, key: 'second' });
    expect(payouts).toMatchObject([{ destination: 'ba_main' }]);
  });

  test('TC-SPO-04: 残高へ移したあとで通信が切れても、続きから送れる', async () => {
    const { provider, transfers, payouts, state } = fakeConnect();
    state.failPayout = true;
    await expect(provider.send({ ...send, key: 'first' })).rejects.toThrow();
    state.failPayout = false;
    await provider.send({ ...send, key: 'first' });
    expect([transfers.length, payouts.length]).toEqual([1, 1]);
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

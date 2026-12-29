import type Stripe from 'stripe';
import { BankGoneError } from './payout.ts';
import type {
  Onboarding,
  OnboardingInput,
  PayoutAccount,
  PayoutAccountStatus,
  PayoutEvent,
  PayoutProvider,
  SendInput,
} from './payout.ts';
import type { WebhookInput } from './provider.ts';
import { createClient, verifySignature, type StripeOptions } from './stripe.ts';

/** 口座の状態の知らせ。中身は入っていないので、番号で聞き直す。 */
const ACCOUNT_CHANGED = 'v2.core.account[configuration.recipient].capability_status_updated';
/** 名指しした口座に送れないので、振込を作らなかったという答え。 */
const BANK_GONE = ['resource_missing', 'bank_account_unusable'];
/** 後ろに created、updated、deleted が付く。 */
const BANK_CHANGED = 'account.external_account.';

export interface StripePayoutOptions extends StripeOptions {
  /** 口座の状態の知らせは別の受け口になるので、署名の鍵も分かれる。 */
  accountWebhookSecret: string;
}

/**
 * Stripe Connect での、国内の開発者への振込。本人確認と口座の入力欄は Stripe が出し、口座番号はこちらを通らない。
 * 1回の振込で、開発者の Stripe の残高へ移し、そこから銀行口座へ送る。
 *
 * 受け口に登録する通知は2つに分かれる。どちらも、つないだアカウントの分を受ける。
 * 1つは payout.paid と payout.failed と BANK_CHANGED の3つ、もう1つは ACCOUNT_CHANGED。
 */
export class StripePayoutProvider implements PayoutProvider {
  readonly name = 'stripe';
  /** 日本の Stripe から海外の口座へは送れない。 */
  readonly countries = ['JP'];
  readonly #stripe: Stripe;
  readonly #options: StripePayoutOptions;

  constructor(options: StripePayoutOptions) {
    this.#stripe = createClient(options);
    this.#options = options;
  }

  async startOnboarding(input: OnboardingInput): Promise<Onboarding> {
    const reference = input.reference ?? (await this.#createAccount(input));
    const session = await this.#stripe.accountSessions.create({
      account: reference,
      components: {
        account_onboarding: {
          enabled: true,
          // こちらでログインした人にだけ見せるので、Stripe のログインを重ねて求めない。
          features: {
            external_account_collection: input.collectsBank,
            disable_stripe_user_authentication: true,
          },
        },
      },
    });
    return { reference, action: this.#show('account-onboarding', session.client_secret) };
  }

  async startBankChange(reference: string): Promise<Onboarding['action']> {
    const session = await this.#stripe.accountSessions.create({
      account: reference,
      components: {
        account_management: {
          enabled: true,
          features: { external_account_collection: true, disable_stripe_user_authentication: true },
        },
      },
    });
    return this.#show('account-management', session.client_secret);
  }

  #show(
    component: 'account-onboarding' | 'account-management',
    clientSecret: string,
  ): Onboarding['action'] {
    const { publishableKey } = this.#options;
    return { type: 'stripe', publishableKey, clientSecret, component };
  }

  async #createAccount({ developerId, country, email }: OnboardingInput): Promise<string> {
    const account = await this.#stripe.v2.core.accounts.create(
      {
        contact_email: email,
        // Stripe の管理画面は渡さず、こちらの画面だけで済ませる。
        dashboard: 'none',
        defaults: {
          responsibilities: { fees_collector: 'application', losses_collector: 'application' },
        },
        identity: { country: country.toLowerCase() },
        configuration: {
          recipient: {
            capabilities: { stripe_balance: { stripe_transfers: { requested: true } } },
          },
        },
        metadata: { developer_id: developerId },
      },
      { idempotencyKey: `account-${developerId}` },
    );
    // 自動の振込だと、どの精算の分かを追えなくなる。
    await this.#stripe.balanceSettings.update(
      { payments: { payouts: { schedule: { interval: 'manual' } } } },
      { stripeAccount: account.id },
    );
    return account.id;
  }

  async getAccount(reference: string): Promise<PayoutAccount> {
    const [account, banks] = await Promise.all([
      this.#stripe.v2.core.accounts.retrieve(reference, {
        include: ['configuration.recipient', 'identity'],
      }),
      this.#stripe.accounts.listExternalAccounts(reference, { object: 'bank_account', limit: 100 }),
    ]);
    const bank = banks.data
      .filter((found) => found.object === 'bank_account')
      .toSorted((a, b) => Number(b.default_for_currency) - Number(a.default_for_currency))[0];
    return {
      status: statusOf(account),
      name: nameOf(account),
      bank: bank
        ? {
            ...{ id: bank.id, holder: bank.account_holder_name },
            fingerprint: bank.fingerprint,
            label: `${bank.bank_name ?? ''} 下4桁 ${bank.last4}`.trim(),
          }
        : null,
    };
  }

  /**
   * Stripe が冪等キーを覚えているのは24時間ほど。日をまたいだやり直しで二重に送らないように、
   * 送る前に、もう送ってあるかを必ず見る。
   */
  async send({ key, payoutId, reference, amount, currency, bankId }: SendInput): Promise<void> {
    const money = { amount, currency: currency.toLowerCase() };
    const metadata = { payout_id: payoutId, payout_key: key };
    const moved = await this.#stripe.transfers.list({ transfer_group: payoutId, limit: 1 });
    if (moved.data.length === 0) {
      await this.#stripe.transfers.create(
        { ...money, destination: reference, transfer_group: payoutId, metadata },
        { idempotencyKey: `transfer-${payoutId}` },
      );
    }
    // 銀行で断られた分は開発者の残高に戻るので、残高へ移すのは1回だけ、銀行へ送るのは依頼ごとに1回。
    const account = { stripeAccount: reference };
    for await (const sent of this.#stripe.payouts.list({ limit: 100 }, account)) {
      if (sent.metadata?.payout_key === key) return;
    }
    const input = { ...money, metadata, ...(bankId ? { destination: bankId } : {}) };
    try {
      await this.#stripe.payouts.create(input, { ...account, idempotencyKey: key });
    } catch (error) {
      const { code } = error as { code?: unknown };
      if (BANK_GONE.includes(String(code))) throw new BankGoneError();
      throw error;
    }
  }

  async parseEvent(input: WebhookInput): Promise<PayoutEvent | null> {
    return isAccountEvent(input.rawBody)
      ? this.#parseAccountEvent(input)
      : this.#parsePayout(input);
  }

  async #parsePayout({ headers, rawBody }: WebhookInput): Promise<PayoutEvent | null> {
    const signature = headers.get('stripe-signature') ?? '';
    const event = await verifySignature(() =>
      this.#stripe.webhooks.constructEventAsync(rawBody, signature, this.#options.webhookSecret),
    );
    // 口座の出し入れ。中身は信じず、いまの口座を聞き直すきっかけにだけ使う。
    if (event.type.startsWith(BANK_CHANGED) && event.account)
      return { id: event.id, type: 'account.updated', reference: event.account };
    if (event.type !== 'payout.paid' && event.type !== 'payout.failed') return null;
    const { payout_id: payoutId, payout_key: key } = event.data.object.metadata ?? {};
    return payoutId && key ? { id: event.id, type: event.type, payoutId, key } : null;
  }

  async #parseAccountEvent({ headers, rawBody }: WebhookInput): Promise<PayoutEvent | null> {
    const signature = headers.get('stripe-signature') ?? '';
    const secret = this.#options.accountWebhookSecret;
    const event = await verifySignature(() =>
      this.#stripe.parseEventNotificationAsync(rawBody, signature, secret),
    );
    if (event.type !== ACCOUNT_CHANGED) return null;
    return { id: event.id, type: 'account.updated', reference: event.related_object.id };
  }
}

/** 署名を確かめる前なので、どちらの鍵で確かめるかを選ぶためだけに見る。 */
function isAccountEvent(rawBody: string): boolean {
  try {
    return (JSON.parse(rawBody) as { object?: unknown } | null)?.object === 'v2.core.event';
  } catch {
    return false;
  }
}

function statusOf({ configuration }: Stripe.V2.Core.Account): PayoutAccountStatus {
  const { stripe_transfers: receive, payouts: withdraw } =
    configuration?.recipient?.capabilities?.stripe_balance ?? {};
  const states = [receive, withdraw];
  if (states.every((state) => state?.status === 'active')) return 'ready';
  return states.some(
    (state) =>
      state?.status === 'rejected' ||
      state?.status === 'unsupported' ||
      state?.status_details.some(({ resolution }) => resolution === 'contact_stripe'),
  )
    ? 'restricted'
    : 'incomplete';
}

/** 口座の名義と見比べられるように、カナがあればカナにする。 */
function nameOf({ identity }: Stripe.V2.Core.Account): string | null {
  const { individual, business_details: business } = identity ?? {};
  const kana = individual?.script_names?.kana;
  const names = kana ?? individual;
  const person = [names?.surname, names?.given_name].filter(Boolean).join(' ');
  const company = business?.script_names?.kana?.registered_name ?? business?.registered_name;
  return company ?? (person || null);
}

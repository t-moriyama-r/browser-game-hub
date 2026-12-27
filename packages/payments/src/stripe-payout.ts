import type Stripe from 'stripe';
import type {
  Onboarding,
  OnboardingInput,
  PayoutAccountStatus,
  PayoutEvent,
  PayoutProvider,
  SendInput,
} from './payout.ts';
import type { WebhookInput } from './provider.ts';
import { createClient, verifySignature, type StripeOptions } from './stripe.ts';

/** 口座の状態の知らせ。中身は入っていないので、番号で聞き直す。 */
const ACCOUNT_CHANGED = 'v2.core.account[configuration.recipient].capability_status_updated';

export interface StripePayoutOptions extends StripeOptions {
  /** 口座の状態の知らせは別の受け口になるので、署名の鍵も分かれる。 */
  accountWebhookSecret: string;
}

/**
 * Stripe Connect での、国内の開発者への振込。本人確認と口座の入力欄は Stripe が出し、口座番号はこちらを通らない。
 * 1回の振込で、開発者の Stripe の残高へ移し、そこから銀行口座へ送る。
 *
 * 受け口に登録する通知は2つに分かれる。どちらも、つないだアカウントの分を受ける。
 * payout.paid と payout.failed、もう1つは ACCOUNT_CHANGED。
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
          features: { external_account_collection: true, disable_stripe_user_authentication: true },
        },
      },
    });
    const { publishableKey } = this.#options;
    return {
      reference,
      action: { type: 'stripe', publishableKey, clientSecret: session.client_secret },
    };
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

  async getAccount(reference: string): Promise<PayoutAccountStatus> {
    const { configuration } = await this.#stripe.v2.core.accounts.retrieve(reference, {
      include: ['configuration.recipient'],
    });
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

  /**
   * Stripe が冪等キーを覚えているのは24時間ほど。日をまたいだやり直しで二重に送らないように、
   * 送る前に、もう送ってあるかを必ず見る。
   */
  async send({ key, payoutId, reference, amount, currency }: SendInput): Promise<void> {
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
    await this.#stripe.payouts.create({ ...money, metadata }, { ...account, idempotencyKey: key });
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
    if (event.type !== 'payout.paid' && event.type !== 'payout.failed') return null;
    const payoutId = event.data.object.metadata?.payout_id;
    return payoutId ? { id: event.id, type: event.type, payoutId } : null;
  }

  async #parseAccountEvent({ headers, rawBody }: WebhookInput): Promise<PayoutEvent | null> {
    const signature = headers.get('stripe-signature') ?? '';
    const secret = this.#options.accountWebhookSecret;
    const event = await verifySignature(() =>
      this.#stripe.parseEventNotificationAsync(rawBody, signature, secret),
    );
    if (event.type !== ACCOUNT_CHANGED) return null;
    const reference = event.related_object.id;
    const status = await this.getAccount(reference);
    return { id: event.id, type: 'account.updated', reference, status };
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

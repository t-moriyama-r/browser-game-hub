import Stripe from 'stripe';
import {
  InvalidSignatureError,
  type AuthorizedEvent,
  type Checkout,
  type CheckoutInput,
  type CheckoutState,
  type PastEvent,
  type PaymentEvent,
  type PaymentProvider,
  type RefundInput,
  type RiskEvent,
  type SettlementEvent,
  type WebhookInput,
} from './provider.ts';

export interface StripeOptions {
  secretKey: string;
  publishableKey: string;
  /** 通知の受け口ごとの署名の鍵(whsec_…)。 */
  webhookSecret: string;
  /** テストで通信を差し替える。 */
  fetch?: typeof fetch;
}

/** 支払いの画面と一緒に、その支払いのいまも取る。 */
const WITH_PAYMENT = { expand: ['payment_intent'] };

/** 受け口に登録する通知。 */
const EVENT_TYPES = [
  'charge.succeeded',
  'charge.captured',
  'charge.refunded',
  'refund.failed',
  'radar.early_fraud_warning.created',
  'charge.dispute.created',
  'charge.dispute.closed',
] as const;

/**
 * Stripe での都度払い。カードの入力欄は Stripe が出し、カード番号はこちらを通らない。
 * 入力が済むと、まず枠だけを押さえ、発行国などを見てから引き落とす。引き落とさずに放せば、手数料はかからない。
 *
 * 受け口に登録する通知は EVENT_TYPES の7つ。届かなかった分は、同じ種類を一覧から取り直す。
 */
export class StripePaymentProvider implements PaymentProvider {
  readonly name = 'stripe';
  readonly minimumAmount = 50;
  readonly isTest: boolean;
  readonly #stripe: Stripe;
  readonly #publishableKey: string;
  readonly #webhookSecret: string;

  constructor(options: StripeOptions) {
    this.#stripe = createClient(options);
    this.isTest = modeOf(options.secretKey) === 'test';
    this.#publishableKey = options.publishableKey;
    this.#webhookSecret = options.webhookSecret;
  }

  async createCheckout(input: CheckoutInput): Promise<Checkout> {
    const { orderId, amount, currency, description, expiresAt, locale } = input;
    const metadata = { order_id: orderId };
    const session = await this.#stripe.checkout.sessions.create(
      {
        mode: 'payment',
        ui_mode: 'embedded_page',
        // 購入の小窓が別のページへ移ると、ゲームとの通信が切れる。
        redirect_on_completion: 'never',
        allowed_payment_method_types: ['card'],
        payment_method_options: { card: { request_three_d_secure: 'any' } },
        // 見せた円の額のまま払ってもらう。外貨に換えると、通知の額が注文と合わなくなる。
        adaptive_pricing: { enabled: false },
        locale,
        // 書かなければ24時間使える。
        expires_at: Math.floor(expiresAt.getTime() / 1000),
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: currency.toLowerCase(),
              unit_amount: amount,
              product_data: { name: description },
            },
          },
        ],
        // 返金の通知には支払いの側の metadata が入るので、両方に付ける。
        metadata,
        payment_intent_data: { metadata, capture_method: 'manual' },
      },
      { idempotencyKey: `checkout-${orderId}` },
    );
    if (!session.client_secret) throw new Error(`session ${session.id} has no client secret`);
    return {
      reference: session.id,
      action: {
        type: 'stripe',
        publishableKey: this.#publishableKey,
        clientSecret: session.client_secret,
      },
      expiresAt: new Date(session.expires_at * 1000),
    };
  }

  async expireCheckout(reference: string): Promise<boolean> {
    const { sessions } = this.#stripe.checkout;
    // 買う人が返事を待っている。閉じられなければ、後の見回りに任せる。
    const quick = { timeout: 5_000, maxNetworkRetries: 0 };
    try {
      return (await sessions.expire(reference, {}, quick)).status === 'expired';
    } catch (error) {
      if (!(error instanceof Stripe.errors.StripeInvalidRequestError)) throw error;
      // 払い終えたか、もう期限が切れた画面は閉じられない。どちらかを見分ける。
      return stateOf(await sessions.retrieve(reference, WITH_PAYMENT, quick)) === 'closed';
    }
  }

  async checkoutState(reference: string): Promise<CheckoutState> {
    return stateOf(await this.#stripe.checkout.sessions.retrieve(reference, WITH_PAYMENT));
  }

  async capture(paymentId: string): Promise<boolean> {
    const { paymentIntents } = this.#stripe;
    try {
      await paymentIntents.capture(paymentId);
      return true;
    } catch (error) {
      return this.#wasCaptured(paymentId, error);
    }
  }

  async cancelAuthorization(paymentId: string): Promise<boolean> {
    try {
      await this.#stripe.paymentIntents.cancel(paymentId);
      return true;
    } catch (error) {
      return !(await this.#wasCaptured(paymentId, error));
    }
  }

  async cardOf(paymentId: string): Promise<string | null> {
    try {
      const { latest_charge: charge } = await this.#stripe.paymentIntents.retrieve(paymentId, {
        expand: ['latest_charge'],
      });
      const details = typeof charge === 'object' ? charge?.payment_method_details : null;
      return details?.card?.fingerprint ?? null;
    } catch (error) {
      // 見つからないか、鍵に権限がなければ、何度聞いても同じになる。申し立ての扱いは、ここで止めない。
      const { StripeInvalidRequestError, StripePermissionError } = Stripe.errors;
      const isFinal =
        error instanceof StripeInvalidRequestError || error instanceof StripePermissionError;
      if (isFinal) return null;
      throw error;
    }
  }

  /** もう引き落としたか放した支払いには、どちらも頼めずに断られる。引き落としていれば true。終わっていなければ、元の失敗のまま投げる。 */
  async #wasCaptured(paymentId: string, error: unknown): Promise<boolean> {
    if (!(error instanceof Stripe.errors.StripeInvalidRequestError)) throw error;
    const { status } = await this.#stripe.paymentIntents.retrieve(paymentId);
    if (status !== 'succeeded' && status !== 'canceled') throw error;
    return status === 'succeeded';
  }

  async listEvents({ since, until }: { since: Date; until: Date }): Promise<PastEvent[]> {
    const seconds = (at: Date) => Math.floor(at.getTime() / 1000);
    const created = { gte: seconds(since), lt: seconds(until) };
    const events: PastEvent[] = [];
    const found = this.#stripe.events.list({
      ...{ types: [...EVENT_TYPES], created, limit: 100 },
    });
    for await (const event of found) {
      const createdAt = new Date(event.created * 1000);
      events.push({ id: event.id, createdAt, read: () => toPaymentEvent(event) });
    }
    // 新しい順に返ってくる。
    return events.reverse();
  }

  async parseEvent({ headers, rawBody }: WebhookInput): Promise<PaymentEvent | null> {
    const signature = headers.get('stripe-signature') ?? '';
    const event = await verifySignature(() =>
      this.#stripe.webhooks.constructEventAsync(rawBody, signature, this.#webhookSecret),
    );
    return toPaymentEvent(event);
  }

  async refund({ orderId, paymentId, amount }: RefundInput): Promise<void> {
    // 冪等キーは、日がたつと忘れられる。もう返した分を先に調べ、残りだけを頼む。
    const { data: past } = await this.#stripe.refunds.list({
      ...{ payment_intent: paymentId, limit: 100 },
    });
    const returned = past
      .filter(({ status }) => status !== 'failed' && status !== 'canceled')
      .reduce((sum, refund) => sum + refund.amount, 0);
    if (returned >= amount) return;
    // 失敗した返金のあとは、別の依頼として頼み直す。
    await this.#stripe.refunds.create(
      { payment_intent: paymentId, amount: amount - returned },
      { idempotencyKey: `refund-${orderId}-${past.length}` },
    );
  }
}

function toPaymentEvent(event: Stripe.Event): PaymentEvent | null {
  switch (event.type) {
    case 'charge.succeeded': {
      const charge = event.data.object;
      if (charge.captured) return toEvent('payment.succeeded', event.id, charge);
      const authorized = toEvent('payment.authorized', event.id, charge);
      const card = charge.payment_method_details?.card;
      return (
        authorized && {
          ...authorized,
          ...{ cardCountry: card?.country ?? null, cardId: card?.fingerprint ?? null },
        }
      );
    }
    case 'charge.captured': {
      const { amount_captured: amount, ...charge } = event.data.object;
      return toEvent('payment.succeeded', event.id, { ...charge, amount });
    }
    case 'charge.refunded': {
      // 引き落とす前の支払いなら、お金は動いていない。
      if (!event.data.object.captured) return null;
      // amount_refunded は、これまでに返した額の合計。一部だけの返金は、注文の額と合わず確認に回る。
      const { metadata, payment_intent, amount_refunded: amount, currency } = event.data.object;
      const refunded = toEvent('payment.refunded', event.id, {
        metadata,
        payment_intent,
        amount,
        currency,
      });
      return refunded && { ...refunded, occurredAt: new Date(event.created * 1000) };
    }
    case 'refund.failed': {
      const failed = toRiskEvent('payment.refund_failed', event.id, event.data.object);
      const { amount } = event.data.object;
      return failed && { ...failed, amount, occurredAt: new Date(event.created * 1000) };
    }
    case 'radar.early_fraud_warning.created':
      return toRiskEvent('payment.fraud_warning', event.id, event.data.object);
    case 'charge.dispute.created':
      return disputed(event.id, event.data.object);
    case 'charge.dispute.closed':
      return disputeResult(event.id, event.data.object);
    default:
      return null;
  }
}

export function createClient({ secretKey, publishableKey, fetch }: StripeOptions): Stripe {
  if (modeOf(secretKey) !== modeOf(publishableKey)) {
    throw new Error('Stripe のテスト用の鍵と本番用の鍵が混ざっています');
  }
  return new Stripe(secretKey, {
    // 2回のやり直しを入れても、列から取り出した仕事を、落ちたとみなすまでの時間に収める。
    timeout: 20_000,
    ...(fetch ? { httpClient: Stripe.createFetchHttpClient(fetch) } : {}),
  });
}

/**
 * 署名の誤りを、決済会社によらない形に直す。verify は通信しないので、そこでの失敗は、どれも届いた中身のせいになる。
 * 崩れた署名では、SDK が署名の誤りとは別の種類のエラーを投げる。
 */
export async function verifySignature<T>(verify: () => Promise<T>): Promise<T> {
  try {
    return await verify();
  } catch (error) {
    throw new InvalidSignatureError('Stripe の署名を確かめられません', { cause: error });
  }
}

/** 支払いの画面のいま。枠を押さえただけでは、まだ払っていない。 */
function stateOf({ status, payment_intent: payment }: Stripe.Checkout.Session): CheckoutState {
  const paid = payment && typeof payment === 'object' ? payment.status : null;
  if (paid === 'succeeded') return 'paid';
  if (paid === 'requires_capture') return 'held';
  return paid === 'canceled' || status === 'expired' ? 'closed' : 'open';
}

function toEvent<T extends SettlementEvent['type'] | AuthorizedEvent['type']>(
  type: T,
  id: string,
  source: {
    metadata: Stripe.Metadata | null;
    payment_intent: string | Stripe.PaymentIntent | null;
    amount: number;
    currency: string;
  },
): (Omit<SettlementEvent, 'type'> & { type: T }) | null {
  const orderId = source.metadata?.order_id;
  // 同じ Stripe の口座で、この仕組みの外から受けた支払い。
  if (!orderId) return null;
  const { payment_intent: payment, amount, currency } = source;
  if (payment === null) {
    throw new Error(`Stripe event ${id} has no payment`);
  }
  const paymentId = typeof payment === 'string' ? payment : payment.id;
  return { id, type, orderId, paymentId, amount, currency: currency.toUpperCase() };
}

function disputed(eventId: string, dispute: Stripe.Dispute): PaymentEvent | null {
  const event = toRiskEvent('payment.disputed', eventId, dispute, dispute.id);
  // 型では必ずあるが、欠けていても、品を止めるのは続ける。
  const { due_by: dueBy } =
    (dispute.evidence_details as Stripe.Dispute.EvidenceDetails | undefined) ?? {};
  // 反論を受け付けない申し立てでは 0 が届く。
  return event && dueBy ? { ...event, respondBy: new Date(dueBy * 1000) } : event;
}

/** 正式な申し立てになる前の照会がそのまま終わったものも、退けられたのと同じに扱う。 */
function disputeResult(eventId: string, dispute: Stripe.Dispute): PaymentEvent | null {
  if (dispute.status === 'lost')
    return toRiskEvent('payment.dispute_lost', eventId, dispute, dispute.id);
  if (dispute.status === 'won' || dispute.status === 'warning_closed') {
    return toRiskEvent('payment.dispute_won', eventId, dispute, dispute.id);
  }
  // 知らない終わり方では、止めたままにして人が見る。
  return null;
}

function toRiskEvent(
  type: RiskEvent['type'],
  id: string,
  { payment_intent: payment }: { payment_intent?: string | Stripe.PaymentIntent | null },
  disputeId?: string,
): RiskEvent | null {
  // この仕組みの支払いには、必ず PaymentIntent がある。
  if (!payment) return null;
  return { id, type, paymentId: typeof payment === 'string' ? payment : payment.id, disputeId };
}

function modeOf(key: string): string {
  const mode = /^(?:sk|rk|pk)_(test|live)_/.exec(key)?.[1];
  if (!mode) throw new Error('Stripe の鍵の形が正しくありません');
  return mode;
}

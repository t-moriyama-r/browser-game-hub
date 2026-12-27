import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  InvalidSignatureError,
  type Checkout,
  type CheckoutInput,
  type PaymentEvent,
  type PaymentProvider,
  type RefundInput,
  type RiskEvent,
  type SettlementEvent,
  type WebhookInput,
} from './provider.ts';

interface SignedEvent {
  headers: Record<string, string>;
  body: string;
}

const SIGNATURE_HEADER = 'x-fake-signature';

const eventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...{ id: z.string().min(1), paymentId: z.string().min(1) },
    type: z.enum(['payment.succeeded', 'payment.failed', 'payment.refunded']),
    ...{ orderId: z.uuid(), amount: z.int(), currency: z.string() },
  }),
  z.strictObject({
    ...{ id: z.string().min(1), paymentId: z.string().min(1) },
    type: z.enum([
      ...(['payment.fraud_warning', 'payment.disputed'] as const),
      ...(['payment.dispute_won', 'payment.dispute_lost'] as const),
    ]),
  }),
]);

/**
 * お金の動かない決済。開発とテストで使う。
 * 通知は本物と同じく署名付きの HTTP の形で作るので、受け口まで通して確かめられる。
 */
export class FakePaymentProvider implements PaymentProvider {
  readonly name = 'fake';
  readonly minimumAmount: number;
  readonly refundRequests: RefundInput[] = [];
  readonly #secret: string;
  readonly #checkoutUrl: ((orderId: string) => string) | undefined;
  readonly #expiresAt: (() => Date) | undefined;

  constructor(options: {
    secret: string;
    minimumAmount?: number;
    checkoutUrl?: (orderId: string) => string;
    expiresAt?: () => Date;
  }) {
    this.#secret = options.secret;
    this.minimumAmount = options.minimumAmount ?? 1;
    this.#checkoutUrl = options.checkoutUrl;
    this.#expiresAt = options.expiresAt;
  }

  createCheckout(input: CheckoutInput): Promise<Checkout> {
    return Promise.resolve({
      reference: `fake_${input.orderId}`,
      action: this.#checkoutUrl
        ? { type: 'redirect', url: this.#checkoutUrl(input.orderId) }
        : { type: 'none' },
      expiresAt: this.#expiresAt?.() ?? null,
    });
  }

  parseEvent({ headers, rawBody }: WebhookInput): Promise<PaymentEvent | null> {
    const given = Buffer.from(headers.get(SIGNATURE_HEADER) ?? '', 'hex');
    const expected = this.#sign(rawBody);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return Promise.reject(new InvalidSignatureError('署名が一致しません'));
    }
    return Promise.resolve(eventSchema.parse(JSON.parse(rawBody)));
  }

  refund(input: RefundInput): Promise<void> {
    this.refundRequests.push(input);
    return Promise.resolve();
  }

  /** 決済会社が送ってくる通知を作る。 */
  signedEvent(
    event: Omit<SettlementEvent, 'id' | 'paymentId' | 'currency'> & Partial<SettlementEvent>,
  ): SignedEvent {
    return this.#signed({
      ...{ id: `evt_${randomUUID()}`, paymentId: `pay_${event.orderId}`, currency: 'JPY' },
      ...event,
    });
  }

  /** カード会社の側で起きたことの通知を作る。 */
  signedRiskEvent(type: RiskEvent['type'], orderId: string): SignedEvent {
    return this.#signed({ id: `evt_${randomUUID()}`, type, paymentId: `pay_${orderId}` });
  }

  #signed(event: PaymentEvent): SignedEvent {
    const body = JSON.stringify(event);
    return { headers: { [SIGNATURE_HEADER]: this.#sign(body).toString('hex') }, body };
  }

  #sign(body: string): Buffer {
    return createHmac('sha256', this.#secret).update(body).digest();
  }
}

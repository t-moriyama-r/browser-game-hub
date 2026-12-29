import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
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
import type {
  Onboarding,
  OnboardingInput,
  PayoutAccount,
  PayoutAccountStatus,
  PayoutEvent,
  PayoutProvider,
  SendInput,
} from './payout.ts';

interface SignedEvent {
  headers: Record<string, string>;
  body: string;
}

const SIGNATURE_HEADER = 'x-fake-signature';

const eventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...{ id: z.string().min(1), type: z.literal('payment.authorized'), paymentId: z.string() },
    ...{ orderId: z.uuid(), amount: z.int(), currency: z.string() },
    cardCountry: z.string().nullable(),
    cardId: z.string().nullable(),
  }),
  z.strictObject({
    ...{ id: z.string().min(1), paymentId: z.string().min(1) },
    type: z.enum(['payment.succeeded', 'payment.failed', 'payment.refunded']),
    ...{ orderId: z.uuid(), amount: z.int(), currency: z.string() },
    occurredAt: z.coerce.date().optional(),
  }),
  z.strictObject({
    ...{ id: z.string().min(1), paymentId: z.string().min(1) },
    type: z.enum([
      ...(['payment.fraud_warning', 'payment.disputed'] as const),
      ...(['payment.dispute_won', 'payment.dispute_lost'] as const),
      'payment.refund_failed',
    ]),
    disputeId: z.string().optional(),
    respondBy: z.coerce.date().optional(),
    amount: z.int().optional(),
    occurredAt: z.coerce.date().optional(),
  }),
]);

/**
 * お金の動かない決済。開発とテストで使う。
 * 通知は本物と同じく署名付きの HTTP の形で作るので、受け口まで通して確かめられる。
 */
export class FakePaymentProvider implements PaymentProvider {
  readonly name = 'fake';
  readonly minimumAmount: number;
  readonly isTest = true;
  readonly refundRequests: RefundInput[] = [];
  /** 引き落とした支払いと、引き落とさずに放した支払い。 */
  readonly captured: string[] = [];
  readonly released: string[] = [];
  /** 期限より前に閉じた支払い。 */
  readonly expired: string[] = [];
  /** 作った通知。受け口に届けなければ、届かなかった通知になる。 */
  readonly #events: { event: PaymentEvent; createdAt: Date }[] = [];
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
      expiresAt: this.#expiresAt?.() ?? input.expiresAt,
    });
  }

  expireCheckout(reference: string): Promise<boolean> {
    this.expired.push(reference);
    return Promise.resolve(true);
  }

  checkoutState(reference: string): Promise<CheckoutState> {
    if (this.expired.includes(reference)) return Promise.resolve('closed');
    const isPaid = this.#events.some(
      ({ event }) => event.type === 'payment.succeeded' && `fake_${event.orderId}` === reference,
    );
    return Promise.resolve(isPaid ? 'paid' : 'open');
  }

  listEvents({ since, until }: { since: Date; until: Date }): Promise<PastEvent[]> {
    const past = this.#events.filter(({ createdAt }) => createdAt >= since && createdAt < until);
    return Promise.resolve(
      past.map(({ event, createdAt }) => ({ id: event.id, createdAt, read: () => event })),
    );
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async parseEvent(input: WebhookInput): Promise<PaymentEvent | null> {
    return eventSchema.parse(verify(this.#secret, input));
  }

  capture(paymentId: string): Promise<boolean> {
    this.captured.push(paymentId);
    return Promise.resolve(true);
  }

  cancelAuthorization(paymentId: string): Promise<boolean> {
    if (this.captured.includes(paymentId)) return Promise.resolve(false);
    this.released.push(paymentId);
    return Promise.resolve(true);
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

  cardOf(paymentId: string): Promise<string | null> {
    const found = this.#events.find(
      ({ event }) => event.type === 'payment.authorized' && event.paymentId === paymentId,
    );
    return Promise.resolve(found && 'cardId' in found.event ? found.event.cardId : null);
  }

  /** カードの枠を押さえた通知を作る。 */
  signedAuthorization(
    event: Pick<AuthorizedEvent, 'orderId' | 'amount' | 'cardCountry'> & Partial<AuthorizedEvent>,
  ): SignedEvent {
    return this.#signed({
      ...{
        id: `evt_${randomUUID()}`,
        type: 'payment.authorized',
        paymentId: `pay_${event.orderId}`,
      },
      // 決めなければ、注文ごとに違うカードにする。
      ...{ currency: 'JPY', cardId: `card_${event.orderId}`, ...event },
    });
  }

  /** カード会社の側で起きたことの通知を作る。 */
  signedRiskEvent(
    type: RiskEvent['type'],
    orderId: string,
    more: Omit<RiskEvent, 'id' | 'type' | 'paymentId'> = {},
  ): SignedEvent {
    return this.#signed({
      ...{ id: `evt_${randomUUID()}`, type, paymentId: `pay_${orderId}` },
      ...more,
    });
  }

  #signed(event: PaymentEvent): SignedEvent {
    this.#events.push({ event, createdAt: new Date() });
    return sign(this.#secret, event);
  }
}

const digest = (secret: string, body: string): Buffer =>
  createHmac('sha256', secret).update(body).digest();

function sign(secret: string, event: unknown): SignedEvent {
  const body = JSON.stringify(event);
  return { headers: { [SIGNATURE_HEADER]: digest(secret, body).toString('hex') }, body };
}

function verify(secret: string, { headers, rawBody }: WebhookInput): unknown {
  const given = Buffer.from(headers.get(SIGNATURE_HEADER) ?? '', 'hex');
  const expected = digest(secret, rawBody);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new InvalidSignatureError('署名が一致しません');
  }
  return JSON.parse(rawBody);
}

const payoutEventSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...{ id: z.string().min(1), type: z.literal('account.updated'), reference: z.string() },
  }),
  z.strictObject({
    ...{ id: z.string().min(1), type: z.enum(['payout.paid', 'payout.failed']) },
    ...{ payoutId: z.uuid(), key: z.string() },
  }),
]);

/** お金の動かない振込。入力欄は出さず、登録するとすぐに振り込める状態になる。 */
export class FakePayoutProvider implements PayoutProvider {
  readonly name = 'fake';
  readonly countries: readonly string[];
  /** 実際に送った振込。同じ key で2回頼まれても、1つしか入らない。 */
  readonly sent = new Map<string, SendInput>();
  readonly #secret: string;
  /** どの口座も、この状態だと答える。 */
  status: PayoutAccountStatus;
  /** 替えた口座。null なら消した。なければ、初めに入れた口座のまま。 */
  readonly banks = new Map<string, PayoutAccount['bank']>();
  /** 口座の欄を出したかどうか。 */
  readonly opened: { reference: string; form: 'onboarding' | 'documents' | 'bank' }[] = [];

  constructor(options: { secret: string; countries?: string[]; status?: PayoutAccountStatus }) {
    this.#secret = options.secret;
    this.countries = options.countries ?? ['JP'];
    this.status = options.status ?? 'ready';
  }

  startOnboarding({ developerId, collectsBank }: OnboardingInput): Promise<Onboarding> {
    const reference = `acct_${developerId}`;
    this.opened.push({ reference, form: collectsBank ? 'onboarding' : 'documents' });
    return Promise.resolve({ reference, action: { type: 'none' } });
  }

  startBankChange(reference: string): Promise<Onboarding['action']> {
    this.opened.push({ reference, form: 'bank' });
    return Promise.resolve({ type: 'none' });
  }

  getAccount(reference: string): Promise<PayoutAccount> {
    const changed = this.banks.get(reference);
    const bank = {
      ...{ id: 'bank_1', holder: 'テスト タロウ', label: 'テスト銀行 下4桁 1111' },
      // 決めなければ、開発者ごとに違う口座にする。
      fingerprint: `bank_${reference}`,
    };
    return Promise.resolve({
      status: this.status,
      name: 'テスト タロウ',
      bank: changed === undefined ? bank : changed,
    });
  }

  send(input: SendInput): Promise<void> {
    if (!this.sent.has(input.key)) this.sent.set(input.key, input);
    return Promise.resolve();
  }

  // 署名の誤りを、本物と同じように、投げるのではなく失敗した Promise で返す。
  // eslint-disable-next-line @typescript-eslint/require-await
  async parseEvent(input: WebhookInput): Promise<PayoutEvent | null> {
    return payoutEventSchema.parse(verify(this.#secret, input));
  }

  signedEvent(event: PayoutEvent): SignedEvent {
    return sign(this.#secret, event);
  }
}

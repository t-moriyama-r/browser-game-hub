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
  type RiskEvent,
  type SavedCard,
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
} from './payout.ts';
import {
  paymentTag,
  readTag,
  RefundRefusedError,
  type MoneyMove,
  type Payee,
  type PayoutSender,
  type RefundInput,
  type ReturnRecord,
  type SendInput,
} from './payout-sender.ts';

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
    authentication: z.string().nullish(),
    customer: z.string().nullish(),
    holdUntil: z.coerce.date().optional(),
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
    currency: z.string().optional(),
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
  /** 引き落とした支払いと、引き落とさずに放した支払い。 */
  readonly captured: string[] = [];
  /** 引き落とすように頼まれた額。 */
  readonly capturedAmounts = new Map<string, number>();
  readonly released: string[] = [];
  /** 期限より前に閉じた支払い。 */
  readonly expired: string[] = [];
  /** 会社の側に残る顧客と、残すと選んだカード。選ばなければ null。カードを外すと消える。 */
  readonly customers = new Map<string, { card: SavedCard | null; createdAt: Date }>();
  /** 頼まれた支払いの画面の、カードの扱い。 */
  readonly cardUses = new Map<string, CheckoutInput['card']>();
  /** 支払いの画面で押さえるように頼まれた額。 */
  readonly requested = new Map<string, number>();
  /** 作った通知。受け口に届けなければ、届かなかった通知になる。 */
  readonly #events: SignedAt[] = [];
  /** 支払いの画面。会社の側に残る記録なので、こちらのデータベースからは変えられない。 */
  readonly #checkouts = new Map<string, { tag: string; createdAt: Date }>();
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
    const reference = `fake_${input.orderId}`;
    this.cardUses.set(input.orderId, input.card);
    this.requested.set(input.orderId, input.amount);
    this.#checkouts.set(reference, {
      tag: paymentTag(input.orderId, input.developerId),
      createdAt: new Date(),
    });
    return Promise.resolve({
      reference,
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

  /** 会社の口座で動いたお金。本物と同じく、通知が届いていなくても入る。 */
  moves(): MoneyMove[] {
    return [...this.#checkouts].flatMap(([reference, { tag, createdAt }]) => {
      const owner = readTag(tag);
      const own = this.#events.filter(({ event }) => `fake_${orderOf(event)}` === reference);
      const paid = own.find(({ event }) => event.type === 'payment.succeeded')?.event;
      if (!owner || !paid || !('orderId' in paid)) return [];
      const { paymentId, amount: sale, id } = paid;
      const at = this.paidAt.get(owner.order) ?? createdAt;
      const found: MoneyMove[] = [
        // 手数料は3.6%。
        {
          ...{ id: `txn_${id}`, at, amount: sale, type: 'sale', paymentId, ...owner },
          fee: Math.ceil((sale * 36) / 1_000),
        },
      ];
      let returned = 0;
      /** 申し立ての番号ごとの、引かれている額。 */
      const held = new Map<string, number>();
      const add = (one: SignedAt, kind: ReturnRecord['kind'], amount: number) => {
        if (amount === 0) return;
        const returnId = kind === 'refund' ? `re_${owner.order}` : disputeOf(one.event);
        const past = found.filter(
          (move) => move.type === 'return' && move.kind === 'refund',
        ).length;
        found.push({
          id: kind === 'refund' ? refundId(owner.order, past) : `txn_${one.event.id}`,
          ...{ at: one.createdAt, amount },
          ...{ type: 'return', paymentId, returnId, kind },
        });
      };
      for (const one of own) {
        const { event } = one;
        const amount = 'amount' in event ? (event.amount ?? 0) : 0;
        // 返金の通知は、それまでに返した合計を伝える。
        const back = event.type === 'payment.refund_failed' ? Math.max(returned, amount) : amount;
        if (event.type === 'payment.refunded' || event.type === 'payment.refund_failed') {
          add(one, 'refund', Math.min(0, returned - back));
          returned = Math.max(returned, back);
        }
        if (event.type === 'payment.refund_failed') {
          add(one, 'refund', amount);
          returned -= amount;
        }
        const dispute = disputeOf(event);
        if (event.type === 'payment.disputed' && !held.has(dispute)) {
          const rest = sale - returned - [...held.values()].reduce((sum, one) => sum + one, 0);
          const taken = Math.min(rest, amount || rest);
          held.set(dispute, taken);
          add(one, 'dispute', 0 - taken);
        }
        if (event.type === 'payment.dispute_won') {
          add(one, 'dispute', held.get(dispute) ?? 0);
          held.set(dispute, 0);
        }
      }
      return found;
    });
  }
  /** 払った時刻。決めなければ、支払いの画面を作った時刻になる。 */
  readonly paidAt = new Map<string, Date>();

  // eslint-disable-next-line @typescript-eslint/require-await
  async parseEvent(input: WebhookInput): Promise<PaymentEvent | null> {
    return eventSchema.parse(verify(this.#secret, input));
  }

  capture(paymentId: string, amount?: number): Promise<boolean> {
    this.captured.push(paymentId);
    if (amount !== undefined) this.capturedAmounts.set(paymentId, amount);
    return Promise.resolve(true);
  }

  cancelAuthorization(paymentId: string): Promise<boolean> {
    if (this.captured.includes(paymentId)) return Promise.resolve(false);
    this.released.push(paymentId);
    return Promise.resolve(true);
  }

  /** 支払いの画面でできる顧客。残すと選ばなければ、カードは読めない。 */
  newCustomer(isSaving: boolean): string {
    const id = `cus_${randomUUID()}`;
    const card = { brand: 'visa', last4: '4242', expiresYear: 2030, expiresMonth: 8 };
    this.customers.set(id, { card: isSaving ? card : null, createdAt: new Date() });
    return id;
  }

  savedCard(customer: string): Promise<SavedCard | null> {
    return Promise.resolve(this.customers.get(customer)?.card ?? null);
  }

  forgetCards(customer: string): Promise<void> {
    this.customers.delete(customer);
    return Promise.resolve();
  }

  listCustomers({ since, until }: { since: Date; until: Date }): Promise<string[]> {
    return Promise.resolve(
      [...this.customers]
        .filter(([, { createdAt }]) => createdAt >= since && createdAt < until)
        .map(([id]) => id),
    );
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
      ...{ currency: 'JPY', cardId: `card_${event.orderId}`, authentication: 'authenticated' },
      ...event,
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

/** その注文で、何番目に動いた返金か。 */
const refundId = (order: string, index: number) => `txn_re_${order}_${index}`;
/** 番号のない申し立ては、1つの支払いに1件とみる。 */
const disputeOf = (event: PaymentEvent): string =>
  ('disputeId' in event && event.disputeId) || `dp_${orderOf(event)}`;
type SignedAt = { event: PaymentEvent; createdAt: Date };
const orderOf = (event: PaymentEvent): string =>
  'orderId' in event ? event.orderId : event.paymentId.replace(/^pay_/, '');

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
      ...{ id: 'bank_1', holder: 'テスト タロウ', label: 'テスト銀行 下4桁 1111', last4: '1111' },
      // 決めなければ、開発者ごとに違う口座にする。
      fingerprint: `bank_${reference}`,
    };
    return Promise.resolve({
      status: this.status,
      name: 'テスト タロウ',
      bank: changed === undefined ? bank : changed,
    });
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

/** お金の動かない送金。会社の側の記録は、同じく偽物の決済と振込先から読む。 */
export class FakePayoutSender implements PayoutSender {
  readonly name = 'fake';
  /** 実際に送った振込。同じ key で2回頼まれても、1つしか入らない。 */
  readonly sent = new Map<string, SendInput>();
  /** 会社の口座から出たお金。 */
  readonly transfers: (Pick<SendInput, 'key' | 'payoutId' | 'account' | 'amount'> & {
    id: string;
    at: Date;
    takenBackAt: Date | null;
  })[] = [];
  /** 頼まれた返金の、注文の番号と額。返金の通知は、signedEvent で別に作る。 */
  readonly refundRequests: { orderId: string; amount: number }[] = [];
  /** 返金を受け付けない注文。 */
  readonly refusing = new Set<string>();
  /** 返金を受け付けるだけで、お金をまだ動かさない注文。ここから消すと、その返金は取り消されたことになる。 */
  readonly slow = new Set<string>();
  /** 銀行での結果。決めなければ、まだ届いていない。 */
  readonly results = new Map<string, 'paid' | 'failed'>();
  readonly #payments: FakePaymentProvider;
  readonly #payouts: FakePayoutProvider;

  constructor(payments: FakePaymentProvider, payouts: FakePayoutProvider) {
    this.#payments = payments;
    this.#payouts = payouts;
  }

  /** 時刻は選ばず、全部を渡す。払った時刻はテストで昔にすることがあり、同じ動きは、受け取る側が番号で見分ける。 */
  listMoney(): Promise<MoneyMove[]> {
    const sent = this.transfers.flatMap(
      ({ id, at, amount, key, payoutId, account, takenBackAt }): MoneyMove[] => [
        {
          ...{ id: `txn_${id}`, at, amount: 0 - amount },
          ...{ type: 'transfer', transferId: id, payoutId, key, account },
        },
        ...(takenBackAt
          ? [
              {
                id: `txn_back_${id}`,
                at: takenBackAt,
                amount,
                type: 'back',
                transferId: id,
              } as const,
            ]
          : []),
      ],
    );
    return Promise.resolve([...this.#payments.moves(), ...sent]);
  }

  /** 返金の動きは、あとで signedEvent で結果を作ったときと、同じ番号になる。 */
  refund({ order, paymentId, sale, total, amount }: RefundInput): Promise<ReturnRecord[]> {
    if (this.refusing.has(order)) return Promise.reject(new RefundRefusedError('too old'));
    const moved = this.#refundsOf(paymentId);
    const returned = 0 - moved.reduce((sum, one) => sum + one.amount, 0);
    const left = Math.min(Math.min(total, sale) - returned, amount);
    if (left <= 0) return Promise.resolve(moved);
    this.refundRequests.push({ orderId: order, amount: left });
    const id = this.slow.has(order) ? null : refundId(order, moved.length);
    return Promise.resolve([...moved, this.#refundOf(order, left, id)]);
  }

  returnsOf({ paymentId }: Pick<RefundInput, 'paymentId'>): Promise<ReturnRecord[]> {
    const moved = this.#refundsOf(paymentId);
    const returned = 0 - moved.reduce((sum, one) => sum + one.amount, 0);
    const asked = this.refundRequests.filter(
      ({ orderId }) => this.slow.has(orderId) && `pay_${orderId}` === paymentId,
    );
    const total = asked.reduce((sum, { amount }) => sum + amount, 0);
    const [last] = asked;
    return Promise.resolve([
      ...moved,
      ...(last && total > returned ? [this.#refundOf(last.orderId, total - returned, null)] : []),
    ]);
  }

  /** お金の動いた返金。 */
  #refundsOf(paymentId: string) {
    return this.#payments
      .moves()
      .flatMap((m) =>
        m.type === 'return' && m.kind === 'refund' && m.paymentId === paymentId ? [m] : [],
      );
  }

  #refundOf(order: string, amount: number, id: string | null): ReturnRecord {
    const returnId = `re_${order}`;
    return { id, returnId, kind: 'refund', at: new Date(), amount: 0 - amount };
  }

  async getPayee(account: string): Promise<Payee> {
    const { bank } = await this.#payouts.getAccount(account);
    return { bank, email: `${account}@example.com` };
  }

  resultOf({ key }: Pick<SendInput, 'key'>): Promise<'pending' | 'paid' | 'failed' | null> {
    return Promise.resolve(this.sent.has(key) ? (this.results.get(key) ?? 'pending') : null);
  }

  takeBack({ key }: Pick<SendInput, 'key'>): Promise<boolean> {
    const found = this.transfers.find((transfer) => transfer.key === key);
    if (found) found.takenBackAt ??= new Date();
    return Promise.resolve(found !== undefined);
  }

  send(input: SendInput): Promise<void> {
    const { key, payoutId, account, amount } = input;
    if (!this.sent.has(key)) {
      this.sent.set(key, input);
      this.transfers.push({
        ...{ id: `tr_${key}`, key, payoutId, account, amount, at: new Date(), takenBackAt: null },
      });
    }
    return Promise.resolve();
  }
}

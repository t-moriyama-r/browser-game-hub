import type { Book, PaymentRecord, SentRecord } from './book.ts';

/** 控えから、一度に引く数。 */
const AT_ONCE = 50;

/**
 * 1回分のあいだ、控えの支払いの記録を手元に置く。控えに書くのはこのプログラムだけで、同時に1つしか動かないので、古くならない。
 * 変えた記録は flush で控えに書く。それまでに落ちたら、次の回に、会社から同じ動きを読み直す。
 */
export class Shelf {
  readonly #book: Book;
  readonly #sent: Map<string, SentRecord>;
  readonly #payments = new Map<string, PaymentRecord | null>();
  readonly #orders = new Map<string, string | null>();
  readonly #changed = new Set<string>();

  constructor(book: Book, sent: Map<string, SentRecord>) {
    this.#book = book;
    this.#sent = sent;
  }

  async find(paymentId: string): Promise<PaymentRecord | null> {
    let found = this.#payments.get(paymentId);
    if (found === undefined) {
      const kept = await this.#book.payment.get(paymentId);
      found = kept && this.#settled(kept);
      this.#payments.set(paymentId, found);
    }
    return found;
  }

  /** 注文の番号から引く。会社に支払いがなければ null。 */
  async of(order: string): Promise<PaymentRecord | null> {
    let paymentId = this.#orders.get(order);
    if (paymentId === undefined) {
      paymentId = await this.#book.payment.idOf(order);
      this.#orders.set(order, paymentId);
    }
    return paymentId === null ? null : this.find(paymentId);
  }

  /** 注文の番号ごとの記録。会社にないものは入らない。 */
  async list(orders: Iterable<string>): Promise<Map<string, PaymentRecord>> {
    const wanted = [...new Set(orders)];
    const found = new Map<string, PaymentRecord>();
    for (let i = 0; i < wanted.length; i += AT_ONCE)
      for (const payment of await Promise.all(
        wanted.slice(i, i + AT_ONCE).map((order) => this.of(order)),
      ))
        if (payment) found.set(payment.order, payment);
    return found;
  }

  /** その開発者の、返金か申し立てのあった支払い。 */
  async listReturned(developer: string): Promise<PaymentRecord[]> {
    return this.#findAll(await this.#book.payment.listReturned(developer));
  }

  /** その間に引き落とした支払い。flush したあとで読む。 */
  async listPaid(since: Date, until: Date): Promise<PaymentRecord[]> {
    const found = await this.#findAll(await this.#book.payment.listPaid(since, until));
    return found.filter(({ paidAt }) => paidAt >= since.getTime());
  }

  async #findAll(ids: string[]): Promise<PaymentRecord[]> {
    const found: PaymentRecord[] = [];
    for (let i = 0; i < ids.length; i += AT_ONCE)
      for (const payment of await Promise.all(ids.slice(i, i + AT_ONCE).map((id) => this.find(id))))
        if (payment) found.push(payment);
    return found;
  }

  change(payment: PaymentRecord): void {
    this.#payments.set(payment.paymentId, payment);
    this.#orders.set(payment.order, payment.paymentId);
    this.#changed.add(payment.paymentId);
  }

  async flush(): Promise<void> {
    const changed = [...this.#changed].flatMap((id) => this.#payments.get(id) ?? []);
    await this.#book.payment.put(changed);
    this.#changed.clear();
  }

  /** 「途中」と書く前に落ちた、書きかけの分を除く。 */
  #settled(payment: PaymentRecord): PaymentRecord {
    const parts = Object.entries(payment.parts).filter(
      ([id, { token }]) => this.#sent.get(id)?.token === token,
    );
    return { ...payment, parts: Object.fromEntries(parts) };
  }
}

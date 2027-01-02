/** カードごとの上限と、申し立てを受けたカードの停止。 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { schema, type Transaction } from '@game-api/db';
import type { RiskEvent } from '@game-api/payments';
import type { CoreOptions } from '@game-api/core';
import { rounds } from '@game-api/server';
import { cardMark, whyNotCard } from '../packages/core/src/cards.ts';
import { by, temporaryHarness } from './support/harness.ts';
import { memoryQueue } from './support/memory-queue.ts';

const { orders, stoppedCards } = schema;
const DAY = 24 * 60 * 60 * 1000;

afterEach(() => vi.useRealTimers());

async function shop(options: Partial<CoreOptions> = {}) {
  const t = await temporaryHarness({
    cardRule: { monthlyLimit: 700, stopDays: 90 },
    ...options,
  });
  const { game } = await t.newGame();
  type Player = Awaited<ReturnType<typeof t.newPlayer>>;
  const start = async (player: Player, product: string) => {
    const order = await t.order(player, product);
    await t.core.startCheckout(player.userId, order.id);
    return order;
  };
  /** このカードを入れる。引き落としたなら、その知らせも届く。 */
  const enter = async (order: { id: string; amount: number }, cardId: string | null) => {
    const result = await t.authorize(order.id, order.amount, 'JP', cardId);
    if (t.provider.captured.includes(`pay_${order.id}`)) await t.pay(order.id, order.amount);
    return 'reason' in result ? result.reason : result.status;
  };
  const buyWith = async (player: Player, product: string, cardId: string) =>
    enter(await start(player, product), cardId);
  const rowOf = (id: string) => t.db.query.orders.findFirst({ where: eq(orders.id, id) });
  // データベースはほかのテストと同じなので、カードはテストごとに変える。
  const card = `card-${randomUUID()}`;
  return { ...t, card, game, start, enter, buyWith, rowOf, person: () => t.newPlayer(game.id) };
}

describe('カードごとの1か月の上限', () => {
  test('TC-140-01: 会員を分けても、同じカードの額を合わせて数え、超える分は引き落とさない', async () => {
    const s = await shop();
    const [first, second] = [await s.person(), await s.person()];
    // stage2 は300円。
    expect(await s.buyWith(first, 'stage2', s.card)).toBe('applied');
    expect(await s.buyWith(second, 'stage2', s.card)).toBe('applied');
    const third = await s.person();
    const order = await s.start(third, 'stage2');
    expect(await s.enter(order, s.card)).toBe('card_limit');
    expect(s.provider.released).toEqual([`pay_${order.id}`]);
    expect(await s.quantities(third.id)).toEqual({});
    expect((await s.core.getOrder(order.id, { userId: third.userId })).refused).toBe('card_limit');
    // 別のカードなら、すぐに買える。
    expect(await s.buyWith(third, 'stage2', `${s.card}-other`)).toBe('applied');
  });

  test('TC-140-02: 返金した分と先月の分は数えず、月が替わるとまた買える', async () => {
    const s = await shop();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-31T10:00:00+09:00') });
    const paid = await s.start(await s.person(), 'stage2');
    expect(await s.enter(paid, s.card)).toBe('applied');
    expect(await s.buyWith(await s.person(), 'stage2', s.card)).toBe('applied');
    expect(await s.buyWith(await s.person(), 'stage2', s.card)).toBe('card_limit');
    await s.refund(paid.id, paid.amount);
    expect(await s.buyWith(await s.person(), 'stage2', s.card)).toBe('applied');
    expect(await s.buyWith(await s.person(), 'stage2', s.card)).toBe('card_limit');
    vi.setSystemTime(new Date('2027-02-01T00:00:01+09:00'));
    expect(await s.buyWith(await s.person(), 'stage2', s.card)).toBe('applied');
  });

  test('TC-140-03: 同じカードの支払いが同時に届いても、合計は上限を超えない', async () => {
    const s = await shop();
    const waiting = await Promise.all(
      Array.from({ length: 6 }, async () => s.start(await s.person(), 'stage2')),
    );
    await Promise.all(waiting.map((order) => s.authorize(order.id, order.amount, 'JP', s.card)));
    expect(s.provider.captured).toHaveLength(2);
    expect(s.provider.released).toHaveLength(4);
  });

  test('TC-140-15: 引き落としを待つ注文は取り消せず、合計からも外れない', async () => {
    const s = await shop();
    const results: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const player = await s.person();
      const { id, amount } = await s.start(player, 'stage2');
      const result = await s.authorize(id, amount, 'JP', s.card);
      results.push('reason' in result ? result.reason : result.status);
      // 品を渡したあとは、買う人の画面からは取り消せない。
      if (i < 2) {
        const refused = { code: 'conflict' };
        await expect(s.core.cancelOrder(player.userId, id)).rejects.toMatchObject(refused);
      }
    }
    expect(results).toEqual(['applied', 'applied', 'card_limit', 'card_limit']);
  });

  test('TC-264-27: 断った枠を放せたか分からない間は、注文を取り消しても、合計から外れない', async () => {
    const s = await shop();
    const release = s.provider.cancelAuthorization.bind(s.provider);
    s.provider.cancelAuthorization = () => Promise.reject(new Error('offline'));
    for (let i = 0; i < 2; i += 1) {
      const player = await s.person();
      const { id, amount } = await s.start(player, 'stage2');
      await expect(s.authorize(id, amount, 'US', s.card)).rejects.toThrow('offline');
      await s.core.cancelOrder(player.userId, id);
    }
    s.provider.cancelAuthorization = release;
    expect(await s.buyWith(await s.person(), 'stage2', s.card)).toBe('card_limit');
  });

  test('TC-140-16: 開発者が違っても、同じカードの支払いは1つずつ見る', async () => {
    const s = await shop();
    const rule = {
      ...{ cardRule: { monthlyLimit: 500, stopDays: 90 } },
      ...{ itemSecret: 'item-secret', formerItemSecrets: [] },
    };
    const waiting = [
      await s.start(await s.person(), 'stage2'),
      await s.start(await s.person(), 'stage2'),
    ];
    const look = async (tx: Transaction, { id, amount }: { id: string; amount: number }) => {
      await tx.update(orders).set({ cardMark: s.card }).where(eq(orders.id, id));
      return whyNotCard(tx, rule, { id, amount }, [s.card]);
    };
    const [first, second] = waiting as [(typeof waiting)[0], (typeof waiting)[0]];
    let isSeen = false;
    let later: Promise<string | null> = Promise.resolve(null);
    await s.db.transaction(async (tx) => {
      expect(await look(tx, first)).toBeNull();
      later = s.db.transaction((other) => look(other, second)).finally(() => (isSeen = true));
      // 前の支払いが決まるまで、答えを出さずに待つ。
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(isSeen).toBe(false);
    });
    expect(await later).toBe('card_limit');
  });

  test('TC-140-04: カードを見分けられなければ引き落とさない。上限を置かなければ数えない', async () => {
    const s = await shop({ cardRule: { monthlyLimit: null, stopDays: 90 } });
    expect(await s.enter(await s.start(await s.person(), 'stage2'), null)).toBe('card_unknown');
    for (let i = 0; i < 4; i += 1) {
      expect(await s.buyWith(await s.person(), 'stage2', s.card)).toBe('applied');
    }
  });
});

describe('申し立てを受けたカード', () => {
  test('TC-140-05: 別の会員でも買えず、勝つとまた買える', async () => {
    const s = await shop();
    const order = await s.start(await s.person(), 'stage2');
    await s.enter(order, s.card);
    await s.risk('payment.disputed', order.id, { disputeId: 'd1' });
    const other = await s.person();
    expect(await s.buyWith(other, 'stage2', s.card)).toBe('card_stopped');
    expect(await s.quantities(other.id)).toEqual({});
    await s.risk('payment.dispute_won', order.id, { disputeId: 'd1' });
    expect(await s.buyWith(other, 'stage2', s.card)).toBe('applied');
  });

  test('TC-140-06: 結果が出るまでは何日でも買えず、負けるとその日から決めた日数だけ買えない。退会しても同じ', async () => {
    const s = await shop({ cardRule: { monthlyLimit: null, stopDays: 90 } });
    const person = await s.person();
    const order = await s.start(person, 'stage2');
    await s.enter(order, s.card);
    await s.risk('payment.disputed', order.id, { disputeId: 'd1' });
    await s.core.deleteMe(person.userId);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    /** その日に、別の会員が買おうとする。見回りのあとでも、同じ結果になる。 */
    const buyOn = async (day: number) => {
      vi.setSystemTime(start + day * DAY);
      await s.core.tidyCards();
      return s.buyWith(await s.person(), 'stage2', s.card);
    };
    expect(await buyOn(100)).toBe('card_stopped');
    await s.risk('payment.dispute_lost', order.id, { disputeId: 'd1' });
    expect(await buyOn(189)).toBe('card_stopped');
    expect(await buyOn(192)).toBe('applied');
    expect(await s.db.$count(stoppedCards, eq(stoppedCards.orderId, order.id))).toBe(0);
  });

  test.each<[string, RiskEvent['type'][], boolean]>([
    ['申し立てが届いた', ['payment.disputed'], true],
    ['負けた', ['payment.disputed', 'payment.dispute_lost'], true],
    ['負けが先に届いた', ['payment.dispute_lost', 'payment.disputed'], true],
    ['勝った', ['payment.disputed', 'payment.dispute_won'], false],
    ['勝ちが先に届いた', ['payment.dispute_won', 'payment.disputed'], false],
  ])('TC-140-13: 先に返金した支払いでも、%sときの結果は変わらない', async (_, types, isStopped) => {
    const s = await shop();
    const order = await s.start(await s.person(), 'stage2');
    await s.enter(order, s.card);
    await s.refund(order.id, order.amount);
    for (const type of types) await s.risk(type, order.id, { disputeId: 'd1' });
    const expected = isStopped ? 'card_stopped' : 'applied';
    expect(await s.buyWith(await s.person(), 'stage2', s.card)).toBe(expected);
  });

  test('TC-140-14: 1つの支払いに2つの申し立てがあれば、1つに負けたあとで、もう1つに勝っても止めておく', async () => {
    const s = await shop();
    const order = await s.start(await s.person(), 'stage2');
    await s.enter(order, s.card);
    for (const disputeId of ['d1', 'd2']) {
      await s.risk('payment.disputed', order.id, { disputeId });
    }
    await s.risk('payment.dispute_lost', order.id, { disputeId: 'd1' });
    // もう1つの結果が出るまでは、日数がたっても切れない。
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    const buyOn = async (day: number) => {
      vi.setSystemTime(start + day * DAY);
      await s.core.tidyCards();
      return s.buyWith(await s.person(), 'stage2', s.card);
    };
    expect(await buyOn(100)).toBe('card_stopped');
    await s.risk('payment.dispute_won', order.id, { disputeId: 'd2' });
    expect(await buyOn(189)).toBe('card_stopped');
    expect(await buyOn(192)).toBe('applied');
  });

  test('TC-140-17: 結果が出る前に運営が解いたカードは、負けるとまた止まる', async () => {
    const s = await shop();
    const order = await s.start(await s.person(), 'stage2');
    await s.enter(order, s.card);
    await s.risk('payment.disputed', order.id, { disputeId: 'd1' });
    await s.core.allowStoppedCard(order.id, by());
    await s.risk('payment.dispute_lost', order.id, { disputeId: 'd1' });
    expect(await s.buyWith(await s.person(), 'stage2', s.card)).toBe('card_stopped');
  });

  test('TC-140-07: 印を消したあとに届いた申し立てでは、カードを決済会社に聞いて止める。聞けなくても申し立ては片付く', async () => {
    const s = await shop();
    const order = await s.start(await s.person(), 'stage2');
    await s.enter(order, s.card);
    await s.db.update(orders).set({ cardMark: null }).where(eq(orders.id, order.id));
    const ask = vi.spyOn(s.provider, 'cardOf').mockRejectedValue(new Error('down'));
    await s.risk('payment.disputed', order.id, { disputeId: 'd1' });
    expect((await s.rowOf(order.id))?.status).toBe('disputed');
    await expect(s.core.tidyCards()).rejects.toThrow();
    ask.mockRestore();
    await s.core.tidyCards();
    expect(await s.buyWith(await s.person(), 'stage2', s.card)).toBe('card_stopped');
  });

  test('TC-140-08: 運営は、断られた注文からもとの注文をたどり、停止を解ける', async () => {
    const s = await shop();
    const order = await s.start(await s.person(), 'stage2');
    await s.enter(order, s.card);
    await s.risk('payment.dispute_lost', order.id, { disputeId: 'd1' });
    const refused = await s.start(await s.person(), 'stage2');
    expect(await s.enter(refused, s.card)).toBe('card_stopped');
    for (const id of [refused.id, order.id]) {
      expect(await s.core.findOrders(id)).toMatchObject([{ id, cardStoppedBy: order.id }]);
    }
    await s.core.allowStoppedCard(order.id, by());
    expect(await s.core.findOrders(refused.id)).toMatchObject([{ cardStoppedBy: null }]);
    expect(await s.buyWith(await s.person(), 'stage2', s.card)).toBe('applied');
    await expect(s.core.allowStoppedCard(order.id, by())).rejects.toMatchObject({
      code: 'invalid_request',
    });
  });
});

describe('カードを見分ける仕事', () => {
  /** 印の消えた注文に、申し立てが届いたところ。 */
  async function disputed() {
    const q = memoryQueue();
    const s = await shop({ queue: q.queue });
    await s.db.delete(stoppedCards);
    const order = await s.start(await s.person(), 'stage2');
    await s.enter(order, s.card);
    await s.db.update(orders).set({ cardMark: null }).where(eq(orders.id, order.id));
    q.clear();
    const risk = (type: RiskEvent['type']) => s.risk(type, order.id, { disputeId: 'd1' });
    return { ...s, q, order, risk, buy: async () => s.buyWith(await s.person(), 'stage2', s.card) };
  }

  test('TC-179-01: 見分けられないカードを止めたら、見回りを待たずに決済会社に聞く', async () => {
    const t = await disputed();
    await t.risk('payment.disputed');
    expect(t.q.waits('cards')).toEqual([0]);
    await t.q.work(t.core);
    expect(await t.buy()).toBe('card_stopped');
    // もう分かっているので、聞き直さない。
    t.q.clear();
    const ask = vi.spyOn(t.provider, 'cardOf');
    await t.risk('payment.dispute_lost');
    expect(t.q.waits('cards')).toEqual([]);
    expect(ask).not.toHaveBeenCalled();
  });

  test('TC-179-02: 決済会社に聞けなければ、列に残してやり直す。申し立てを取り下げられたら聞かない', async () => {
    const t = await disputed();
    const ask = vi.spyOn(t.provider, 'cardOf').mockRejectedValueOnce(new Error('休み'));
    await t.risk('payment.disputed');
    const job = { kind: 'cards', at: new Date().toISOString() } as const;
    await expect(t.core.runJob(job)).rejects.toThrow();
    // 答えで分からなければ、失敗にも停止にもしない。
    ask.mockResolvedValueOnce(null);
    expect(await t.core.runJob(job)).toBe(true);
    // 途中で止められたら、残りを頼み直す。
    t.q.clear();
    await t.core.runJob(job, { signal: AbortSignal.abort() });
    expect(t.q.waits('cards')).toEqual([0]);
    await t.core.runJob(job);
    expect(await t.buy()).toBe('card_stopped');
    expect(ask).toHaveBeenCalledTimes(3);
    t.q.clear();
    await t.risk('payment.dispute_won');
    expect(t.q.waits('cards')).toEqual([]);
    expect(await t.buy()).toBe('applied');
  });
});

describe('カードの印', () => {
  test('TC-140-09: 決済会社の番号は残さず、鍵がなければ同じ印を作れない。翌月の終わりに消す', async () => {
    const s = await shop();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-05T10:00:00+09:00') });
    const { id, amount } = await s.start(await s.person(), 'stage2');
    await s.enter({ id, amount }, s.card);
    const row = await s.rowOf(id);
    expect(row?.cardMark).toMatch(/^[\w-]{8}\.[\w-]{43}$/);
    expect(JSON.stringify(row)).not.toContain(s.card);
    const secrets = { itemSecret: 'another', formerItemSecrets: [] };
    expect(cardMark(secrets, 'fake', s.card)).not.toBe(row?.cardMark);
    vi.setSystemTime(new Date('2027-02-28T23:59:00+09:00'));
    await s.core.tidyCards();
    expect((await s.rowOf(id))?.cardMark).toBe(row?.cardMark);
    vi.setSystemTime(new Date('2027-03-01T00:00:01+09:00'));
    // 決まった間隔で動く見回りが、片付けまで動かす。
    const round = rounds({ core: s.core, db: s.db, revoker: undefined }).find(
      ({ name }) => name === 'limits',
    );
    await round?.run({ signal: new AbortController().signal, onStep: () => undefined });
    expect((await s.rowOf(id))?.cardMark).toBeNull();
  });

  test('TC-140-10: 合言葉を替えても、前の印のカードを同じカードとして数え、止めた分も画面から解ける', async () => {
    const before = await shop({ itemSecret: 'former' });
    await before.db.delete(stoppedCards);
    const { card } = before;
    const disputed = await before.start(await before.person(), 'stage2');
    await before.enter(disputed, card);
    await before.buyWith(await before.person(), 'stage2', card);
    const forgot = await shop({ itemSecret: 'next' });
    expect(await forgot.buyWith(await forgot.person(), 'stage2', card)).toBe('applied');
    const after = await shop({ itemSecret: 'next', formerItemSecrets: ['former'] });
    expect(await after.buyWith(await after.person(), 'stage2', card)).toBe('card_limit');
    await before.risk('payment.disputed', disputed.id, { disputeId: 'd1' });
    // 前の値を設定に残していなければ、止めたカードかどうかが分からないので、通さない。
    expect(await forgot.buyWith(await forgot.person(), 'stage2', card)).toBe('card_later');
    const refused = await after.start(await after.person(), 'stage2');
    expect(await after.enter(refused, card)).toBe('card_stopped');
    expect(await after.core.findOrders(refused.id)).toMatchObject([{ cardStoppedBy: disputed.id }]);
    await after.core.allowStoppedCard(disputed.id, by());
    expect(await after.buyWith(await after.person(), 'stage2', card)).toBe('card_limit');
  });
});

/** カードごとの上限と、申し立てを受けたカードの停止。 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { schema } from '@game-api/db';
import type { CoreOptions } from '@game-api/core';
import { cardMark } from '../packages/core/src/cards.ts';
import { by, temporaryHarness } from './support/harness.ts';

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

  test('TC-140-06: 負けると決めた日数だけ買えない。退会して登録し直しても同じ', async () => {
    const s = await shop({ cardRule: { monthlyLimit: null, stopDays: 90 } });
    const person = await s.person();
    const order = await s.start(person, 'stage2');
    await s.enter(order, s.card);
    await s.risk('payment.dispute_lost', order.id, { disputeId: 'd1' });
    await s.core.deleteMe(person.userId);
    await s.core.forgetCards();
    expect(await s.buyWith(await s.person(), 'stage2', s.card)).toBe('card_stopped');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 92 * DAY });
    await s.core.forgetCards();
    const kept = eq(stoppedCards.orderId, order.id);
    expect(await s.db.$count(stoppedCards, kept)).toBe(0);
    expect(await s.buyWith(await s.person(), 'stage2', s.card)).toBe('applied');
  });

  test('TC-140-07: 印を消したあとに届いた申し立てでも、カードを決済会社に聞いて止める', async () => {
    const s = await shop();
    const order = await s.start(await s.person(), 'stage2');
    await s.enter(order, s.card);
    await s.db.update(orders).set({ cardMark: null }).where(eq(orders.id, order.id));
    await s.risk('payment.disputed', order.id, { disputeId: 'd1' });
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

describe('カードの印', () => {
  test('TC-140-09: 決済会社の番号は残さず、鍵がなければ同じ印を作れない。翌月の終わりに消す', async () => {
    const s = await shop();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-05T10:00:00+09:00') });
    const { id, amount } = await s.start(await s.person(), 'stage2');
    await s.enter({ id, amount }, s.card);
    const row = await s.rowOf(id);
    expect(row?.cardMark).toMatch(/^[\w-]{43}$/);
    expect(JSON.stringify(row)).not.toContain(s.card);
    const secrets = { itemSecret: 'another', formerItemSecrets: [] };
    expect(cardMark(secrets, 'fake', s.card)).not.toBe(row?.cardMark);
    vi.setSystemTime(new Date('2027-02-28T23:59:00+09:00'));
    await s.core.forgetCards();
    expect((await s.rowOf(id))?.cardMark).toBe(row?.cardMark);
    vi.setSystemTime(new Date('2027-03-01T00:00:01+09:00'));
    await s.core.forgetCards();
    expect((await s.rowOf(id))?.cardMark).toBeNull();
  });

  test('TC-140-10: 合言葉を替えても、前の印のカードを同じカードとして数える', async () => {
    const before = await shop({ itemSecret: 'former' });
    const { card } = before;
    for (let i = 0; i < 2; i += 1) await before.buyWith(await before.person(), 'stage2', card);
    const forgot = await shop({ itemSecret: 'next' });
    expect(await forgot.buyWith(await forgot.person(), 'stage2', card)).toBe('applied');
    const after = await shop({ itemSecret: 'next', formerItemSecrets: ['former'] });
    expect(await after.buyWith(await after.person(), 'stage2', card)).toBe('card_limit');
  });
});

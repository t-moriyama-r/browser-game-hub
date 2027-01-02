/** 選んだ額の枠を1回だけ押さえ、その残りで続けて買う。使った分だけを、あとでまとめて引き落とす。 */
import { randomUUID } from 'node:crypto';
import { eq, like } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { CardHoldView, CheckoutView, OrderView } from '@game-api/contracts';
import type { CoreOptions, OperatorAlert } from '@game-api/core';
import { schema } from '@game-api/db';
import { cardMark } from '../packages/core/src/cards.ts';
import { usableUntilOf } from '../packages/core/src/card-holds.ts';
import { checkedGame } from './support/checked-game.ts';
import { complaint } from './support/checks.ts';
import { by, GAME_ORIGIN, payoutRules, temporaryHarness } from './support/harness.ts';
import { memoryQueue } from './support/memory-queue.ts';
import { dropOldHolds, forgetSales } from './support/old-sales.ts';
import { signInService } from './support/sign-in.ts';

const { cardHolds, developerBanks, orders, productChecks, rateLimits, stoppedCards, users } =
  schema;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const holdRule = { sizes: [500, 1_000, 2_500], spareDays: { long: 4, short: 3 } };
/** 50円の品が7つと、450円、490円、2,000円の品。 */
const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
const products = {
  ...Object.fromEntries(names.map((id) => [id, { name: `品${id}`, price: 50 }])),
  big: { name: '大きい品', price: 450 },
  most: { name: 'もっと大きい品', price: 490 },
  huge: { name: 'とても大きい品', price: 2_000 },
};
/** 1月の中ごろ。続けて買える枠は、どのカードでも月の終わりより前に使い終わる。 */
const JAN_10 = new Date('2027-01-10T10:00:00+09:00');

afterEach(() => void vi.useRealTimers());
const at = (time: Date | number) => void vi.useFakeTimers({ toFake: ['Date'], now: time });
const jst = (text: string) => new Date(`${text}+09:00`);

type Shopped = Pick<
  Awaited<ReturnType<typeof temporaryHarness>>,
  'core' | 'db' | 'authorize' | 'newPlayer' | 'provider' | 'pay' | 'sent'
>;
type Player = Awaited<ReturnType<Shopped['newPlayer']>>;
const BROWSER = 'browser-1';

/** 枠を開いて、続けて買うところ。 */
function buying({ core, db, authorize }: Shopped) {
  const order = (
    { userId, gameId }: Pick<Player, 'userId' | 'gameId'>,
    product: string,
    hold?: 'open' | number,
    { browser = BROWSER, key = randomUUID() }: { browser?: string | null; key?: string } = {},
  ) =>
    core.createOrder(
      userId,
      { gameId, origin: GAME_ORIGIN, product, ...(hold === undefined ? {} : { hold }) },
      key,
      { country: 'JP', browser },
    );
  const check = (
    { userId }: Pick<Player, 'userId'>,
    id: string,
    browser: string | null = BROWSER,
  ) => core.startCheckout(userId, id, { country: 'JP', browser });
  /** カードを入れて、枠を開く。 */
  const open = async (
    player: Player,
    product: string,
    size: number,
    { days = 30, card, browser = BROWSER }: { days?: number; card?: string; browser?: string } = {},
  ) => {
    const made = await order(player, product, size, { browser });
    await check(player, made.id, browser);
    const holdUntil = new Date(Date.now() + days * DAY);
    const result = await authorize(made.id, size, 'JP', card, { holdUntil });
    return { ...made, result };
  };
  /** 開いている枠の残りで買う。 */
  const add = async (player: Player, product: string, browser: string | null = BROWSER) => {
    const made = await order(player, product, 'open', { browser });
    await check(player, made.id, browser);
    return made;
  };
  const view = (player: Player, browser: string | null = BROWSER) =>
    core.viewCardHold(player.userId, player.gameId, GAME_ORIGIN, browser);
  const rowOf = async (id: string) => {
    const row = await db.query.orders.findFirst({ where: eq(orders.id, id) });
    if (!row) throw new Error('no order');
    return row;
  };
  const holdOf = async (id: string) => {
    const hold = await db.query.cardHolds.findFirst({ where: eq(cardHolds.id, id) });
    if (!hold) throw new Error('no hold');
    return hold;
  };
  return { order, check, open, add, view, rowOf, holdOf };
}

async function shop(options: Partial<CoreOptions> = {}) {
  const alerts: OperatorAlert[] = [];
  const t = await temporaryHarness({
    ...{ holdRule, checks: null },
    onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
    ...options,
  });
  await dropOldHolds(t.db);
  const { developer, game } = await t.newGame({ products });
  const player = await t.newPlayer(game.id);
  const sales = async () => 0 - (await t.core.ledgerBalance(`game:${game.id}:unallocated`));
  const settle = () => t.core.settleCardHolds();
  const captured = (id: string) => t.provider.capturedAmounts.get(`pay_${id}`);
  return { ...t, ...buying(t), base: t, alerts, developer, game, player, sales, settle, captured };
}

const closed = { code: 'hold_closed' };

describe('枠の残りで続けて買う', { timeout: 30_000 }, () => {
  test('TC-270-01: 枠を1回だけ押さえ、使った分だけをまとめて引き落とす。残りは請求しない', async () => {
    at(JAN_10);
    const s = await shop();
    const first = await s.open(s.player, 'a', 500);
    expect(first.result).toEqual({ status: 'applied' });
    expect(s.provider.requested.get(first.id)).toBe(500);
    for (const name of names.slice(1)) {
      const { id } = await s.add(s.player, name);
      // カードを入れずに、その場で品が届く。
      expect((await s.core.getOrder(id, { playerId: s.player.id })).status).toBe('paid');
    }
    expect(Object.keys(await s.quantities(s.player.id)).sort()).toEqual(names);
    expect(await s.view(s.player)).toEqual({
      open: { size: 500, rest: 150, usableUntil: '2027-01-31T03:00:00.000Z', isHere: true },
      sizes: [500, 1_000, 2_500],
    });
    await s.settle();
    expect(s.provider.captured).toEqual([]);

    at(jst('2027-01-31T12:10:00'));
    await s.settle();
    expect(s.provider.captured).toEqual([`pay_${first.id}`]);
    expect(s.captured(first.id)).toBe(350);
    await s.pay(first.id, 350);
    expect(await s.sales()).toBe(350);
    expect((await s.holdOf(first.id)).status).toBe('captured');
  });

  test('TC-270-02: 枠を選ばなければ、いままでどおり品の額だけを押さえて、すぐに引き落とす', async () => {
    const s = await shop();
    const order = await s.order(s.player, 'a');
    await s.check(s.player, order.id);
    await s.authorize(order.id, 50, 'JP');
    expect(s.captured(order.id)).toBe(50);
    expect(await s.holdOf(order.id)).toMatchObject({ size: 50, usableUntil: null });
    expect((await s.view(s.player)).open).toBeNull();
    await expect(s.order(s.player, 'b', 'open')).rejects.toMatchObject(closed);
  });

  test('TC-270-03: 残りより高い品は、残りでは買えない。新しい枠を開くと、前の枠は使った分で締める', async () => {
    at(JAN_10);
    const s = await shop();
    const first = await s.open(s.player, 'big', 500);
    await expect(s.order(s.player, 'huge', 'open')).rejects.toMatchObject(closed);
    const second = await s.open(s.player, 'huge', 2_500);
    expect(await s.holdOf(first.id)).toMatchObject({ status: 'closing', amount: 450 });
    expect((await s.view(s.player)).open).toMatchObject({ size: 2_500, rest: 500 });
    at(JAN_10.getTime() + 5 * MINUTE);
    await s.settle();
    expect(s.captured(first.id)).toBe(450);
    expect(s.captured(second.id)).toBeUndefined();
  });

  test('TC-270-04: 残りを使い切る品を2つ同時に買っても、通るのは片方だけ', async () => {
    at(JAN_10);
    const s = await shop();
    await s.open(s.player, 'big', 1_000);
    const [x, y] = [await s.order(s.player, 'most', 'open'), await s.order(s.player, 'a', 'open')];
    const z = await s.order(s.player, 'b', 'open');
    const results = await Promise.allSettled([x, y, z].map(({ id }) => s.check(s.player, id)));
    expect(results.map(({ status }) => status).sort()).toEqual([
      'fulfilled',
      'fulfilled',
      'rejected',
    ]);
    const held = await s.db.$count(orders, eq(orders.status, 'checking'));
    expect(held).toBe(3);
    const lost = results.findIndex(({ status }) => status === 'rejected');
    // 買えなかった注文は閉じて、残らない。
    expect((await s.rowOf([x, y, z][lost]?.id ?? '')).status).toBe('canceled');
  });

  test('TC-270-05: 残りで買える品がなくなったら、月の終わりを待たずに締める', async () => {
    at(JAN_10);
    const s = await shop();
    const first = await s.open(s.player, 'big', 500);
    expect((await s.holdOf(first.id)).status).toBe('open');
    await s.add(s.player, 'a');
    expect(await s.holdOf(first.id)).toMatchObject({ status: 'closing', amount: 500 });
    expect((await s.view(s.player)).open).toBeNull();
    // 選んだ額とちょうど同じ品でも、残りがないのですぐに締める。
    const t = await shop({ holdRule: { ...holdRule, sizes: [50] } });
    const order = await t.open(t.player, 'a', 50);
    expect(t.captured(order.id)).toBe(50);
  });

  test('TC-270-06: 取り消した品の分は引き落とさず、また使える。全部を取り消したら、枠を放す', async () => {
    at(JAN_10);
    const s = await shop();
    const first = await s.open(s.player, 'a', 500);
    const second = await s.add(s.player, 'b');
    await s.core.requestRefund(second.id, by(), 'broken');
    expect((await s.rowOf(second.id)).status).toBe('canceled');
    expect((await s.view(s.player)).open).toMatchObject({ rest: 450 });
    await s.core.requestRefund(first.id, by(), 'broken');
    // 枠は残るので、ほかの品を選び直せる。
    expect((await s.view(s.player)).open).toMatchObject({ rest: 500 });
    at(jst('2027-01-31T12:10:00'));
    await s.settle();
    expect(s.provider.released).toEqual([`pay_${first.id}`]);
    expect(s.provider.captured).toEqual([]);
    expect(await s.sales()).toBe(0);
  });

  test('TC-270-07: 引き落としを頼めなくても、同じ額でやり直す。頼んでいる間は、その枠では買えない', async () => {
    at(JAN_10);
    const s = await shop();
    const first = await s.open(s.player, 'a', 500);
    await s.add(s.player, 'b');
    const late = await s.order(s.player, 'c', 'open');
    const capture = s.provider.capture.bind(s.provider);
    s.provider.capture = () => Promise.reject(new Error('offline'));
    for (const minute of [10, 15, 20]) {
      at(jst(`2027-01-31T12:${minute}:00`));
      await expect(s.settle()).rejects.toThrow();
    }
    expect(await s.holdOf(first.id)).toMatchObject({ status: 'closing', amount: 100 });
    await expect(s.check(s.player, late.id)).rejects.toMatchObject(closed);
    await expect(s.order(s.player, 'd', 'open')).rejects.toMatchObject(closed);
    s.provider.capture = capture;
    at(jst('2027-01-31T13:10:00'));
    await s.settle();
    expect(s.captured(first.id)).toBe(100);
  });

  test('TC-270-34: 締める前に引き落とした知らせが届いても、枠は使い終わり、印を残さない', async () => {
    at(JAN_10);
    const s = await shop();
    const first = await s.open(s.player, 'a', 500);
    await s.add(s.player, 'b');
    await s.pay(first.id, 100);
    expect(await s.holdOf(first.id)).toMatchObject({
      ...{ status: 'captured', amount: 100, browserMark: null, cardMarks: null },
    });
    await expect(s.order(s.player, 'c', 'open')).rejects.toMatchObject(closed);
  });

  test('TC-270-08: 同じ依頼を送り直しても、買うのは1回。選び直したら、別の注文にする', async () => {
    at(JAN_10);
    const s = await shop();
    const key = randomUUID();
    const one = await s.order(s.player, 'a', 500, { key });
    expect((await s.order(s.player, 'a', 500, { key })).id).toBe(one.id);
    await expect(s.order(s.player, 'a', 1_000, { key })).rejects.toMatchObject({
      code: 'conflict',
    });
    await expect(s.order(s.player, 'a', undefined, { key })).rejects.toMatchObject({
      code: 'conflict',
    });
    await s.check(s.player, one.id);
    // 同じ額なら、開いた画面の続きを使う。
    expect((await s.order(s.player, 'a', 500)).id).toBe(one.id);
    const other = await s.order(s.player, 'a', 1_000);
    expect(other.id).not.toBe(one.id);
    expect((await s.rowOf(one.id)).status).toBe('canceled');
    await s.open(s.player, 'b', 500);
    const inside = await s.add(s.player, 'c');
    // 返事が届かずに送り直されても、買えたと答える。
    expect((await s.check(s.player, inside.id)).action).toEqual({ type: 'none' });
    expect((await s.view(s.player)).open).toMatchObject({ rest: 400 });
    await expect(s.order(s.player, 'c', 'open')).rejects.toMatchObject({ code: 'already_owned' });
  });
});

describe('枠を選ぶとき', { timeout: 30_000 }, () => {
  test('TC-270-09: 決めた額のうち、品の額と、今月の残りに収まるものだけを選べる', async () => {
    const s = await shop({ monthlyLimit: 1_200 });
    for (const size of [499, 501, 2_000])
      await expect(s.order(s.player, 'a', size)).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(s.order(s.player, 'huge', 1_000)).rejects.toMatchObject({
      code: 'invalid_request',
    });
    expect((await s.view(s.player)).sizes).toEqual([500, 1_000]);
    await expect(s.order(s.player, 'a', 2_500)).rejects.toMatchObject({
      code: 'purchase_not_allowed',
    });
    await s.open(s.player, 'big', 500);
    expect((await s.view(s.player)).sizes).toEqual([500]);
    // 枠の残りは、上限に数えない。買った分だけを数える。
    await s.add(s.player, 'a');
    expect((await s.view(s.player)).sizes).toEqual([500]);
  });

  test('TC-270-10: 設定しなければ、額を選べない。練習の購入でも選べない', async () => {
    const s = await shop({ holdRule: null });
    expect(await s.view(s.player)).toEqual({ open: null, sizes: [] });
    await expect(s.order(s.player, 'a', 500)).rejects.toMatchObject({ code: 'invalid_request' });
    const t = await shop();
    const origin = 'http://localhost:5173';
    const tester = await t.newPlayer(t.game.id, undefined, origin);
    expect(await t.core.viewCardHold(tester.userId, t.game.id, origin, BROWSER)).toEqual({
      ...{ open: null, sizes: [] },
    });
  });

  test('TC-270-11: 品の額より多く押さえた知らせと、選んだ額と違う知らせは、人が見る', async () => {
    const s = await shop();
    const order = await s.order(s.player, 'a', 500);
    await s.check(s.player, order.id);
    expect(await s.authorize(order.id, 50, 'JP')).toMatchObject({ reason: 'amount_mismatch' });
    const single = await s.order(s.player, 'b');
    await s.check(s.player, single.id);
    expect(await s.authorize(single.id, 500, 'JP')).toMatchObject({ reason: 'amount_mismatch' });
  });

  test('TC-270-12: 締める時は、月の最後の日と、カードの枠の期限の数日前の、早いほうの正午', () => {
    const until = (now: string, days: number) =>
      usableUntilOf(holdRule, jst(now), new Date(jst(now).getTime() + days * DAY)).toISOString();
    // 30日もつカードでは、26日後。
    expect(until('2027-01-01T13:00:00', 30)).toBe('2027-01-27T03:00:00.000Z');
    expect(until('2027-01-01T11:00:00', 30)).toBe('2027-01-26T03:00:00.000Z');
    expect(until('2027-01-10T10:00:00', 30)).toBe('2027-01-31T03:00:00.000Z');
    // 短いカードは、3日前まで使える。
    expect(until('2027-01-10T13:00:00', 7)).toBe('2027-01-14T03:00:00.000Z');
    expect(until('2027-01-10T13:00:00', 10)).toBe('2027-01-17T03:00:00.000Z');
    expect(until('2027-01-10T13:00:00', 11)).toBe('2027-01-17T03:00:00.000Z');
    // 最後の日の正午からは、次の月の分。
    expect(until('2027-01-31T11:59:59', 30)).toBe('2027-01-31T03:00:00.000Z');
    expect(until('2027-01-31T12:00:00', 30)).toBe('2027-02-26T03:00:00.000Z');
    expect(until('2027-12-31T13:00:00', 30)).toBe('2028-01-26T03:00:00.000Z');
    // 期限がすぐのカードでは、続けて買えない。
    expect(until('2027-01-10T13:00:00', 1)).toBe('2027-01-10T04:00:00.000Z');
  });
});

describe('枠を使える人', { timeout: 30_000 }, () => {
  test('TC-270-13: 枠を使えるのは、開いたブラウザだけ', async () => {
    at(JAN_10);
    const s = await shop();
    await s.open(s.player, 'a', 500);
    for (const browser of ['browser-2', null]) {
      await expect(s.add(s.player, 'b', browser)).rejects.toMatchObject(closed);
      expect((await s.view(s.player, browser)).open).toMatchObject({ isHere: false });
    }
    // 注文だけを開いたブラウザで作っても、ほかのブラウザでは買えない。
    const order = await s.order(s.player, 'b', 'open');
    await expect(s.check(s.player, order.id, 'browser-2')).rejects.toMatchObject(closed);
    // 印を渡せないブラウザでは、枠を開けない。
    const other = await s.newPlayer(s.game.id);
    const made = await s.order(other, 'a', 500, { browser: null });
    await expect(s.check(other, made.id, null)).rejects.toMatchObject(closed);
    // 支払いの画面の続きも、ほかのブラウザには渡さない。
    const mine = await s.order(other, 'b', 500);
    await s.check(other, mine.id);
    await expect(s.check(other, mine.id, 'browser-2')).rejects.toMatchObject({ code: 'conflict' });
    // ほかの人と、同じ人のほかのゲームでは使えない。
    await expect(s.order(other, 'c', 'open')).rejects.toMatchObject(closed);
    const { game } = await s.newGame({ products });
    const elsewhere = await s.newPlayer(game.id, s.player.userId);
    await expect(s.order(elsewhere, 'c', 'open')).rejects.toMatchObject(closed);
  });

  test('TC-270-14: ほかの端末をログアウトすると、そこで開いた枠は使い終わる。押した端末の枠は残る', async () => {
    at(JAN_10);
    const s = await shop();
    const here = await s.open(s.player, 'a', 500);
    await s.core.signOutEverywhere(s.player.userId, { openedBy: 'code' }, BROWSER);
    expect((await s.holdOf(here.id)).status).toBe('open');
    await s.core.signOutEverywhere(s.player.userId, { openedBy: 'code' }, 'browser-2');
    expect(await s.holdOf(here.id)).toMatchObject({ status: 'closing', amount: 50 });
    expect((await s.holdOf(here.id)).browserMark).toBeNull();
  });

  test('TC-270-15: アドレスを変えると、開いている枠は使った分で締める', async () => {
    at(JAN_10);
    const s = await shop();
    const first = await s.open(s.player, 'a', 500);
    await s.core.changeEmail(s.player.userId, null, () =>
      Promise.resolve({ to: `${randomUUID()}@example.com` }),
    );
    expect(await s.holdOf(first.id)).toMatchObject({ status: 'closing', amount: 50 });
  });

  test('TC-270-16: 使えるカードか、売ってよいかを、買うたびに見る。断ったわけは、注文に残る', async () => {
    at(JAN_10);
    const s = await shop({ cardRule: { monthlyLimit: 550, stopDays: 90 } });
    await s.open(s.player, 'big', 1_000, { card: 'card-1' });
    await s.add(s.player, 'a');
    await s.add(s.player, 'b');
    const over = await s.add(s.player, 'c');
    expect(await s.rowOf(over.id)).toMatchObject({
      ...{ status: 'canceled', refusedReason: 'card_limit', holdId: null },
    });
    expect(await s.quantities(s.player.id)).not.toHaveProperty('c');
    // 断った分は、枠にも上限にも入らない。
    expect((await s.view(s.player)).open).toMatchObject({ rest: 450 });
    const t = await shop();
    await t.open(t.player, 'a', 500, { card: 'card-2' });
    // 同じカードの、別の人の支払いに申し立てが来た。
    const other = await t.newPlayer(t.game.id);
    const order = await t.order(other, 'b');
    await t.check(other, order.id);
    await t.authorize(order.id, 50, 'JP', 'card-2');
    await t.pay(order.id, 50);
    await t.risk('payment.disputed', order.id, { disputeId: 'dp_1' });
    const stopped = await t.add(t.player, 'b');
    expect((await t.rowOf(stopped.id)).refusedReason).toBe('card_stopped');
  });

  test('TC-270-17: 合言葉を替えたら、前に開いた枠では買えない。使った分は引き落とす', async () => {
    at(JAN_10);
    const s = await shop();
    const first = await s.open(s.player, 'a', 500);
    const mine = eq(cardHolds.id, first.id);
    await s.db
      .update(cardHolds)
      .set({ cardMarks: ['old.mark'] })
      .where(mine);
    await expect(s.add(s.player, 'b')).rejects.toMatchObject(closed);
    expect((await s.view(s.player)).open).toBeNull();
    at(jst('2027-01-31T12:10:00'));
    await s.settle();
    expect(s.captured(first.id)).toBe(50);
  });
});

describe('枠が開いている間に起きること', { timeout: 30_000 }, () => {
  test('TC-270-32: 合言葉を替えたあとに開いた枠でも、前に付けた印のカードの停止と上限を見る', async () => {
    at(JAN_10);
    const before = { itemSecret: 'before', formerItemSecrets: [] };
    const after = { itemSecret: 'item-secret', formerItemSecrets: ['before'] };
    const s = await shop({ ...after, cardRule: { monthlyLimit: 200, stopDays: 90 } });
    const other = await s.newPlayer(s.game.id);
    const old = await s.order(other, 'b');
    await s.check(other, old.id);
    await s.authorize(old.id, 50, 'JP', 'card-1');
    await s.pay(old.id, 50);
    await s.db
      .update(orders)
      .set({ cardMark: cardMark(before, 'fake', 'card-1') })
      .where(eq(orders.id, old.id));
    await s.open(s.player, 'a', 500, { card: 'card-1' });
    for (const name of ['b', 'c']) await s.add(s.player, name);
    const over = await s.add(s.player, 'd');
    expect((await s.rowOf(over.id)).refusedReason).toBe('card_limit');
    await s.risk('payment.disputed', old.id, { disputeId: 'dp_3' });
    const stopped = await s.add(s.player, 'e');
    expect((await s.rowOf(stopped.id)).refusedReason).toBe('card_stopped');
  });

  test('TC-270-33: 振込先の口座がある開発者のゲームで、枠の残りとほかの人の購入が重なっても、どちらも通る', async () => {
    at(JAN_10);
    const s = await shop({
      sellerRules: { monthlySalesSteps: [100_000], stopSalesAfterReports: 2 },
    });
    await s.db.insert(developerBanks).values({
      ...{ developerId: s.developer.developerId, provider: 'fake' },
      fingerprint: `bank-${randomUUID()}`,
    });
    await s.open(s.player, 'a', 500);
    for (const [i, name] of ['b', 'c', 'd', 'e'].entries()) {
      const inside = await s.order(s.player, name, 'open');
      const others = [];
      for (let n = 0; n < 3; n += 1) {
        const other = await s.newPlayer(s.game.id);
        const order = await s.order(other, 'a');
        await s.check(other, order.id);
        others.push(order.id);
      }
      const wait = () => new Promise((done) => setTimeout(done, i * 4));
      const results = await Promise.allSettled([
        s.check(s.player, inside.id),
        ...others.map((id) => wait().then(() => s.authorize(id, 50, 'JP'))),
      ]);
      expect(results.map(({ status }) => status)).toEqual(Array(4).fill('fulfilled'));
    }
  });

  test('TC-270-18: 不正利用の警告か申し立てが届いたら、全部の品を取り消して枠を放す', async () => {
    at(JAN_10);
    for (const type of ['payment.fraud_warning', 'payment.disputed'] as const) {
      const s = await shop();
      const first = await s.open(s.player, 'a', 500);
      const second = await s.add(s.player, 'b');
      await s.risk(type, first.id);
      expect((await s.rowOf(first.id)).status).toBe('canceled');
      expect((await s.rowOf(second.id)).refusedReason).toBe('warned');
      expect(await s.holdOf(first.id)).toMatchObject({ status: 'closing', amount: 0 });
      await s.settle();
      expect(s.provider.released).toEqual([`pay_${first.id}`]);
    }
    // 品を全部取り消したあとの枠でも、もう買えない。
    const s = await shop();
    const first = await s.open(s.player, 'a', 500);
    await s.core.requestRefund(first.id, by(), 'broken');
    await s.risk('payment.fraud_warning', first.id);
    expect((await s.view(s.player)).open).toBeNull();
  });

  test('TC-270-19: 全体の上限では、枠に足す購入に、申し立ての手数料を重ねて数えない', async () => {
    at(JAN_10);
    const total = 1_500 + 2 * 42;
    const lossRule = {
      ...{ total, newcomers: total, newcomersPerDay: total, knownAfterDays: 14 },
      ...{ days: 120, disputeFee: 1_500, feeAfterRefund: false },
      ...{ stopNewcomersAfter: 99, stopAllAfter: 99 },
    };
    const s = await shop({ lossRule, payoutRules });
    await forgetSales(s.db);
    await s.db.delete(rateLimits).where(like(rateLimits.key, 'loss:%'));
    await s.open(s.player, 'a', 500);
    await s.add(s.player, 'b');
    // 上限に届いたら、開いている枠の残りでも買えない。買った品は使える。
    await expect(s.add(s.player, 'c')).rejects.toMatchObject({ code: 'not_for_sale' });
    expect(await s.quantities(s.player.id)).toEqual({ a: 1, b: 1 });
    expect((await s.view(s.player)).open).toMatchObject({ rest: 400 });
  });

  test('TC-270-28: 全部の品を取り消した枠で買うときは、申し立ての手数料も数える', async () => {
    at(JAN_10);
    const total = 1_500 + 42;
    const lossRule = {
      ...{ total, newcomers: total, newcomersPerDay: total, knownAfterDays: 14 },
      ...{ days: 120, disputeFee: 1_500, feeAfterRefund: false },
      ...{ stopNewcomersAfter: 99, stopAllAfter: 99 },
    };
    const s = await shop({ lossRule, payoutRules });
    await forgetSales(s.db);
    await s.db.delete(rateLimits).where(like(rateLimits.key, 'loss:%'));
    const first = await s.open(s.player, 'a', 500);
    await s.core.requestRefund(first.id, by(), 'broken');
    await expect(s.add(s.player, 'big')).rejects.toMatchObject({ code: 'not_for_sale' });
    await s.add(s.player, 'b');
  });

  test('TC-270-29: 警告と同時に買っても、品は残らず、1円も引き落とさない', async () => {
    at(JAN_10);
    for (let i = 0; i < 6; i += 1) {
      const s = await shop();
      const first = await s.open(s.player, 'a', 500);
      const second = await s.order(s.player, 'b', 'open');
      const wait = () => new Promise((done) => setTimeout(done, i * 8));
      await Promise.allSettled([
        s.check(s.player, second.id),
        wait().then(() => s.risk('payment.fraud_warning', first.id)),
      ]);
      expect((await s.rowOf(second.id)).status).toBe('canceled');
      expect(await s.holdOf(first.id)).toMatchObject({ status: 'closing', amount: 0 });
      expect(await s.quantities(s.player.id)).toEqual({});
    }
  });

  test('TC-270-30: 払っている間にアドレスを変えたら、続けては買えない。品の額だけを引き落とす', async () => {
    at(JAN_10);
    const s = await shop();
    const made = await s.order(s.player, 'a', 500);
    await s.check(s.player, made.id);
    await s.core.changeEmail(s.player.userId, null, () =>
      Promise.resolve({ to: `${randomUUID()}@example.com` }),
    );
    await s.authorize(made.id, 500, 'JP');
    expect((await s.view(s.player)).open).toBeNull();
    expect(s.captured(made.id)).toBe(50);
  });

  test('TC-270-31: 見分けられない停止中のカードがあれば、分かるまで、枠の残りでも買えない', async () => {
    at(JAN_10);
    const s = await shop();
    await s.open(s.player, 'a', 500);
    const other = await s.newPlayer(s.game.id);
    const order = await s.order(other, 'b');
    await s.check(other, order.id);
    await s.authorize(order.id, 50, 'JP');
    await s.pay(order.id, 50);
    await s.risk('payment.disputed', order.id, { disputeId: 'dp_2' });
    const mine = eq(stoppedCards.orderId, order.id);
    await s.db.update(stoppedCards).set({ mark: 'lost.mark' }).where(mine);
    const stopped = await s.add(s.player, 'b');
    expect((await s.rowOf(stopped.id)).refusedReason).toBe('card_later');
    await s.db.delete(stoppedCards).where(mine);
    await s.add(s.player, 'c');
  });
});

/** 売れた品の中身を確かめるゲーム。 */
async function checked(options: Partial<CoreOptions> = {}) {
  const s = await checkedGame({ sales: { everyMs: 0 } }, { holdRule, ...options });
  await dropOldHolds(s.db);
  await s.tryOut('stage2', 'potions');
  await s.core.runChecks();
  const player = await s.newPlayer(s.game.id);
  const captured = (id: string) => s.provider.capturedAmounts.get(`pay_${id}`);
  return { ...s, ...buying(s), player, captured };
}

describe('枠の品を確かめる', { timeout: 30_000 }, () => {
  test('TC-270-20: 使えると確かめても、枠は開けておく。使えない品だけを、引き落とす分から外す', async () => {
    const s = await checked();
    const first = await s.open(s.player, 'stage2', 1_000);
    expect((await s.rowOf(first.id)).provenAt).toBeNull();
    await s.core.runChecks();
    expect((await s.rowOf(first.id)).provenAt).not.toBeNull();
    expect((await s.holdOf(first.id)).status).toBe('open');
    const second = await s.add(s.player, 'potions');
    await s.core.requestRefund(second.id, by(), 'broken');
    await s.core.signOutEverywhere(s.player.userId, { openedBy: 'code' }, null);
    expect(await s.holdOf(first.id)).toMatchObject({ status: 'closing', amount: first.amount });
  });

  test('TC-270-21: 使い終わった枠に確かめている途中の品があれば、決まってから締める。24時間で決まらなければ、代金に入れる', async () => {
    const s = await checked();
    const first = await s.open(s.player, 'stage2', 1_000);
    const end = () => s.core.signOutEverywhere(s.player.userId, { openedBy: 'code' }, null);
    await end();
    expect((await s.holdOf(first.id)).status).toBe('open');
    await expect(s.order(s.player, 'potions', 'open')).rejects.toMatchObject(closed);
    await s.core.runChecks();
    expect(s.captured(first.id)).toBe(first.amount);

    const other = await s.newPlayer(s.game.id);
    const late = await s.open(other, 'stage2', 1_000);
    await s.core.signOutEverywhere(other.userId, { openedBy: 'code' }, null);
    const { closeBy } = await s.holdOf(late.id);
    expect(closeBy.getTime()).toBeLessThanOrEqual(Date.now() + DAY);
    at(closeBy.getTime() - MINUTE);
    await s.core.settleCardHolds();
    expect(s.captured(late.id)).toBeUndefined();
    at(closeBy.getTime() + MINUTE);
    await s.core.settleCardHolds();
    expect(s.captured(late.id)).toBe(first.amount);
  });

  test('TC-270-22: 「使えない」の答えを待つ品があっても、締める時は延ばさない。使えないと決まったら、その品の額だけを返す', async () => {
    const s = await checked();
    const first = await s.open(s.player, 'stage2', 1_000);
    const second = await s.add(s.player, 'potions');
    await s.core.runChecks();
    await s.core.reportOrder(s.player.userId, first.id, complaint);
    await s.core.signOutEverywhere(s.player.userId, { openedBy: 'code' }, null);
    expect((await s.holdOf(first.id)).status).toBe('open');
    const { closeBy } = await s.holdOf(first.id);
    at(closeBy.getTime() + MINUTE);
    await s.core.settleCardHolds();
    const total = first.amount + second.amount;
    expect(s.captured(first.id)).toBe(total);
    await s.pay(first.id, total);
    await s.core.requestRefund(first.id, by(), 'broken');
    expect((await s.rowOf(first.id)).refundRequestedAt).not.toBeNull();
    expect((await s.rowOf(second.id)).refundRequestedAt).toBeNull();
  });

  test('TC-270-23: 枠が開いたまま退会したら、使えると確かめた品の代金だけをいただく', async () => {
    const s = await checked();
    const first = await s.open(s.player, 'stage2', 1_000);
    await s.core.runChecks();
    const second = await s.add(s.player, 'potions');
    await s.core.deleteMe(s.player.userId);
    expect(await s.holdOf(first.id)).toMatchObject({ status: 'closing', amount: first.amount });
    expect(await s.rowOf(second.id)).toMatchObject({ status: 'canceled', refusedReason: 'left' });
    at(Date.now() + 5 * MINUTE);
    await s.core.settleCardHolds();
    expect(s.captured(first.id)).toBe(first.amount);
    expect(await s.pay(first.id, first.amount)).toEqual({ status: 'applied' });
  });

  test('TC-270-24: 月の最後の日は、確かめ終わらない品を23時まで待つ', async () => {
    const s = await checked();
    at(JAN_10);
    const first = await s.open(s.player, 'stage2', 1_000);
    expect(await s.holdOf(first.id)).toMatchObject({
      usableUntil: jst('2027-01-31T12:00:00'),
      closeBy: jst('2027-01-31T23:00:00'),
    });
    const short = await s.newPlayer(s.game.id);
    const amex = await s.open(short, 'stage2', 1_000, { days: 7 });
    expect(await s.holdOf(amex.id)).toMatchObject({
      usableUntil: jst('2027-01-13T12:00:00'),
      closeBy: jst('2027-01-14T12:00:00'),
    });
  });

  test('TC-270-26: 使えると確かめた品があとで使えなくなったら、代金をいただく前でも買った人に知らせる', async () => {
    const s = await checked();
    const first = await s.open(s.player, 'stage2', 1_000);
    await s.core.runChecks();
    const mine = eq(productChecks.productId, await s.productId());
    await s.db
      .update(productChecks)
      .set({ reviewSince: new Date(), reviewCause: 'not_sure' })
      .where(mine);
    const note = { because: 'no_effect' as const, advice: '' };
    await s.core.decideCheck(await s.productId(), false, by(), { note });
    expect((await s.rowOf(first.id)).status).toBe('checking');
    expect((await s.subjects()).join()).toContain('使えないかもしれません');
  });

  test('TC-270-27: 確かめても決まらない品は、1日を過ぎたら見に行かない。締めるときは代金に入れる', async () => {
    const q = memoryQueue();
    const s = await checked({ queue: q.queue });
    at(JAN_10);
    let visits = 0;
    s.state.before = () => Promise.resolve(void (visits += 1));
    s.state.reachable = false;
    const first = await s.open(s.player, 'stage2', 1_000);
    await s.core.runChecks();
    expect(visits).toBeGreaterThan(0);
    at(JAN_10.getTime() + 23 * HOUR);
    visits = 0;
    await s.core.runChecks();
    expect(visits).toBeGreaterThan(0);
    at(JAN_10.getTime() + 26 * HOUR);
    visits = 0;
    await s.core.runChecks();
    expect(visits).toBe(0);
    at(jst('2027-01-31T12:10:00'));
    q.clear();
    await s.core.settleCardHolds();
    expect((await s.holdOf(first.id)).status).toBe('open');
    // 日に2回の見回りでは月をまたぐので、締める時刻に動くように頼んである。
    expect(q.waits('checkouts')).toContainEqual(10 * HOUR + 50 * MINUTE);
    at(jst('2027-01-31T23:00:00'));
    await s.core.settleCardHolds();
    expect(s.captured(first.id)).toBe(first.amount);
  });
});

describe('購入の画面から', { timeout: 30_000 }, () => {
  test('TC-270-25: ブラウザの印を渡し、同じブラウザでだけ残りを使わせる', async () => {
    const t = await shop();
    const service = signInService(t.base, []);
    const browser = service.browser();
    const email = `${randomUUID()}@example.com`;
    await browser.login(email);
    const [user] = await t.db
      .update(users)
      .set({ birthDate: '1990-01-01' })
      .where(eq(users.email, email))
      .returning();
    const userId = user?.id ?? '';
    await t.core.connect(userId, t.game.id, GAME_ORIGIN);
    const ask = async <T>(
      from: typeof browser,
      method: 'GET' | 'POST',
      path: string,
      body?: object,
    ) => {
      const response = await from.request(method, path, body);
      return { status: response.status, body: (await response.json()) as T };
    };
    const view = (from = browser) =>
      ask<CardHoldView>(
        from,
        'GET',
        `/app/games/${t.game.id}/card-hold?origin=${encodeURIComponent(GAME_ORIGIN)}`,
      );
    expect((await view()).body).toEqual({ open: null, sizes: holdRule.sizes });
    const create = (product: string, hold: unknown, from = browser) =>
      ask<OrderView & { error?: { code: string } }>(from, 'POST', '/app/orders', {
        ...{ gameId: t.game.id, origin: GAME_ORIGIN, product, hold },
      });
    expect((await create('a', 'all')).status).toBe(400);
    const order = await create('a', 500);
    expect(order).toMatchObject({ status: 201 });
    expect(browser.cookies.has('card-browser')).toBe(false);
    await ask(browser, 'POST', `/app/orders/${order.body.id}/checkout`, {});
    expect(browser.cookies.has('card-browser')).toBe(true);
    await t.authorize(order.body.id, 500, 'JP');
    expect((await view()).body.open).toMatchObject({ rest: 450, isHere: true });

    const next = await create('b', 'open');
    const paid = await ask<CheckoutView>(
      browser,
      'POST',
      `/app/orders/${next.body.id}/checkout`,
      {},
    );
    expect(paid.body.action).toEqual({ type: 'none' });

    const phone = service.browser();
    await phone.login(email);
    expect((await view(phone)).body.open).toMatchObject({ isHere: false });
    const refused = await create('c', 'open', phone);
    expect([refused.status, refused.body.error?.code]).toEqual([409, 'hold_closed']);
  });
});

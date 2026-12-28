/** 引き落とす前に、カードの発行国などを見て、だめなら枠を放す。 */
import { eq, inArray, ne } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import type { OperatorAlert } from '@game-api/core';
import { schema } from '@game-api/db';
import { by, temporaryHarness } from './support/harness.ts';

const { orders, providerEvents, saleCountries } = schema;

async function shop() {
  const alerts: OperatorAlert[] = [];
  const t = await temporaryHarness({
    onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
  });
  await t.db.delete(saleCountries).where(ne(saleCountries.code, 'JP'));
  const { game } = await t.newGame();
  const player = await t.newPlayer(game.id);
  const open = (code: string, sells: boolean, sellsGacha: boolean) =>
    t.core.setSaleCountry(code, { sells, sellsGacha, conditions: '' }, by());
  const start = async (product: string, country = 'JP') => {
    const order = await t.order(player, product, { country });
    await t.core.startCheckout(player.userId, order.id, { country });
    return order;
  };
  /** 注文してカードを入れる。引き落としたなら、その知らせも届く。 */
  const buyWith = async (product: string, cardCountry: string | null, country?: string) => {
    const order = await start(product, country);
    const result = await t.authorize(order.id, order.amount, cardCountry);
    if (t.provider.captured.includes(`pay_${order.id}`)) await t.pay(order.id, order.amount);
    return { ...order, result };
  };
  const rowOf = (id: string) => t.db.query.orders.findFirst({ where: eq(orders.id, id) });
  const refused = async (id: string) =>
    (await t.core.getOrder(id, { userId: player.userId })).refused;
  return { ...t, alerts, game, player, open, start, buyWith, rowOf, refused };
}

describe('カードの発行国', () => {
  test('TC-48-01: 開いた国のカードなら引き落として品が付き、注文に2つの国が残る', async () => {
    const s = await shop();
    await s.open('US', true, true);
    const { id, result } = await s.buyWith('stage2', 'US', 'JP');
    expect(result).toEqual({ status: 'applied' });
    expect(await s.rowOf(id)).toMatchObject({
      ...{ status: 'paid', country: 'JP', cardCountry: 'US', refusedReason: null },
    });
    expect(await s.quantities(s.player.id)).toEqual({ stage2: 1 });
    expect(s.provider.released).toEqual([]);
  });

  test.each([
    ['開いていない国', 'US', 'card_country'],
    ['国の記号ではない', 'xx', 'card_country'],
    ['発行国が分からない', null, 'card_unknown'],
  ])('TC-48-02: %sカードでは、引き落とさず、品も付かない', async (_, card, reason) => {
    const s = await shop();
    const { id, amount, result } = await s.buyWith('stage2', card);
    expect(result).toEqual({ status: 'ignored', reason });
    expect(s.provider.captured).toEqual([]);
    expect(s.provider.released).toEqual([`pay_${id}`]);
    expect(s.provider.refundRequests).toEqual([]);
    expect(await s.quantities(s.player.id)).toEqual({});
    expect(await s.rowOf(id)).toMatchObject({
      ...{ status: 'canceled', country: 'JP', cardCountry: card, refusedReason: reason },
      // もう払われないので、上限にも数えない。
      ...{ paidAt: null, checkoutExpiresAt: null },
    });
    expect(await s.refused(id)).toBe(reason);
    // ゲームには、カードのことを伝えない。
    const { playerId } = await s.core.getOrder(id, { gameId: s.game.id });
    expect((await s.core.getOrder(id, { playerId })).refused).toBeNull();
    // 人の手は要らない。別のカードで、すぐに買い直せる。
    expect(s.alerts).toEqual([]);
    const again = await s.buyWith('stage2', 'JP');
    expect(again.id).not.toBe(id);
    expect(await s.quantities(s.player.id)).toEqual({ stage2: 1 });
    expect(amount).toBe(again.amount);
  });

  test('TC-48-03: 品だけを開けた国のカードでは、ガチャは買えない', async () => {
    const s = await shop();
    await s.open('US', true, false);
    expect((await s.buyWith('gacha', 'US')).result).toMatchObject({ reason: 'card_country' });
    expect((await s.buyWith('stage2', 'US')).result).toEqual({ status: 'applied' });
    await s.open('US', true, true);
    expect((await s.buyWith('gacha', 'US')).result).toEqual({ status: 'applied' });
  });
});

describe('引き落とす前の確かめ', () => {
  test('TC-48-04: 取り消したあと、止めたあと、もう持っているときも、引き落とさずに終える', async () => {
    const s = await shop();
    const hold = ({ id, amount }: { id: string; amount: number }) => s.authorize(id, amount, 'JP');
    const setStatus = (id: string, status: 'created' | 'canceled') =>
      s.db.update(orders).set({ status }).where(eq(orders.id, id));
    // 開いたままの2つの画面で、同じ買い切りの品を買う。
    const owned = await s.start('stage2');
    await setStatus(owned.id, 'canceled');
    await s.buyWith('stage2', 'JP');
    await setStatus(owned.id, 'created');
    expect(await hold(owned)).toMatchObject({ reason: 'already_owned' });

    const canceled = await s.start('gacha');
    await setStatus(canceled.id, 'canceled');
    expect(await hold(canceled)).toMatchObject({ reason: 'paid_after_cancel' });

    const stopped = await s.start('potions');
    await s.core.stopSales(s.game.id, by());
    expect(await hold(stopped)).toMatchObject({ reason: 'paid_after_stop' });
    expect(s.provider.captured).toHaveLength(1);
    expect(s.provider.released).toEqual([owned, canceled, stopped].map(({ id }) => `pay_${id}`));
    expect(await s.refused(stopped.id)).toBe('paid_after_stop');
    // 引き落としていないので、運営が返金を考えることもない。
    expect(await s.core.listTodos()).not.toContainEqual(expect.objectContaining({ kind: 'order' }));
  });

  test('TC-48-05: 注文と額が違うか、注文がなければ、引き落とさずに人が見る', async () => {
    const s = await shop();
    const order = await s.start('stage2');
    expect(await s.authorize(order.id, order.amount + 1, 'JP')).toEqual({
      ...{ status: 'needs_review', reason: 'amount_mismatch' },
    });
    expect(s.provider.captured).toEqual([]);
    expect(s.provider.released).toEqual([`pay_${order.id}`]);
    expect(s.alerts).toMatchObject([{ kind: 'payment_review', reason: 'amount_mismatch' }]);
    expect(await s.rowOf(order.id)).toMatchObject({ status: 'created', refusedReason: null });
  });

  test('TC-48-06: 決済会社に頼めなければ、送り直された通知で続きをする。決めたことは変わらない', async () => {
    const s = await shop();
    const [allowed, denied] = [await s.start('stage2'), await s.start('potions')];
    const capture = s.provider.capture.bind(s.provider);
    const cancelAuthorization = s.provider.cancelAuthorization.bind(s.provider);
    const fail = () => Promise.reject(new Error('つながらない'));
    const good = s.provider.signedAuthorization({
      ...{ orderId: allowed.id, amount: allowed.amount, cardCountry: 'JP' },
    });
    const bad = s.provider.signedAuthorization({
      ...{ orderId: denied.id, amount: denied.amount, cardCountry: 'US' },
    });
    const send = ({ headers, body }: typeof good) =>
      s.core.handleWebhook('fake', { headers: new Headers(headers), rawBody: body });
    Object.assign(s.provider, { capture: fail, cancelAuthorization: fail });
    for (const event of [good, bad]) await expect(send(event)).rejects.toThrow('つながらない');
    const known = inArray(providerEvents.orderId, [allowed.id, denied.id]);
    expect(await s.db.$count(providerEvents, known)).toBe(0);
    expect(await s.quantities(s.player.id)).toEqual({});

    Object.assign(s.provider, { capture, cancelAuthorization });
    // その間に国を開けても、買う人に「買えない」と伝えたほうは、引き落とさない。
    await s.open('US', true, true);
    expect(await send(good)).toEqual({ status: 'applied' });
    expect(await send(bad)).toEqual({ status: 'ignored', reason: 'card_country' });
    for (const event of [good, bad]) expect(await send(event)).toEqual({ status: 'duplicate' });
    expect(s.provider.captured).toEqual([`pay_${allowed.id}`]);
    expect(s.provider.released).toEqual([`pay_${denied.id}`]);
  });

  test('TC-48-07: 引き落とす前に枠の期限が切れたら、買えなかったと分かる', async () => {
    const s = await shop();
    const order = await s.start('stage2');
    s.provider.capture = () => Promise.resolve(false);
    expect(await s.authorize(order.id, order.amount, 'JP')).toMatchObject({ reason: 'expired' });
    expect(await s.rowOf(order.id)).toMatchObject({ status: 'canceled', cardCountry: 'JP' });
    expect(await s.refused(order.id)).toBe('expired');
  });

  test('TC-48-08: 引き落とした知らせが先に届いていても、二重に払っていても、注文は変わらない', async () => {
    const s = await shop();
    const order = await s.start('stage2');
    await s.pay(order.id, order.amount);
    expect(await s.authorize(order.id, order.amount, 'US')).toEqual({ status: 'applied' });
    const second = s.provider.signedAuthorization({
      ...{ orderId: order.id, amount: order.amount, cardCountry: 'JP', paymentId: 'pay_second' },
    });
    const { headers, body } = second;
    expect(
      await s.core.handleWebhook('fake', { headers: new Headers(headers), rawBody: body }),
    ).toEqual({ status: 'ignored', reason: 'second_payment' });
    expect(s.provider.released).toEqual(['pay_second']);
    expect(await s.rowOf(order.id)).toMatchObject({ status: 'paid', refusedReason: null });
    expect(await s.quantities(s.player.id)).toEqual({ stage2: 1 });
  });
});

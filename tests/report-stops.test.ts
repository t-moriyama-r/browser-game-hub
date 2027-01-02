/** 申し立てと不正利用の警告が続いたときに、サービス全体の購入を自動で止める。 */
import { randomUUID } from 'node:crypto';
import { eq, isNotNull, sql } from 'drizzle-orm';
import { describe, expect, onTestFinished, test } from 'vitest';
import type { LossRule, OperatorAlert } from '@game-api/core';
import { schema } from '@game-api/db';
import { monthStart } from '../packages/core/src/calendar.ts';
import { by, GAME_ORIGIN, createHarness, temporaryHarness } from './support/harness.ts';
import { Passkey } from './support/passkey.ts';
import { createService } from './support/service.ts';

const { orders, providerEvents, serviceStops } = schema;
const LONG_AGO = new Date('2020-01-01T00:00:00Z');
const paused = {
  code: 'not_for_sale',
  message: expect.stringContaining('いまは新しい購入を受け付けていません') as string,
};
const rule: LossRule = {
  ...{ total: 1_000_000, newcomers: 1_000_000, newcomersPerDay: 1_000_000, knownAfterDays: 14 },
  ...{ days: 120, disputeFee: 1_500, feeAfterRefund: false },
  ...{ stopNewcomersAfter: 2, stopAllAfter: 4 },
};

async function shop() {
  const alerts: OperatorAlert[] = [];
  const t = await temporaryHarness({
    onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
    lossRule: rule,
    // ゲームごとの停止とは別に見る。
    sellerRules: { newDeveloperMonthlySales: null, stopSalesAfterReports: 99 },
    autoRefundMax: 0,
  });
  await t.db.update(providerEvents).set({ receivedAt: LONG_AGO });
  await t.db.delete(serviceStops);
  onTestFinished(async () => {
    await t.db.delete(serviceStops);
  });
  const { game } = await t.newGame();
  const person = () => t.newPlayer(game.id);
  const bought = async () => (await t.buy(await person(), 'potions')).id;
  /** 前に問題なく買った人。 */
  const regular = async () => {
    const one = await person();
    const { id } = await t.buy(one, 'potions');
    const old = new Date(Date.now() - 30 * 24 * 60 * 60_000);
    await t.db.update(orders).set({ paidAt: old }).where(eq(orders.id, id));
    return one;
  };
  const stopped = async () =>
    (await t.core.listServiceStops()).filter(({ since }) => since).map(({ target }) => target);
  const told = () => alerts.filter(({ kind }) => kind === 'service_stopped');
  const dispute = (id: string, disputeId = `dp_${randomUUID()}`) =>
    t.risk('payment.disputed', id, { disputeId });
  const warn = (id: string) => t.risk('payment.fraud_warning', id);
  return { ...t, alerts, game, person, bought, regular, stopped, told, dispute, warn };
}

describe('自動の停止', () => {
  test('TC-260-01: 決めた件数で初めての人の購入を止め、さらに続くとすべての購入を止める', async () => {
    const s = await shop();
    const known = await s.regular();
    const ids = [await s.bought(), await s.bought(), await s.bought(), await s.bought()] as const;
    await s.dispute(ids[0]);
    expect(await s.stopped()).toEqual([]);
    // 申し立てと警告を、合わせて数える。
    await s.warn(ids[1]);
    expect(await s.stopped()).toEqual(['newcomers']);
    await expect(s.order(await s.person(), 'potions')).rejects.toMatchObject(paused);
    await s.buy(known, 'potions');
    await s.dispute(ids[2]);
    expect(await s.stopped()).toEqual(['newcomers']);
    await s.dispute(ids[3]);
    expect(await s.stopped()).toEqual(['purchases', 'newcomers']);
    await expect(s.order(known, 'potions')).rejects.toMatchObject({
      message: expect.stringContaining('すべての購入を止めています') as string,
    });
    expect(s.told()).toEqual([
      { kind: 'service_stopped', target: 'newcomers', reports: 2 },
      { kind: 'service_stopped', target: 'purchases', reports: 4 },
    ]);
    const [log] = await s.core.listAllLogs();
    expect(log).toMatchObject({
      action: 'service.stopped',
      detail: { target: 'purchases', reason: expect.stringContaining('4件') as string },
    });
  });

  test('TC-260-02: 同じ申し立てが何度届いても1件で、同じ支払いへの申し立てと警告は2件に数える', async () => {
    const s = await shop();
    const id = await s.bought();
    for (let i = 0; i < 3; i += 1) await s.dispute(id, `dp_${id}`);
    expect(await s.stopped()).toEqual([]);
    await s.warn(id);
    expect(await s.stopped()).toEqual(['newcomers']);
  });

  test('TC-260-03: 再開しても、同じ申し立ての重なりでは止まらず、次の1件でまた止まる', async () => {
    const s = await shop();
    const ids = [await s.bought(), await s.bought(), await s.bought()] as const;
    await s.dispute(ids[0], `dp_${ids[0]}`);
    await s.dispute(ids[1]);
    await s.core.switchService('newcomers', true, by('確かめた'));
    await s.dispute(ids[0], `dp_${ids[0]}`);
    await s.risk('payment.dispute_won', ids[0], { disputeId: `dp_${ids[0]}` });
    expect(await s.stopped()).toEqual([]);
    await s.buy(await s.person(), 'potions');
    await s.dispute(ids[2]);
    expect(await s.stopped()).toEqual(['newcomers']);
    expect(s.told()).toHaveLength(2);
  });

  test('TC-260-04: 数えるのは今月の分だけで、月が替わると0件から数える', async () => {
    const s = await shop();
    const ids = [await s.bought(), await s.bought(), await s.bought()] as const;
    await s.dispute(ids[0], `dp_${ids[0]}`);
    // 先月の最後の瞬間に届いたことにする。
    await s.db
      .update(providerEvents)
      .set({ receivedAt: new Date(monthStart().getTime() - 1) })
      .where(eq(providerEvents.paymentId, `pay_${ids[0]}`));
    await s.dispute(ids[1]);
    expect(await s.stopped()).toEqual([]);
    // 先月の申し立てが重ねて届いても、今月の件数には入れない。
    await s.dispute(ids[0], `dp_${ids[0]}`);
    expect((await s.core.viewLosses())?.reports.count).toBe(1);
    await s.dispute(ids[2]);
    expect(await s.stopped()).toEqual(['newcomers']);
  });

  test('TC-260-05: 別々のゲームへの申し立てが同時に届いても、1件ずつ順番に数える', async () => {
    const s = await shop();
    const other = await s.newGame();
    const first = await s.bought();
    const second = (await s.buy(await s.newPlayer(other.game.id), 'potions')).id;
    const waiting = async () => {
      const { rows } = await s.db.execute(sql`
        select 1 from pg_locks where locktype = 'advisory' and objid = 7309 and not granted
          and database = (select oid from pg_database where datname = current_database())`);
      return rows.length;
    };
    // 先に届いた1件の途中で、2件が届く。
    let arrived: Promise<unknown> = Promise.resolve();
    await s.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(7309)`);
      arrived = Promise.all([s.dispute(first), s.dispute(second)]);
      await expect.poll(waiting, { timeout: 10_000 }).toBe(2);
    });
    await arrived;
    expect(await s.stopped()).toEqual(['newcomers']);
    expect(s.told()).toHaveLength(1);
  });

  test('TC-260-06: 止まると、初めての人が開いていた支払いの画面だけを閉じ、前からの人の画面は残す', async () => {
    const s = await shop();
    const ids = [await s.bought(), await s.bought()] as const;
    const open = async (player: Awaited<ReturnType<typeof s.person>>) => {
      const order = await s.order(player, 'potions');
      await s.core.startCheckout(player.userId, order.id);
      return order;
    };
    const [fresh, known] = [await open(await s.person()), await open(await s.regular())];
    const late = await open(await s.person());
    await s.dispute(ids[0]);
    await s.dispute(ids[1]);
    // 閉じる前に払われても、引き落とさない。
    expect(await s.authorize(late.id, late.amount, 'JP')).toMatchObject({
      reason: 'paid_after_stop',
    });
    await s.core.closeStoppedCheckouts();
    const statusOf = async ({ id }: { id: string }) =>
      (await s.db.query.orders.findFirst({ where: eq(orders.id, id) }))?.status;
    expect(await Promise.all([fresh, known].map(statusOf))).toEqual(['canceled', 'created']);
  });

  test('TC-260-07: 初めての人だけを止めても、ログインの前には出さず、ログインしたあとに伝える', async () => {
    const s = await shop();
    await s.core.switchService('newcomers', false, by());
    const look = async (userId: string | null) =>
      (
        await s.core.requireSite(s.game.id, GAME_ORIGIN, userId, {
          product: 'potions',
          country: 'JP',
        })
      ).notForSale?.reason.ja ?? null;
    expect(await look(null)).toBeNull();
    expect(await look((await s.person()).userId)).toContain('いまは新しい購入を受け付けていません');
  });

  test('TC-260-09: 運営が先に手で止めていても、件数に届いたことを、急ぎのメールで1回だけ知らせる', async () => {
    const s = await shop();
    const ids = [await s.bought(), await s.bought(), await s.bought()] as const;
    await s.core.switchService('newcomers', false, by());
    for (const id of ids) await s.dispute(id);
    expect(s.told()).toEqual([{ kind: 'service_stopped', target: 'newcomers', reports: 2 }]);
    expect(await s.stopped()).toEqual(['newcomers']);
  });

  test('TC-260-10: 支払いより先に届いた申し立ても1件と数え、支払いが届いても増えない', async () => {
    const s = await shop();
    const order = await s.order(await s.person(), 'potions');
    await s.dispute(order.id, `dp_${order.id}`);
    const count = async () => (await s.core.viewLosses())?.reports.count;
    expect(await count()).toBe(1);
    await s.pay(order.id, order.amount);
    await s.dispute(order.id, `dp_${order.id}`);
    expect(await count()).toBe(1);
  });
});

test('TC-260-08: 運営の画面に、いまの合計と上限と件数が出て、初めて買う人の購入を止められる', async () => {
  const h = await createHarness({ lossRule: rule });
  onTestFinished(async () => {
    await h.db.delete(serviceStops);
    await h.close();
  });
  await h.db.update(orders).set({ paidAt: LONG_AGO }).where(isNotNull(orders.paidAt));
  await h.db.update(providerEvents).set({ receivedAt: LONG_AGO });
  await h.db.delete(serviceStops);
  const service = createService(h);
  const { game } = await h.newGame();
  const { id } = await h.buy(await h.newPlayer(game.id), 'potions');
  await h.risk('payment.fraud_warning', id);
  const passkey = new Passkey();
  const invite = await service.operatorAuth.invite({ name: '佐藤' });
  const page = await service.device().openOps(passkey, `#/invite/${invite}`);
  await page.press('この端末を登録する');
  await page.see('運営: 佐藤');
  await page.press('全体の停止');
  const shown = await page.see('カード会社への申し立てで失う可能性のある額');
  expect(shown).toContain('全体￥1,584￥1,000,000');
  expect(shown).toContain('今月届いた申し立てと不正利用の警告1件');
  expect(shown).toContain('2件で初めて買う人の購入、4件ですべての購入');
  expect(shown).toContain('初めて買う人の購入');
  await h.core.switchService('newcomers', false, by());
  await page.press('要対応');
  await page.see('停止中: 初めて買う人の購入');
});

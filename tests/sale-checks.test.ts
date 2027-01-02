/** 売れたあとに中身を見に行き、品が使えると分かってから引き落とす。 */
import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { CheckOptions } from '@game-api/core';
import { schema } from '@game-api/db';
import { judgeSale } from '../packages/core/src/sale-evidence.ts';
import { defaultRunWaits } from '../packages/core/src/report-runs.ts';
import { checkedGame } from './support/checked-game.ts';
import { complaint } from './support/checks.ts';
import { KINDS, setup } from './support/file-watch.ts';
import { by } from './support/harness.ts';
import { memoryQueue } from './support/memory-queue.ts';
import { dropOldHolds } from './support/old-sales.ts';

const { cardHolds, gamePages, itemReports, orders, productChecks, products, users } = schema;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

afterEach(() => void vi.useRealTimers());

async function shop(
  rules: Partial<CheckOptions> = {},
  options: Parameters<typeof checkedGame>[1] = {},
) {
  const s = await checkedGame({ sales: { everyMs: 0 }, ...rules }, options);
  await dropOldHolds(s.db);
  await s.passed();
  const startedAt = Date.now();
  const at = (ms: number) => void vi.useFakeTimers({ toFake: ['Date'], now: startedAt + ms });
  /** カードの枠を押さえたところまで。 */
  const sell = async (product = 'stage2') => {
    const player = await s.newPlayer(s.game.id);
    const order = await s.order(player, product);
    await s.core.startCheckout(player.userId, order.id);
    const result = await s.authorize(order.id, order.amount, 'JP');
    expect(result).toEqual({ status: 'applied' });
    return { ...order, player };
  };
  const look = () => s.core.runChecks();
  const rowOf = async (id: string) => {
    const order = await s.db.query.orders.findFirst({ where: eq(orders.id, id) });
    const hold = await s.db.query.cardHolds.findFirst({ where: eq(cardHolds.id, id) });
    return [order?.status, hold?.status, order?.refusedReason];
  };
  /** ゲームのファイルを取りに行った回数。 */
  const visits = { count: 0 };
  s.state.before = () => Promise.resolve(void (visits.count += 1));
  const letters = async () =>
    (await s.subjects()).filter((subject) => subject.includes('代金はいただきません'));
  const troubles = async () =>
    (await s.subjects()).filter((subject) => subject.includes('使えないかもしれません'));
  /** ほかの処理が押さえた行を、だれかが待っている。 */
  const isWaiting = () =>
    vi.waitFor(async () => {
      const { rows } = await s.db.execute(
        sql`select 1 from pg_locks l join pg_stat_activity a using (pid) where not l.granted and a.datname = current_database()`,
      );
      expect(rows.length).toBeGreaterThan(0);
    });
  /** 別のゲームは、さっき開けた。 */
  const openAnother = async () => {
    const { game } = await s.newGame();
    const now = new Date();
    await s.db.insert(gamePages).values({ gameId: game.id, hash: 'x', seenAt: now, lookedAt: now });
  };
  return { ...s, at, sell, look, rowOf, visits, letters, troubles, openAnother, isWaiting };
}

describe('売れたあとに中身を見る', { timeout: 30_000 }, () => {
  test('TC-265-01: 中身が同じなら、ゲームを動かさずに引き落とす。それまでも品は使える', async () => {
    const s = await shop();
    const sale = await s.sell();
    expect(await s.rowOf(sale.id)).toEqual(['checking', 'open', null]);
    expect(await s.quantities(sale.player.id)).toEqual({ stage2: 1 });
    expect(s.provider.captured).toEqual([]);
    await s.look();
    expect(s.provider.captured).toEqual([`pay_${sale.id}`]);
    expect(s.reviewed).toEqual([]);
    await s.pay(sale.id, sale.amount);
    expect(await s.rowOf(sale.id)).toEqual(['paid', 'captured', null]);
  });

  test('TC-265-02: 売れる前に見た中身では決めず、売れるたびに見に行く。間をあけると、まとめて1回で済む', async () => {
    const s = await shop({ sales: { everyMs: 10 * MINUTE } });
    const first = await s.sell();
    await s.look();
    // 確かめ終えてから、まだ10分たっていない。
    expect(s.visits.count).toBe(0);
    expect(s.provider.captured).toEqual([]);
    const second = await s.sell();
    s.at(11 * MINUTE);
    await s.look();
    const both = [first, second].map(({ id }) => `pay_${id}`);
    expect(s.provider.captured.toSorted()).toEqual(both.toSorted());
    const { count } = s.visits;
    expect(count).toBeGreaterThan(0);
    const third = await s.sell();
    await s.look();
    expect(s.visits.count).toBe(count);
    expect(await s.rowOf(third.id)).toEqual(['checking', 'open', null]);
    s.at(22 * MINUTE);
    await s.look();
    expect(s.provider.captured).toContain(`pay_${third.id}`);
  });

  test('TC-265-03: 中身が変わっていれば、使えると確かめてから引き落とす', async () => {
    const s = await shop();
    s.state.page = 'v2';
    const sale = await s.sell();
    let before: unknown[] = [];
    s.state.during = async () => void (before = await s.rowOf(sale.id));
    await s.look();
    // 確かめている間は、まだ引き落とさない。
    expect(before).toEqual(['checking', 'open', null]);
    expect(s.provider.captured).toEqual([`pay_${sale.id}`]);
    expect(await s.stateOf()).toMatchObject({ state: 'passed' });
  });

  test('TC-265-04: 変わった中身で使えなければ、代金をいただかずに品を取り消し、販売を止め、1通だけ知らせる', async () => {
    const s = await shop();
    const sales = [await s.sell(), await s.sell()];
    s.state.page = 'v2';
    s.answers.stage2 = 'broken';
    s.seen.stage2 = false;
    await s.look();
    for (const { id, player } of sales) {
      expect(await s.rowOf(id)).toEqual(['canceled', 'released', 'unusable']);
      expect(await s.quantities(player.id)).toEqual({});
    }
    expect(s.provider.captured).toEqual([]);
    expect(s.provider.released.toSorted()).toEqual(sales.map(({ id }) => `pay_${id}`).toSorted());
    expect(await s.stateOf()).toMatchObject({ state: 'broken' });
    expect(await s.letters()).toHaveLength(2);
    // 「使えないかもしれません」は、取り消した人には送らない。
    const mine = s.sent.filter(({ subject }) => !subject.includes('販売を止めました'));
    expect(mine).toHaveLength(2);
    const mail = s.sent.find(({ text }) => text.includes(sales[0]?.id ?? ''));
    expect(mail?.text).toContain('確かめたところ使えませんでした');
    await s.look();
    expect(await s.letters()).toHaveLength(2);
  });

  test('TC-265-05: 使えるか決められなければ、24時間は待ち、それでも決まらなければ引き落とす', async () => {
    const s = await shop();
    const sale = await s.sell();
    s.state.page = 'v2';
    s.answers.stage2 = 'unsure';
    await s.look();
    expect(await s.rowOf(sale.id)).toEqual(['checking', 'open', null]);
    s.at(23 * HOUR);
    await s.core.settleCardHolds();
    expect(s.provider.captured).toEqual([]);
    s.at(DAY + MINUTE);
    await s.core.settleCardHolds();
    expect(s.provider.captured).toEqual([`pay_${sale.id}`]);
  });

  test('TC-265-06: ページを24時間ずっと開けなければ、代金をいただかない', async () => {
    const s = await shop();
    const sale = await s.sell();
    s.state.reachable = false;
    await s.look();
    expect(await s.rowOf(sale.id)).toEqual(['checking', 'open', null]);
    s.at(DAY + MINUTE);
    await s.openAnother();
    await s.core.settleCardHolds();
    expect(await s.rowOf(sale.id)).toEqual(['canceled', 'released', 'unusable']);
  });

  test('TC-265-07: どのゲームも開けないときは、こちらの故障とみて引き落とす', async () => {
    const s = await shop();
    const sale = await s.sell();
    s.state.reachable = false;
    await s.look();
    await s.db.update(gamePages).set({ lookedAt: null });
    s.at(DAY + MINUTE);
    await s.core.settleCardHolds();
    expect(s.provider.captured).toEqual([`pay_${sale.id}`]);
  });

  test('TC-265-08: 開けなかったゲームは、時間をおいてもう一度見に行く', async () => {
    const s = await shop();
    const sale = await s.sell();
    s.state.reachable = false;
    await s.look();
    const { count } = s.visits;
    await s.look();
    expect(s.visits.count).toBe(count);
    s.state.reachable = true;
    s.at(11 * MINUTE);
    await s.look();
    expect(s.provider.captured).toEqual([`pay_${sale.id}`]);
  });

  test('TC-265-09: 「使えない」の答えを待つ間は、中身が同じでも引き落とさない', async () => {
    const s = await shop();
    const sale = await s.sell();
    await s.core.reportOrder(sale.player.userId, sale.id, complaint);
    const mine = eq(itemReports.orderId, sale.id);
    await s.db.update(itemReports).set({ status: 'person', cause: 'not_sure' }).where(mine);
    await s.look();
    expect(await s.rowOf(sale.id)).toEqual(['checking', 'open', null]);
    await s.db.update(itemReports).set({ status: 'answered' }).where(mine);
    await s.look();
    expect(s.provider.captured).toEqual([`pay_${sale.id}`]);
  });

  test('TC-265-14: 長く売れていなかった品でも、売れたら中身の変わりを確かめる', async () => {
    const s = await shop();
    s.at(40 * DAY);
    s.state.page = 'v2';
    await s.core.watchPages();
    await s.look();
    expect(s.reviewed).toEqual([]);
    s.at(41 * DAY);
    const sale = await s.sell();
    s.at(41 * DAY + 1);
    await s.look();
    expect(s.reviewed).toEqual([['stage2']]);
    expect(s.provider.captured).toEqual([`pay_${sale.id}`]);
  });

  test('TC-265-15: 決められない購入が残っていれば、1時間後にもう一度見に行く', async () => {
    const s = await shop();
    const sale = await s.sell();
    s.state.page = 'v2';
    s.answers.stage2 = 'unsure';
    await s.look();
    const { count } = s.visits;
    s.at(59 * MINUTE);
    await s.look();
    expect(s.visits.count).toBe(count);
    // 前と同じ中身に戻っていた。
    s.state.page = 'v1';
    s.at(62 * MINUTE);
    await s.look();
    expect(s.visits.count).toBeGreaterThan(count);
    expect((await s.rowOf(sale.id))[0]).toBe('checking');
  });

  test('TC-265-16: 短い間に何度開けなくても、時間をおいて2回続いたとは数えない', async () => {
    const s = await shop();
    const productId = await s.productId();
    const mine = eq(productChecks.productId, productId);
    await s.db
      .update(productChecks)
      .set({ overruled: ['not_sure'] })
      .where(mine);
    await s.sell();
    s.state.reachable = false;
    for (const minutes of [0, 11, 22, 33]) {
      if (minutes > 0) s.at(minutes * MINUTE);
      await s.look();
    }
    expect(await s.stateOf()).toMatchObject({ state: 'passed' });
    s.at(13 * HOUR);
    await s.look();
    expect(await s.stateOf()).toMatchObject({ state: 'broken', reason: 'page_unreachable' });
  });

  test('TC-265-17: 使えないと分かって止まったままなら、24時間たっても引き落とさない', async () => {
    const s = await shop();
    const sale = await s.sell();
    s.state.page = 'v2';
    s.answers.stage2 = 'broken';
    s.seen.stage2 = false;
    // 確かめている間に、また変わった。
    s.state.during = () => Promise.resolve(void (s.state.page = 'v3'));
    await s.look();
    await s.db.update(gamePages).set({ hash: 'v4' }).where(eq(gamePages.gameId, s.game.id));
    await s.db
      .update(orders)
      .set({ status: 'checking', refusedReason: null })
      .where(eq(orders.id, sale.id));
    await s.db
      .update(cardHolds)
      .set({ status: 'open', amount: null, currency: null, closedAt: null })
      .where(eq(cardHolds.id, sale.id));
    s.at(DAY + MINUTE);
    await s.core.settleCardHolds();
    expect(await s.rowOf(sale.id)).toEqual(['canceled', 'released', 'unusable']);
    expect(s.provider.captured).toEqual([]);
  });

  test('TC-265-19: 決められない購入がたまっていても、ほかの購入は決める', async () => {
    const s = await shop({ sales: { everyMs: 0, batch: 1 } });
    await s.tryOut('potions');
    await s.look();
    const stuck = [await s.sell(), await s.sell(), await s.sell()];
    const ids = stuck.map(({ id }) => id);
    const fine = [await s.sell('potions'), await s.sell('potions')];
    const mine = eq(productChecks.productId, await s.productId());
    const review = { reviewSince: new Date(), reviewCause: 'not_sure' };
    await s.db.update(productChecks).set(review).where(mine);
    await s.look();
    expect(s.provider.captured.toSorted()).toEqual(fine.map(({ id }) => `pay_${id}`).toSorted());
    for (const id of ids) expect(await s.rowOf(id)).toEqual(['checking', 'open', null]);
  });

  test('TC-265-20: 中身が何度変わっても、AI で見直す回数を、「使えない」のために残しておく', async () => {
    const s = await shop();
    for (const page of ['v2', 'v3', 'v4', 'v5']) {
      await s.sell();
      s.state.page = page;
      await s.look();
    }
    // 売る前の確認で1回使っている。
    expect(s.reviewed).toHaveLength(2);
    const { player, id } = await s.sell();
    await s.core.reportOrder(player.userId, id, complaint);
    await s.look();
    expect(s.reviewed).toHaveLength(3);
  });

  test('TC-265-21: 動かして1回使えなかった品は、もう1度動かして決まるまで、ほかの購入も引き落とさない', async () => {
    const s = await shop({ runWaits: defaultRunWaits });
    s.at(2 * DAY);
    const [one, other] = [await s.sell(), await s.sell()];
    s.seen.stage2 = false;
    await s.core.reportOrder(one.player.userId, one.id, complaint);
    await s.look();
    expect(await s.rowOf(other.id)).toEqual(['checking', 'open', null]);
    s.at(2 * DAY + 11 * MINUTE);
    await s.look();
    expect(await s.stateOf()).toMatchObject({ state: 'broken' });
    expect(await s.rowOf(other.id)).toEqual(['canceled', 'released', 'unusable']);
    expect(s.provider.captured).toEqual([]);
  });

  test('TC-265-22: 運営が「こちらから開けないだけで、動いている」と決めた品は、開けなくても引き落とす', async () => {
    const s = await shop();
    const mine = eq(productChecks.productId, await s.productId());
    const overruled = ['page_unreachable'];
    await s.db.update(productChecks).set({ overruled, byPerson: true }).where(mine);
    const sale = await s.sell();
    s.state.reachable = false;
    await s.look();
    s.at(DAY + MINUTE);
    await s.openAnother();
    await s.core.settleCardHolds();
    expect(await s.rowOf(sale.id)).toEqual(['checking', 'closing', null]);
    expect(s.provider.captured).toEqual([`pay_${sale.id}`]);
  });

  test('TC-265-23: どの景品が使えないか分からないまま運営が止めたガチャは、知らせてから引き落とす', async () => {
    const s = await shop({}, { random: () => 0 });
    await s.tryOut('gacha');
    await s.look();
    const [one, other] = [await s.sell('gacha'), await s.sell('gacha')];
    await s.core.reportOrder(one.player.userId, one.id, complaint);
    const mine = eq(itemReports.orderId, one.id);
    await s.db.update(itemReports).set({ status: 'person', cause: 'not_sure' }).where(mine);
    await s.settleAll(await s.productId('gacha'), 'broken', by());
    expect(await s.troubles()).toHaveLength(1);
    s.at(DAY + MINUTE);
    await s.core.settleCardHolds();
    expect((await s.rowOf(one.id))[0]).not.toBe('checking');
    expect(await s.rowOf(other.id)).toEqual(['checking', 'closing', null]);
  });

  test.each([
    [25, ['canceled', 'released', 'unusable']],
    [27, ['checking', 'closing', null]],
  ])('TC-265-24: 別のゲームを最後に開けたのが%i時間前のとき', async (hours, expected) => {
    const s = await shop();
    await s.db.update(gamePages).set({ lookedAt: null });
    await s.openAnother();
    s.at((hours - 24) * HOUR);
    const sale = await s.sell();
    s.state.reachable = false;
    await s.look();
    s.at(hours * HOUR + MINUTE);
    await s.core.settleCardHolds();
    expect(await s.rowOf(sale.id)).toEqual(expected);
  });

  test('TC-265-30: 1回使えなかった品が、2回目で動けば、すぐに引き落とす', async () => {
    const s = await shop({ runWaits: defaultRunWaits });
    s.at(2 * DAY);
    const [one, other] = [await s.sell(), await s.sell()];
    s.seen.stage2 = false;
    await s.core.reportOrder(one.player.userId, one.id, complaint);
    await s.look();
    expect(s.provider.captured).toEqual([]);
    delete s.seen.stage2;
    s.at(2 * DAY + 11 * MINUTE);
    await s.look();
    expect(await s.stateOf()).toMatchObject({ state: 'passed' });
    expect(s.provider.captured.toSorted()).toEqual(
      [one, other].map(({ id }) => `pay_${id}`).toSorted(),
    );
  });

  test('TC-265-31: まとめて決めている途中で販売を止めたら、残りは引き落とさない', async () => {
    const s = await shop();
    const sales = [await s.sell(), await s.sell()];
    const productId = await s.productId();
    const capture = s.provider.capture.bind(s.provider);
    vi.spyOn(s.provider, 'capture').mockImplementationOnce(async (paymentId) => {
      const review = { reviewSince: new Date(), reviewCause: 'not_sure' };
      await s.db.update(productChecks).set(review).where(eq(productChecks.productId, productId));
      const note = { because: 'no_effect' as const, advice: '' };
      await s.core.decideCheck(productId, false, by(), { note });
      return capture(paymentId);
    });
    await s.look();
    expect(s.provider.captured).toHaveLength(1);
    const left = sales.find(({ id }) => !s.provider.captured.includes(`pay_${id}`));
    expect(await s.rowOf(left?.id ?? '')).toEqual(['canceled', 'released', 'unusable']);
    // 引き落とした人には「使えないかもしれません」、取り消した人には取り消したことを知らせる。
    expect([await s.troubles(), await s.letters()].map((one) => one.length)).toEqual([1, 1]);
  });

  test('TC-265-32: 別のゲームも開けなくなっていれば、こちらの故障とみて引き落とす', async () => {
    const s = await shop();
    await s.db.update(gamePages).set({ lookedAt: null });
    await s.openAnother();
    s.at(HOUR);
    const sale = await s.sell();
    s.state.reachable = false;
    await s.look();
    s.at(25 * HOUR + MINUTE);
    await s.db.update(gamePages).set({ failedAt: new Date() });
    await s.core.settleCardHolds();
    expect(s.provider.captured).toEqual([`pay_${sale.id}`]);
  });

  test.each(['見に行ったあと', '24時間の期限'])(
    'TC-265-33: 販売を止めている途中なら、止め終わるのを待って決める: %s',
    async (when) => {
      const s = await shop();
      const sale = await s.sell();
      const productId = await s.productId();
      if (when === '24時間の期限') s.at(DAY + MINUTE);
      let done: Promise<unknown> | undefined;
      await s.db.transaction(async (tx) => {
        const product = eq(products.id, productId);
        await tx.select().from(products).where(product).for('no key update');
        await tx
          .update(productChecks)
          .set({ status: 'stopped', reason: 'no_effect' })
          .where(eq(productChecks.productId, productId));
        done = when === '24時間の期限' ? s.core.settleCardHolds() : s.look();
        await s.isWaiting();
      });
      await done;
      expect(await s.rowOf(sale.id)).toEqual(['canceled', 'released', 'unusable']);
      expect(s.provider.captured).toEqual([]);
    },
  );

  test('TC-265-25: 届いた「使えない」に答えてから、売れたゲームを見に行く', async () => {
    const s = await shop();
    const { player, id } = await s.sell();
    await s.core.reportOrder(player.userId, id, complaint);
    s.state.page = 'v2';
    let during = 0;
    s.state.during = () => Promise.resolve(void (during = s.visits.count));
    await s.look();
    expect(s.reviewed).toHaveLength(1);
    // 答えるために見た分で足りるので、売れた分を別に見に行かない。
    expect([during, s.visits.count]).toEqual([1, 1]);
  });

  test('TC-265-26: 見に行っている間に売れた分は、次に見に行くまで決めない', async () => {
    const s = await shop();
    const first = await s.sell();
    let second: { id: string } | undefined;
    s.state.before = async () => {
      if (second) return;
      second = first;
      s.at(MINUTE);
      second = await s.sell();
    };
    s.at(MINUTE / 2);
    await s.look();
    expect(s.provider.captured).toEqual([`pay_${first.id}`]);
    expect(await s.rowOf(second?.id ?? '')).toEqual(['checking', 'open', null]);
    s.at(2 * MINUTE);
    await s.look();
    expect(s.provider.captured).toContain(`pay_${second?.id}`);
  });

  test('TC-265-27: 売れたら、中身を見に行く仕事を列に入れる', async () => {
    const q = memoryQueue();
    const s = await shop({}, { queue: q.queue });
    q.clear();
    await s.sell();
    expect(q.waits('checks')).toEqual([0]);
  });

  test.each(KINDS)(
    'TC-265-28: 買った人に渡すファイルが同じなら引き落とし、なければ取り消す（%s）',
    async (kind) => {
      const t = await setup(kind, { rules: { sales: { everyMs: 0 } } });
      await dropOldHolds(t.db);
      const sell = async () => {
        const player = await t.newPlayer(t.game.id);
        const order = await t.order(player, 'stage2');
        await t.core.startCheckout(player.userId, order.id);
        await t.authorize(order.id, order.amount, 'JP');
        return order.id;
      };
      const statusOf = async (id: string) =>
        (await t.db.query.cardHolds.findFirst({ where: eq(cardHolds.id, id) }))?.status;
      const first = await sell();
      await t.tick(MINUTE);
      expect(await statusOf(first)).toBe('closing');
      // ファイルを取っている間に売れた分は、まだ見たうちに入れない。
      t.state.slow = MINUTE;
      const second = await t.after(HOUR + MINUTE / 2, sell);
      await t.tick(HOUR);
      expect(await statusOf(second)).toBe('open');
      t.state.slow = 0;
      t.files.delete(t.paid);
      await t.tick(2 * HOUR);
      expect(await statusOf(second)).toBe('open');
      await t.tick(2 * HOUR + 11 * MINUTE);
      expect(await t.stateNow()).toBe('broken');
      expect(await statusOf(second)).toBe('released');
    },
  );

  test('TC-265-29: 「使えない」は、会員、購入の順に押さえて書く', async () => {
    const s = await shop();
    const { player, id } = await s.sell();
    let done: Promise<void> | undefined;
    await s.db.transaction(async (tx) => {
      await tx.select().from(users).where(eq(users.id, player.userId)).for('update');
      done = s.core.reportOrder(player.userId, id, complaint);
      await s.isWaiting();
      // 会員を待つ間、購入はまだ押さえていない。
      await tx.select().from(orders).where(eq(orders.id, id)).for('update', { noWait: true });
    });
    await done;
    expect(await s.reportState({ player, order: { id } })).toBeDefined();
  });

  test('TC-265-10: ガチャは、受け取った景品が使えない購入だけを取り消し、ほかは引き落とす', async () => {
    let roll = 0;
    const s = await shop({}, { random: () => roll });
    await s.tryOut('gacha');
    await s.look();
    const draw = async (value: number) => {
      roll = value;
      const sale = await s.sell('gacha');
      const [got] = Object.keys(await s.quantities(sale.player.id));
      return { ...sale, got };
    };
    const [one, other] = [await draw(0), await draw(99_999)];
    expect([one.got, other.got].toSorted()).toEqual(['shield', 'sword']);
    const [sword, shield] = one.got === 'sword' ? [one, other] : [other, one];
    s.state.page = 'v2';
    s.answers.gacha = 'broken';
    s.reasons.gacha = 'prize_missing';
    s.lost.push('shield');
    await s.look();
    expect(await s.rowOf(shield.id)).toEqual(['canceled', 'released', 'unusable']);
    // この中身で剣が使えるとは、まだ言えないので、期限まで待つ。
    expect(await s.rowOf(sword.id)).toEqual(['checking', 'open', null]);
    expect(s.provider.captured).toEqual([]);
    // 取り消した人には取り消したことだけを、引き落とすことになる人には「使えないかもしれません」を知らせる。
    expect(await s.letters()).toHaveLength(1);
    expect(await s.troubles()).toHaveLength(1);
    s.at(DAY + MINUTE);
    await s.core.settleCardHolds();
    expect(s.provider.captured).toEqual([`pay_${sword.id}`]);
  });
});

describe('使えるかの決め方', () => {
  type Evidence = Parameters<typeof judgeSale>[1];
  const heldAt = new Date('2027-01-10T00:00:00Z');
  const [before, after] = [new Date(heldAt.getTime() - 1), new Date(heldAt.getTime() + 1)];
  const row = {
    ...{
      status: 'passed',
      reason: null,
      contentHash: 'h1',
      promise: 'p1',
      missing: [] as string[],
    },
    ...{
      unproven: [] as string[],
      unopened: [] as string[],
      reviewSince: null,
      byPerson: false,
      overruled: [] as string[],
      checkedAt: before,
    },
  };
  const page = { hash: 'h1', lookedAt: after, failedAt: null };
  const file = (state: string, at: Date) => ({
    path: 'a',
    item: null,
    sum: 's',
    last: { at: at.toISOString(), state, sum: 's' },
  });
  const watch = {
    ...{ files: [file('same', after)], stoppedAt: null, goneAt: null, pendingAt: null },
    ...{ isWanted: false, tried: null, provenHash: 'h1', promise: 'p1' },
    runs: { sword: { at: before.toISOString() } } as object,
  };
  const broken = { status: 'stopped', reason: 'no_effect' };
  const grant = { kind: 'grant', id: 'stage', items: [{ id: 'sword', count: 1 }] };
  const gacha = {
    kind: 'gacha',
    id: 'gacha',
    items: ['sword', 'shield'].map((id) => ({ id, count: 1 })),
  };
  const judge = (
    changed: {
      row?: object | null;
      page?: object | null;
      watch?: object | null;
      product?: object;
    } = {},
    promise = 'p1',
    how?: Parameters<typeof judgeSale>[2],
  ) =>
    judgeSale(
      { heldAt, got: { sword: 1 } },
      {
        row: changed.row === null ? null : { ...row, ...changed.row },
        page: changed.page === null ? null : { ...page, ...changed.page },
        watch: changed.watch === null ? null : { ...watch, ...changed.watch },
        current: { product: { ...grant, ...changed.product }, promise },
      } as unknown as Evidence,
      how,
    );

  test('TC-265-11: 売れたあとに見た中身が、確かめたときと同じなら使える', () => {
    expect(judge()).toBe('works');
    expect(judge({ watch: null })).toBe('works');
    expect(judge({ product: gacha })).toBe('works');
  });

  test.each<[string, Parameters<typeof judge>]>([
    ['確かめた記録がない', [{ row: null }]],
    ['まだ見に行っていない', [{ page: null }]],
    ['売れる前に見ただけ', [{ page: { lookedAt: before } }]],
    ['開けなくなった', [{ page: { failedAt: after } }]],
    ['ページが変わった', [{ page: { hash: 'h2' } }]],
    ['商品の内容が変わった', [{}, 'p2']],
    ['買ったあとで中身の数が変わった', [{ product: { items: [{ id: 'sword', count: 2 }] } }]],
    ['ファイルを見たのが売れる前', [{ watch: { files: [file('same', before)] } }]],
    ['ファイルが変わった', [{ watch: { files: [file('other', after)] } }]],
    ['ファイルを確かめ直している', [{ watch: { isWanted: true } }]],
    [
      '動かして、1回使えなかった',
      [{ watch: { runs: { stage: { brokenAt: after.toISOString() } } } }],
    ],
    [
      '動かして、決められなかった',
      [{ watch: { runs: { stage: { missed: { count: 1, at: after.toISOString() } } } } }],
    ],
    [
      '人が通したあとで、1回使えなかった',
      [
        {
          row: { byPerson: true, checkedAt: before },
          watch: { runs: { stage: { brokenAt: after.toISOString() } } },
        },
      ],
    ],
    ['まだ確かめ終わっていない中身', [{ watch: { provenHash: 'h0' } }]],
    ['守ったファイルが開かない', [{ row: { unopened: ['a'] } }]],
    ['人が見ている', [{ row: { reviewSince: after } }]],
    ['確かめていない景品を受け取った', [{ product: gacha, row: { unproven: ['sword'] } }]],
    ['受け取った景品を、まだ動かしていない', [{ product: gacha, watch: { runs: {} } }]],
    [
      '受け取った景品が、1回使えなかった',
      [{ product: gacha, watch: { runs: { sword: { brokenAt: after.toISOString() } } } }],
    ],
    ['景品を動かしたのが、前の中身', [{ product: gacha, watch: { provenHash: 'h0' } }]],
    ['使えないが、人が見ている', [{ row: { ...broken, reviewSince: after } }]],
    ['使えないと分かったのが、売れる前の中身', [{ row: broken, page: { lookedAt: before } }]],
    ['使えないと分かったあとで、また変わった', [{ row: broken, page: { hash: 'h2' } }]],
    [
      '使えないのは、買ったあとで替わった中身',
      [{ row: broken, product: { items: [{ id: 'shield', count: 1 }] } }],
    ],
    ['使えないのとは別のわけで止めた', [{ row: { status: 'stopped', reason: 'unreviewed' } }]],
  ])('TC-265-12: 決めずに待つ: %s', (_, changed) => {
    expect(judge(...changed)).toBeNull();
  });

  test('TC-265-13: 使えなくて止めた品は使えない。ガチャは、受け取った景品で決める', () => {
    const stopped = { status: 'stopped', reason: 'prize_missing', missing: ['shield'] };
    expect(judge({ row: { status: 'stopped', reason: 'no_effect' } })).toBe('broken');
    expect(judge({ product: gacha, row: stopped })).toBe('works');
    expect(judge({ product: gacha, row: { ...stopped, missing: ['sword'] } })).toBe('broken');
    expect(judge({ product: gacha, row: { ...stopped, byPerson: true } })).toBeNull();
    // 人が通したガチャは、動かした記録がなくても、そのときの中身のままなら使える。
    const approved = { overruled: ['not_sure'], checkedAt: after };
    expect(judge({ product: gacha, row: approved, watch: { runs: {} } })).toBe('works');
    const at = before.toISOString();
    const later = new Date(after.getTime() + 1).toISOString();
    for (const run of [{ brokenAt: at }, { waitUntil: later }])
      expect(judge({ row: approved, watch: { runs: { stage: run } } })).toBe('works');
    expect(judge({ watch: { runs: { stage: { waitUntil: later } } } })).toBeNull();
  });

  test('TC-265-18: もう待てないときは、使えないまま止まっている品を使えないとする', () => {
    const late = { row: broken, page: { hash: 'h2' } };
    expect(judge(late)).toBeNull();
    expect(judge(late, 'p1', { isLast: true })).toBe('broken');
    expect(judge({ page: { hash: 'h2' } }, 'p1', { isLast: true })).toBeNull();
  });
});

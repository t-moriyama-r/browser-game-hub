/** 自分のサーバーを使うゲームに「使えない」が届いたとき。 */
import { eq, sql } from 'drizzle-orm';
import { schema } from '@game-api/db';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { complaint } from './support/checks.ts';
import {
  DAY,
  HOUR,
  MINUTE,
  asyncShow,
  setup as fileGame,
  untilStopped,
} from './support/file-watch.ts';
import { setup } from './support/timed-game.ts';

afterEach(() => void vi.useRealTimers());

const SERVER = 'https://save.example/items';

describe('自分のサーバーを使うゲーム', { timeout: 60_000 }, () => {
  const untilOf = async (t: Awaited<ReturnType<typeof setup>>) =>
    Date.parse((await t.stateOf())?.until ?? '') - Date.now();

  const rename = (t: Awaited<ReturnType<typeof setup>>) =>
    t.core.putCatalog(t.developer, t.game.id, {
      items: { stage2: { name: 'ステージ2' } },
      products: { stage2: { name: '夜のステージ', price: 300, grants: { stage2: 1 } } },
    });

  /** 守ったファイルと、自分のサーバーの両方を使うゲーム。 */
  const html = asyncShow(`
    await fetch('${SERVER}').catch(() => null);
    const file = items.length ? await gameShop.open('data/stage2.json.lock').catch(() => null) : null;
    const title = file && (await file.json()).title;
    text('stage', title ? title + 'で遊べます' : 'ステージ1だけ');`);

  const by = { operatorId: 'operator', reason: '動かして確かめた' };
  const rowOf = (t: Awaited<ReturnType<typeof setup>>, orderId: string) =>
    t.db.query.itemReports.findFirst({ where: eq(schema.itemReports.orderId, orderId) });
  /** サーバーを使うゲームの商品を売り始め、知らせを1件送る。 */
  const reported = async (rules: Parameters<typeof setup>[0] = {}) => {
    const t = await setup(rules);
    t.state.refused = [SERVER];
    await t.sell();
    t.at(DAY);
    const made = await t.reportOne();
    return { ...t, made };
  };

  test('TC-210-85: 届いた「使えない」は、人が3日の期限で見る。販売は続ける', async () => {
    const t = await reported();
    expect(t.runs()).toBeGreaterThan(0);
    expect(await rowOf(t, t.made.order.id)).toMatchObject({
      ...{ status: 'person', cause: 'outside_server' },
    });
    const state = await t.stateOf();
    expect(state).toMatchObject({ state: 'passed' });
    expect(Date.parse(state?.until ?? '') - Date.now()).toBe(3 * DAY);
    expect(t.alerts).toMatchObject([{ kind: 'check_urgent' }]);
  });

  test('TC-210-86: 別の2人から届いたら、期限は1日にする', async () => {
    const t = await reported();
    t.at(DAY + 7 * HOUR);
    await t.reportOne();
    expect(await untilOf(t)).toBe(DAY);
    // 2人がまとめて届いたときも同じ。
    const other = await setup();
    other.state.refused = [SERVER];
    await other.sell();
    other.at(DAY);
    await other.report(2);
    await other.core.runChecks();
    expect(await untilOf(other)).toBe(DAY);
  });

  test('TC-210-87: 人が見なければ、期限に止める', async () => {
    const t = await reported();
    t.at(4 * DAY + MINUTE);
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'review', reason: 'unreviewed' });
  });

  test('TC-210-88: 人が「動いている」と決めたら、30日は同じ中身を聞き直さない。別の2人から届いたら、また見る', async () => {
    const t = await reported();
    await t.settleAll(await t.productId(), 'works', by);
    t.alerts.length = 0;
    t.at(2 * DAY);
    const one = await t.reportOne();
    expect(await rowOf(t, one.order.id)).toMatchObject({ status: 'answered' });
    t.at(3 * DAY);
    const other = await t.reportOne();
    expect(await rowOf(t, other.order.id)).toMatchObject({ status: 'person' });
    expect(t.alerts).toMatchObject([{ kind: 'check_urgent' }]);
  });

  test('TC-210-89: 30日たつか、使うサーバーが増えたら、また人が見る', async () => {
    for (const change of ['time', 'server'] as const) {
      const t = await reported({ idleDays: 400 });
      await t.settleAll(await t.productId(), 'works', by);
      if (change === 'server') t.state.refused = [SERVER, 'https://other.example/'];
      t.at(change === 'time' ? 33 * DAY : 2 * DAY);
      const one = await t.reportOne();
      expect(await rowOf(t, one.order.id), change).toMatchObject({ status: 'person' });
    }
  });

  test('TC-210-90: そのようなサーバーを使わないゲームには、いままで通り自動で答える', async () => {
    const t = await setup();
    await t.sell();
    t.at(DAY);
    const made = await t.reportOne();
    expect(await rowOf(t, made.order.id)).toMatchObject({ status: 'answered' });
    expect(await t.todos()).toEqual([]);
  });

  test('TC-210-91: 期限に止まった商品は、知らせを片付けたあとも、運営の一覧に残る', async () => {
    const t = await reported();
    t.at(4 * DAY + MINUTE);
    await t.core.runChecks();
    await t.settleAll(await t.productId(), 'works', by);
    expect(await t.stateOf()).toMatchObject({ state: 'review' });
    await t.core.decideCheck(await t.productId(), true, by);
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
  });

  test('TC-210-92: 人が見ている間にページが変わっても、期限はそのままにする', async () => {
    const t = await reported();
    const until = (await t.stateOf())?.until;
    t.at(2 * DAY);
    t.state.page = 'v2';
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until });
    // サーバーを使わなくなれば、期限は要らない。
    t.state.refused = [];
    t.state.page = 'v3';
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
  });

  test('TC-210-93: 同じ人の2件目では、期限を縮めない', async () => {
    const t = await setup();
    t.state.refused = [SERVER];
    await t.sellBig();
    t.at(DAY);
    const made = await t.reportOne('gacha-big');
    const until = (await t.stateOf('gacha-big'))?.until;
    expect(until).toBeTruthy();
    t.at(DAY + 7 * HOUR);
    const order = await t.buy(made.player, 'gacha-big');
    await t.core.reportOrder(made.player.userId, order.id, complaint);
    await t.core.runChecks();
    expect(await rowOf(t, order.id)).toMatchObject({ status: 'person' });
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'passed', until });
  });

  test('TC-210-94: 人が決めるまで、嘘の知らせには数えない', async () => {
    const t = await reported();
    expect(await rowOf(t, t.made.order.id)).toMatchObject({ verdict: 'unsure' });
  });

  test('TC-210-95: 一覧から「販売してよい」と決めても、次の中身が動かなければ自動で返金する', async () => {
    const t = await reported();
    t.at(DAY + HOUR);
    await t.core.decideCheck(await t.productId(), true, by);
    t.at(2 * DAY);
    const one = await t.reportOne();
    expect(await rowOf(t, one.order.id)).toMatchObject({ status: 'answered' });
    t.state.page = 'v2';
    t.state.refused = [];
    t.broken();
    t.answers['stage2'] = 'broken';
    t.at(3 * DAY);
    const other = await t.reportOne();
    expect(await rowOf(t, other.order.id)).toMatchObject({ status: 'refunded' });
  });

  test('TC-210-96: 中身が変わったら、前に人が決めたことは使わない。人が「動かない」と決めたときも使わない', async () => {
    const t = await reported();
    await t.settleAll(await t.productId(), 'works', by);
    t.at(2 * DAY);
    t.state.page = 'v2';
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    const one = await t.reportOne();
    expect(await rowOf(t, one.order.id)).toMatchObject({ status: 'person' });
    await t.settleAll(await t.productId(), 'works', by);
    const passed = async () =>
      (await t.db.query.productChecks.findFirst({
        where: eq(schema.productChecks.productId, await t.productId()),
      }))!.outside?.passed;
    expect(await passed()).toBeDefined();
    t.at(3 * DAY);
    await t.reportOne();
    t.at(3 * DAY + HOUR);
    await t.reportOne();
    await t.settleAll(await t.productId(), 'broken', by);
    expect(await passed()).toBeUndefined();
  });

  test('TC-210-97: 頼む数の上限を超えて取らなかったファイルは、サーバーに数えない', async () => {
    const t = await setup();
    t.state.refused = ['https://game.example/many.png'];
    t.state.cut = ['https://game.example/many.png'];
    await t.sell();
    t.at(DAY);
    const made = await t.reportOne();
    expect(await rowOf(t, made.order.id)).toMatchObject({ status: 'answered' });
  });

  test('TC-210-98: 人が決めたあとに、前の期限が戻ってこない', async () => {
    const t = await setup();
    t.state.refused = [SERVER];
    await t.sell();
    const id = await t.productId();
    // 前に人が通した品は、ページを開けないと止まる。
    await t.db
      .update(schema.productChecks)
      .set({ overruled: ['not_sure'] })
      .where(eq(schema.productChecks.productId, id));
    t.at(DAY);
    await t.reportOne();
    const look = async (ms: number) => {
      t.at(ms);
      await t.core.watchPages({ restMs: 0 });
      await t.core.runChecks().catch(() => 0);
    };
    t.state.reachable = false;
    for (const hours of [2, 3, 30, 31, 32]) await look(DAY + hours * HOUR);
    expect((await t.stateOf())?.state).not.toBe('passed');
    await t.settleAll(id, 'works', by);
    t.state.reachable = true;
    await look(DAY + 40 * HOUR);
    t.at(6 * DAY);
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
  });

  test('TC-210-99: 知らせに答えないまま期限に止まった商品は、ページを変えても、人が見るまで売り始めない', async () => {
    const t = await reported();
    t.at(4 * DAY + MINUTE);
    await t.core.runChecks();
    t.state.page = 'v2';
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'review' });
    // 知らせを片付けてから売ると決めれば、売り始める。
    await t.settleAll(await t.productId(), 'works', by);
    await t.core.decideCheck(await t.productId(), true, by);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
  });

  test('TC-210-100: 1人目が申し立てをしても、2人目の知らせの期限は残す', async () => {
    const t = await reported();
    t.at(DAY + 7 * HOUR);
    const other = await t.reportOne();
    expect(await rowOf(t, other.order.id)).toMatchObject({ cause: 'outside_server' });
    await t.risk('payment.disputed', t.made.order.id);
    t.at(5 * DAY);
    await t.core.runChecks();
    t.state.page = 'v2';
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'review' });
  });

  test.each(['same', 'changed'])(
    'TC-210-101: ファイルがなくて止まった商品がまた売り始めたら、期限を付け直す: %s',
    async (how) => {
      const t = await fileGame('locked', { html });
      const [made] = await t.report();
      await t.tick(MINUTE);
      expect(await t.reportState(made)).toBe('person');
      const kept = t.files.get(t.paid) ?? '';
      t.files.delete(t.paid);
      await t.patrol(DAY);
      await t.tick(DAY + 11 * MINUTE);
      expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'files_missing' });
      t.alerts.length = 0;
      t.files.set(t.paid, how === 'same' ? kept : await t.make('{"title":"朝の城"}'));
      const back = DAY + 2 * HOUR;
      await t.tick(back);
      const state = await t.stateOf();
      expect(state).toMatchObject({ state: 'passed' });
      // 1件目に答えを頼んだときから3日。
      expect(Date.parse(state?.until ?? '')).toBe(t.startedAt + MINUTE + 3 * DAY);
      expect(t.alerts).toMatchObject([{ kind: 'check_urgent' }]);
    },
  );

  test('TC-210-102: 人が「販売してよい」と決めたあとは、商品の名前を変えても止めない', async () => {
    const t = await reported();
    await t.core.decideCheck(await t.productId(), true, by);
    t.at(2 * DAY);
    await rename(t);
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
  });

  test('TC-210-103: ページを開けなくなって、また開けるようになっても、期限は残す', async () => {
    for (const isStopped of [true, false]) {
      const t = await setup();
      t.state.refused = [SERVER];
      await t.sell();
      const id = await t.productId();
      await t.db
        .update(schema.productChecks)
        .set({ overruled: [isStopped ? 'not_sure' : 'page_unreachable'] })
        .where(eq(schema.productChecks.productId, id));
      t.at(DAY);
      await t.reportOne();
      const look = async (ms: number) => {
        t.at(ms);
        await t.core.watchPages({ restMs: 0 });
        await t.core.runChecks().catch(() => 0);
      };
      t.state.reachable = false;
      for (const hours of [2, 3, 30, 31, 32]) await look(DAY + hours * HOUR);
      const state = (await t.stateOf())?.state;
      if (isStopped) expect(state).not.toBe('passed');
      else expect(state).toBe('passed');
      t.state.reachable = true;
      await look(DAY + 40 * HOUR);
      const now = await t.stateOf();
      expect(now).toMatchObject({ state: 'passed' });
      expect(now?.until, String(isStopped)).toBeTruthy();
    }
  });

  test('TC-210-104: 残りの景品を動かし終えて売り始めるときも、期限を付け直す', async () => {
    const t = await setup();
    t.state.refused = [SERVER];
    await t.sellBig();
    t.at(DAY);
    await t.reportOne('gacha-big');
    const id = await t.productId('gacha-big');
    const mine = eq(schema.productChecks.productId, id);
    // ファイルが戻ったので、残りの景品を動かしてから売る。
    await t.db
      .update(schema.productChecks)
      .set({ status: 'waiting', reviewSince: null, reviewCause: null, reviewBy: null })
      .where(mine);
    await t.db
      .update(schema.fileWatches)
      .set({ runs: sql`${schema.fileWatches.runs} - 'p25'` })
      .where(eq(schema.fileWatches.productId, id));
    t.at(DAY + 7 * HOUR);
    await t.db.insert(schema.gameChecks).values({ gameId: t.game.id, cause: 'files' });
    await t.core.runChecks();
    const now = await t.stateOf('gacha-big');
    expect(now).toMatchObject({ state: 'passed' });
    expect(now?.until).toBeTruthy();
  });

  test('TC-210-105: カードの申し立てに移った知らせでは、期限を付けない', async () => {
    const t = await reported();
    await t.risk('payment.disputed', t.made.order.id);
    t.at(2 * DAY);
    t.state.page = 'v2';
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
  });

  test('TC-210-106: 人が答えるまでは、確かめ直して動いても「動いている」とは記録しない', async () => {
    const t = await reported();
    t.at(2 * DAY);
    t.state.page = 'v2';
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await rowOf(t, t.made.order.id)).toMatchObject({ status: 'person', verdict: 'unsure' });
  });

  test('TC-210-107: 一覧から「売らない」と決めたら、前に「動いている」と決めたことは使わない', async () => {
    const t = await reported();
    const id = await t.productId();
    const passed = async () =>
      (await t.db.query.productChecks.findFirst({
        where: eq(schema.productChecks.productId, id),
      }))!.outside?.passed;
    await t.settleAll(id, 'works', by);
    expect(await passed()).toBeDefined();
    for (const hours of [25, 26]) {
      t.at(DAY + hours * HOUR);
      await t.reportOne();
    }
    await t.core.decideCheck(id, false, by);
    expect(await passed()).toBeUndefined();
  });

  test('TC-210-108: ほかのわけで付いた期限が外れても、答えるまでの期限は残す', async () => {
    const t = await fileGame('locked', { html });
    await t.report();
    await t.tick(MINUTE);
    const kept = t.files.get(t.paid) ?? '';
    t.files.set(t.paid, await t.make('{"title":""}'));
    await t.patrol(DAY);
    await t.tick(DAY + 11 * MINUTE);
    t.files.set(t.paid, kept);
    await t.patrol(DAY + 2 * HOUR);
    const state = await t.stateOf();
    expect(state).toMatchObject({ state: 'passed' });
    expect(Date.parse(state?.until ?? '')).toBe(t.startedAt + MINUTE + 3 * DAY);
  });

  test('TC-210-109: 決められずに人へ回した知らせも、答えるまで期限を残す', async () => {
    for (const isLate of [true, false]) {
      const t = await setup();
      t.state.refused = [SERVER];
      await t.sell();
      t.at(DAY);
      const check = async (page: string, works: boolean) => {
        t.state.page = page;
        t.seen['stage2'] = works;
        await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
        await t.core.runChecks();
      };
      if (isLate) await check('v2', false);
      else t.broken();
      const made = await t.reportOne();
      expect(await rowOf(t, made.order.id)).toMatchObject({ status: 'person' });
      t.at(DAY + HOUR);
      await check('v3', true);
      expect(await rowOf(t, made.order.id)).toMatchObject({ status: 'person', verdict: 'unsure' });
      const state = await t.stateOf();
      expect(state, String(isLate)).toMatchObject({ state: 'passed' });
      expect(state?.until, String(isLate)).toBeTruthy();
    }
  });

  test('TC-210-110: 1件だけに答えても、残りの知らせの期限は残す', async () => {
    const t = await reported();
    const id = await t.productId();
    t.at(DAY + 7 * HOUR);
    await t.reportOne();
    await t.core.settleReports(id, { answer: 'works', seen: [t.made.order.id] }, by);
    t.at(DAY + 8 * HOUR);
    await t.core.repeatCheck(id, by);
    await t.core.runChecks();
    expect((await t.stateOf())?.until).toBeTruthy();
  });

  test('TC-210-111: 答えを待つ間に商品の名前を変えても、期限までは売り続ける', async () => {
    const t = await reported();
    const until = (await t.stateOf())?.until;
    t.alerts.length = 0;
    t.at(DAY + HOUR);
    await rename(t);
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until });
    expect(t.alerts).toEqual([]);
  });

  test('TC-210-112: 一覧から「販売してよい」と決めた知らせは、ページが変わっても聞き直さない', async () => {
    const t = await reported();
    await t.core.decideCheck(await t.productId(), true, by);
    t.at(2 * DAY);
    t.state.page = 'v2';
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
  });

  const check = async (t: Awaited<ReturnType<typeof setup>>, page: string) => {
    t.state.page = page;
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
  };

  test('TC-210-113: 1日の期限で止めた商品も、答えるまで売り始めない', async () => {
    const t = await reported();
    await t.settleAll(await t.productId(), 'works', by);
    t.at(2 * DAY);
    await t.reportOne();
    t.at(3 * DAY);
    await t.reportOne();
    t.at(4 * DAY + MINUTE);
    await t.core.runChecks();
    await check(t, 'v2');
    expect(await t.stateOf()).toMatchObject({ state: 'review' });
  });

  test('TC-210-114: 一度動かなくなって直った商品も、答えるまでの期限を残す', async () => {
    const t = await reported();
    const until = (await t.stateOf())?.until;
    t.at(DAY + HOUR);
    t.state.refused = [];
    t.broken();
    t.answers['stage2'] = 'broken';
    await check(t, 'v2');
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
    t.state.refused = [SERVER];
    t.seen['stage2'] = true;
    delete t.answers['stage2'];
    await check(t, 'v3');
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until });
    t.at(20 * DAY);
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'review' });
  });

  test('TC-210-115: 名前を変え続けても、期限は延びない', async () => {
    const t = await setup();
    t.state.refused = [SERVER];
    await t.sellBig();
    t.at(DAY);
    await t.reportOne('gacha-big');
    for (let round = 1; round <= 5; round += 1) {
      t.at(DAY + round * 23 * HOUR);
      await t.putBig(`ガチャ${round}`);
      await t.core.recheckProduct(t.developer, t.game.id, 'gacha-big');
      await t.core.runChecks();
      await t.core.runChecks();
    }
    expect((await t.stateOf('gacha-big'))?.state).not.toBe('passed');
  });

  test('TC-210-116: もう決めた知らせは、2人目に数えない', async () => {
    const t = await reported();
    await t.core.decideCheck(await t.productId(), true, by);
    t.at(2 * DAY);
    await check(t, 'v2');
    await t.reportOne();
    expect(await untilOf(t)).toBe(3 * DAY);
  });

  test('TC-210-117: 1件の知らせで、運営に2回は知らせない', async () => {
    const t = await setup();
    t.state.refused = [SERVER];
    await t.sell();
    // 時刻は止めない。本番では、期限を書く間にも時刻が進む。
    const made = await t.reportOne();
    await t.core.runChecks();
    expect(t.alerts).toHaveLength(1);
    const report = await rowOf(t, made.order.id);
    expect(report?.answerBy?.toISOString()).toBe((await t.stateOf())?.until);
  });

  test('TC-210-118: 止まっている間に届いた知らせにも、期限を付ける', async () => {
    const t = await setup();
    t.state.refused = [SERVER];
    await t.sell();
    t.at(DAY);
    const late = await t.buyAs();
    await t.reportOne();
    t.at(4 * DAY + MINUTE);
    await t.core.runChecks();
    await t.settleAll(await t.productId(), 'works', by);
    await t.core.reportOrder(late.player.userId, late.order.id, complaint);
    await t.core.runChecks();
    await check(t, 'v2');
    t.at(25 * DAY);
    await t.core.runChecks();
    expect((await t.stateOf())?.state).not.toBe('passed');
  });

  test('TC-210-119: 売れない品かどうかだけを決めても、届いた知らせの期限は残す', async () => {
    const t = await reported();
    const id = await t.productId();
    await t.core.decideCheck(id, false, by, { note: { because: 'own_coin', advice: '' } });
    await check(t, 'v2');
    await t.core.decideCheck(id, true, by);
    await t.core.runChecks();
    t.at(25 * DAY);
    await t.core.runChecks();
    expect((await t.stateOf())?.state).not.toBe('passed');
  });

  test('TC-210-120: ほかの画面から返金した知らせのためには、止めない', async () => {
    const t = await reported();
    await t.core.requestRefund(t.made.order.id, by);
    await t.refund(t.made.order.id, 300);
    t.at(4 * DAY + MINUTE);
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
  });

  test('TC-210-121: 申し立てが取り下げられたら、また人の答えを待つ', async () => {
    const t = await reported();
    await t.risk('payment.disputed', t.made.order.id);
    t.at(DAY + HOUR);
    await check(t, 'v2');
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    await t.risk('payment.dispute_won', t.made.order.id);
    await t.core.runChecks();
    expect((await t.stateOf())?.until).toBeTruthy();
  });

  test('TC-210-122: ほかの商品で「まだ使えない」と言った人は、2人目に数えない', async () => {
    const t = await reported();
    const id = await t.productId();
    await t.settleAll(id, 'works', by);
    for (const day of [2, 3]) {
      t.at(day * DAY);
      const made = await t.reportOne();
      await t.core.reportAgain(made.player.userId, made.order.id);
      await t.settleAll(id, 'works', by);
    }
    t.at(5 * DAY);
    const next = await t.reportOne();
    expect(await rowOf(t, next.order.id)).toMatchObject({ status: 'answered' });
  });

  test('TC-210-123: 期限を過ぎてから申し立てが取り下げられても、すぐには止めない', async () => {
    const t = await reported();
    await t.risk('payment.disputed', t.made.order.id);
    t.at(DAY + HOUR);
    await t.reportOne();
    await t.settleAll(await t.productId(), 'courtesy', by);
    t.at(40 * DAY);
    await t.risk('payment.dispute_won', t.made.order.id);
    await t.core.runChecks();
    t.at(40 * DAY + MINUTE);
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    expect(await untilOf(t)).toBe(DAY - MINUTE);
    t.at(41 * DAY + MINUTE);
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'review' });
  });

  describe('品を持っているときだけ使うサーバー', () => {
    /** 売る前の自動の確認まで済ませる。 */
    const checkedWith = async (paidRefused: string[], refused: string[] = []) => {
      const t = await setup();
      Object.assign(t.state, { refused, paidRefused });
      await t.tryOut('stage2');
      await t.core.runChecks();
      return t;
    };
    /** ページと商品を変えて、もう一度自動で確かめる。 */
    const change = async (t: Awaited<ReturnType<typeof setup>>, page: string) => {
      t.state.page = page;
      await t.core.putCatalog(t.developer, t.game.id, {
        items: { stage2: { name: 'ステージ2' } },
        products: { stage2: { name: `ステージ ${page}`, price: 300, grants: { stage2: 1 } } },
      });
      await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
      await t.core.runChecks();
      return (await t.stateOf())?.state;
    };
    const waiting = { kind: 'check', cause: 'outside_server', selling: false };

    test('TC-251-01: 売る前に運営が1回見て、「販売する」と決めてから売る', async () => {
      const t = await checkedWith([SERVER]);
      expect(await t.todos()).toMatchObject([waiting]);
      expect(await t.stateOf()).toMatchObject({ state: 'review' });
      await expect(t.buyAs()).rejects.toMatchObject({ code: 'not_for_sale' });
      await t.core.decideCheck(await t.productId(), true, by);
      expect((await t.buyAs()).order.status).toBe('paid');
      expect(await t.todos()).toEqual([]);
    });

    test('TC-251-02: 同じサーバーなら、ページと商品が変わっても聞き直さない。別のサーバーなら聞く', async () => {
      const t = await checkedWith([SERVER]);
      await t.core.decideCheck(await t.productId(), true, by);
      expect(await change(t, 'v2')).toBe('passed');
      expect(await change(t, 'v3')).toBe('passed');
      t.state.paidRefused = [SERVER, 'https://other.example/items'];
      expect(await change(t, 'v4')).toBe('review');
      expect(await t.todos()).toMatchObject([waiting]);
    });

    test('TC-251-03: 「販売しない」と決めたあとは、同じサーバーでも、もう一度見る', async () => {
      const t = await checkedWith([SERVER]);
      await t.core.decideCheck(await t.productId(), true, by);
      await t.core.repeatCheck(await t.productId(), by);
      t.answers.stage2 = 'unsure';
      await t.core.runChecks();
      await t.core.decideCheck(await t.productId(), false, by);
      t.answers.stage2 = 'works';
      expect(await change(t, 'v2')).toBe('review');
      expect(await t.todos()).toMatchObject([waiting]);
    });

    test('TC-251-04: 品がなくても同じ住所を使うゲームは、待たずに売り始める', async () => {
      const t = await checkedWith([], [SERVER]);
      expect(await t.stateOf()).toMatchObject({ state: 'passed' });
      const other = await checkedWith([`${SERVER}?at=2`], [`${SERVER}?at=1`]);
      expect(await other.stateOf()).toMatchObject({ state: 'passed' });
    });

    test('TC-251-05: 売っている商品がそのサーバーを使い始めても、販売は止めず、期限も付けない', async () => {
      const t = await checkedWith([]);
      expect(await t.stateOf()).toMatchObject({ state: 'passed' });
      t.at(DAY);
      Object.assign(t.state, { page: 'v2', paidRefused: [SERVER] });
      await t.core.watchPages();
      await t.core.runChecks();
      expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
      expect(await t.todos()).toEqual([]);
      expect((await t.buyAs()).order.status).toBe('paid');
    });

    test('TC-251-07: 景品の多いガチャでは、全部の景品を動かし終えてから、見つかったサーバーをまとめて聞く', async () => {
      const OTHER = 'https://other.example/items';
      const t = await setup();
      t.state.refusedFor = { p02: SERVER, p25: OTHER };
      await t.putBig();
      await t.tryOut('gacha-big');
      await t.core.runChecks();
      expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'review' });
      expect(await t.todos()).toMatchObject([
        {
          ...{ ...waiting, servers: ['other.example', 'save.example'] },
          hasUnseenPrize: false,
        },
      ]);
      await t.core.decideCheck(await t.productId('gacha-big'), true, by);
      expect((await t.buyAs('gacha-big')).order.status).toBe('paid');
    });

    test('TC-251-08: サーバーを使うガチャでも、使えない景品があれば、人に聞かずに止める', async () => {
      const t = await setup();
      t.state.refusedFor = { p02: SERVER };
      t.lost.push('p25');
      await t.putBig();
      await t.tryOut('gacha-big');
      await t.core.runChecks();
      t.at(11 * MINUTE);
      await t.core.runChecks();
      expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'broken', item: '品p25' });
      expect(await t.todos()).toEqual([]);
    });

    test('TC-251-09: 一度使わなくなったサーバーを、また使い始めても聞き直さない', async () => {
      const t = await checkedWith([SERVER]);
      await t.core.decideCheck(await t.productId(), true, by);
      t.state.paidRefused = [];
      expect(await change(t, 'v2')).toBe('passed');
      t.state.paidRefused = [SERVER];
      expect(await change(t, 'v3')).toBe('passed');
    });

    test('TC-251-10: 届いた「使えない」に人が「動かない」と答えたら、同じサーバーでも、もう一度見る', async () => {
      const t = await checkedWith([SERVER]);
      await t.core.decideCheck(await t.productId(), true, by);
      expect(await change(t, 'v2')).toBe('passed');
      t.at(DAY);
      await t.reportOne();
      await t.settleAll(await t.productId(), 'broken', by);
      expect(await change(t, 'v3')).toBe('review');
      expect(await t.todos()).toMatchObject([waiting]);
    });

    test('TC-251-11: 頼む数の上限を超えて取らなかったファイルは、サーバーに数えない', async () => {
      const t = await setup();
      Object.assign(t.state, { paidRefused: [SERVER], cut: [SERVER] });
      await t.tryOut('stage2');
      await t.core.runChecks();
      expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    });

    test('TC-251-12: ファイルのために止まった商品が、直ったあとに使い始めても、また売る前に見る', async () => {
      const t = await fileGame('locked', {
        html: asyncShow(`
          const file = items.length ? await gameShop.open('data/stage2.json.lock').catch(() => null) : null;
          const stage = file && (await file.json());
          if (stage?.server) await fetch(stage.server).catch(() => null);
          text('stage', stage ? stage.title + 'で遊べます' : 'ステージ1だけ');`),
      });
      t.files.delete(t.paid);
      await untilStopped(t);
      t.files.set(t.paid, await t.make(JSON.stringify({ title: '星の城', server: SERVER })));
      await t.tick(DAY + 75 * MINUTE);
      await t.patrol(2 * DAY);
      expect(await t.todos()).toMatchObject([{ ...waiting, servers: ['save.example'] }]);
      await expect(t.buyAs()).rejects.toMatchObject({ code: 'not_for_sale' });
      await t.core.decideCheck(await t.productId(), true, by);
      expect(await t.stateNow()).toBe('passed');
    });

    test('TC-251-13: 先に動かした景品だけがサーバーを使うガチャでも、最後に聞く', async () => {
      const t = await setup();
      t.state.refusedFor = { p02: SERVER };
      await t.putBig();
      await t.tryOut('gacha-big');
      await t.core.runChecks();
      expect(await t.todos()).toMatchObject([{ ...waiting, servers: ['save.example'] }]);
    });

    test('TC-251-14: 見ている間にサーバーが増えたら、前の画面のままでは決められない', async () => {
      const t = await checkedWith([SERVER]);
      const [todo] = await t.todos();
      const seen = todo?.kind === 'check' ? todo.seen : '';
      t.state.paidRefused = [SERVER, 'https://other.example/items'];
      await t.core.repeatCheck(await t.productId(), by);
      await t.core.runChecks();
      const id = await t.productId();
      await expect(t.core.decideCheck(id, true, by, { seen })).rejects.toMatchObject({
        code: 'conflict',
      });
    });
  });
});

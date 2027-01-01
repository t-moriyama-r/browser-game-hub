/** 「使えない」が届いた品を動かし直す間隔と、どの結果で答えるか。 */
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { SAMPLE_URL, triedIds, type RunRequest } from '@game-api/checks';
import { PracticeRunner } from '@game-api/checks/practice';
import { schema } from '@game-api/db';
import { dayStart } from '../packages/core/src/calendar.ts';
import {
  addResults,
  defaultRunWaits,
  giveUp,
  planRuns,
  type ItemRuns,
} from '../packages/core/src/report-runs.ts';
import { gameHtml } from './support/games.ts';
import { by, SDK_URL } from './support/harness.ts';
import { playWith, PRIZES, setup, tap } from './support/timed-game.ts';
import { complaint } from './support/checks.ts';
import { asyncShow, DAY, HOUR, MINUTE, pageOf, setup as realGame } from './support/file-watch.ts';

const runWaits = defaultRunWaits;

afterEach(() => void vi.useRealTimers());

describe('「使えない」が届いたら、もう一度動かして確かめる', { timeout: 60_000 }, () => {
  test('TC-210-01: 前に「動く」と答えたあとでも、動かして確かめる。2回続けて使えなければ止めて返金する', async () => {
    const end = Date.now() + DAY;
    const html = pageOf('locked').replace(
      'function show(items) {',
      `function show(items) { if (Date.now() > ${end}) items = [];`,
    );
    const runner = new PracticeRunner({ globalName: 'gameShop' });
    const t = await realGame('locked', { html, rules: { runner, runWaits } });
    const reportAt = (ms: number) =>
      t.after(ms, async () => {
        const [made] = await t.report();
        await t.core.runChecks();
        return made;
      });
    const first = await reportAt(8 * HOUR);
    expect(await t.reportState(first)).toBe('answered');

    const second = await reportAt(DAY + HOUR);
    expect(await t.reportState(second)).toBe('checking');
    expect(await t.stateNow()).toBe('passed');
    await t.tick(DAY + HOUR + 11 * MINUTE);
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
    expect((await t.refundsAsked()).map(({ orderId }) => orderId)).toEqual([second?.order.id]);
    expect(await t.stops()).toHaveLength(1);
    expect(t.judged).not.toHaveBeenCalled();
  });

  test('TC-210-02: 1回だけ使えなかったときは止めず、10分後に動けば使い方を返す', async () => {
    const t = await setup();
    await t.sell();
    t.at(DAY);
    t.broken();
    const made = await t.reportOne();
    expect(await t.reportState(made)).toBe('checking');
    t.at(DAY + 9 * MINUTE);
    await t.core.runChecks();
    expect(t.runs()).toBe(1);

    delete t.seen.stage2;
    t.at(DAY + 11 * MINUTE);
    await t.core.runChecks();
    expect(t.runs()).toBe(2);
    expect(await t.reportState(made)).toBe('answered');
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    expect(await t.refunded()).toEqual([]);
  });

  test('TC-210-03: 前の1時間に動かしていれば、その結果で答える。それより古ければ、動かすまで答えない', async () => {
    const t = await setup();
    await t.sell();
    t.at(30 * MINUTE);
    expect(await t.reportState(await t.reportOne())).toBe('answered');
    expect(t.runs()).toBe(0);

    t.at(2 * HOUR);
    const made = await t.reportOne();
    expect(await t.reportState(made)).toBe('checking');
    expect(t.runs()).toBe(0);
    t.at(6 * HOUR + MINUTE);
    await t.core.runChecks();
    expect(t.runs()).toBe(1);
    expect(await t.reportState(made)).toBe('answered');
  });

  test('TC-210-04: 1日に何件届いても、動かすのは4回までで、AI を使わない', async () => {
    const t = await setup();
    await t.sell();
    const made = [];
    for (let hour = 1; hour <= 24; hour += 1) {
      t.at(hour * HOUR + MINUTE);
      made.push(await t.reportOne(), await t.reportOne());
    }
    expect(t.runs()).toBe(4);
    expect(t.reviewed).toEqual([]);
    t.at(31 * HOUR);
    await t.core.runChecks();
    for (const one of made) expect(await t.reportState(one)).toBe('answered');
  });

  test('TC-210-05: 景品が多いガチャでも、知らせた人が受け取った景品を動かして確かめる', async () => {
    const t = await setup();
    await t.sellBig();
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'passed' });
    t.at(DAY);
    t.lost.push('p25');
    t.next.prize = 24;
    const made = await t.reportOne('gacha-big');
    expect(made.order.received.map(({ id }) => id)).toEqual(['p25']);
    t.at(DAY + 11 * MINUTE);
    await t.core.runChecks();
    expect(await t.stateOf('gacha-big')).toMatchObject({
      ...{ state: 'broken', reason: 'prize_missing' },
    });
    expect(await t.refunded()).toEqual([made.order.id]);
    expect(t.reviewed).toEqual([]);
  });

  test('TC-210-06: 止めたガチャでも、ほかの景品の知らせは、その景品を動かして答える', async () => {
    const t = await setup();
    await t.sellBig();
    t.at(DAY);
    // 先の時刻で頼んだままの、ほかのテストのメールを片付けておく。
    await t.db.update(schema.mails).set({ nextAttemptAt: new Date(0) });
    await t.core.deliverMails();
    t.sent.length = 0;
    t.lost.push('p25', 'p26');
    const bought = [];
    for (const prize of [24, 25, 2]) {
      t.next.prize = prize;
      bought.push(await t.buyAs('gacha-big'));
    }
    const [lost, alsoLost, fine] = bought;
    if (!lost || !alsoLost || !fine) throw new Error('nothing was made');
    const send = async ({ player, order }: typeof lost) => {
      await t.core.reportOrder(player.userId, order.id, complaint);
      await t.core.runChecks();
    };
    await send(lost);
    t.at(DAY + 11 * MINUTE);
    await t.core.runChecks();
    expect(await t.refunded()).toEqual([lost.order.id]);

    await send(alsoLost);
    await send(fine);
    expect(await t.reportState(fine)).toBe('answered');
    expect(await t.reportState(alsoLost)).toBe('checking');
    t.at(DAY + 22 * MINUTE);
    await t.core.runChecks();
    expect(await t.refunded()).toEqual([lost.order.id, alsoLost.order.id]);
    // 止めた知らせは、1回だけ送る。
    const stops = (await t.subjects()).filter((one) => one === '1つの商品の販売を止めました');
    expect(stops).toHaveLength(1);

    // 動くと確かめた人が、もう一度押したら、動かし直さずに人が見る。
    await t.core.reportAgain(fine.player.userId, fine.order.id);
    await t.core.runChecks();
    expect(await t.reportState(fine)).toBe('person');
  });

  test('TC-210-07: 言い切れないときは、AI に1回だけ見せる。それでも決まらなければ人が見る', async () => {
    const t = await setup();
    await t.sell();
    t.at(DAY);
    // 読ませなかった通信があると、使えないのか、こちらのせいなのかを言い切れない。
    t.broken();
    t.state.refused.push('https://elsewhere.example/data.json');
    t.answers.stage2 = 'unsure';
    const made = await t.reportOne();
    expect(t.reviewed).toEqual([['stage2']]);
    expect(await t.reportState(made)).toBe('person');
    expect(await t.refunded()).toEqual([]);
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });

    t.at(DAY + HOUR);
    const next = await t.reportOne();
    expect(t.reviewed).toHaveLength(1);
    expect(await t.reportState(next)).toBe('person');
  });

  test('TC-210-08: 動くと答えたあとに、別の2人が「まだ使えない」を押したら、1日の期限で運営に回す', async () => {
    const t = await setup();
    await t.sell();
    const [a, b] = [await t.reportOne(), await t.reportOne()];
    const again = ({ player, order }: typeof a) => t.core.reportAgain(player.userId, order.id);
    await again(a);
    await again(a);
    expect(t.alerts).toEqual([]);
    expect((await t.buyAs()).order.status).toBe('paid');

    await again(b);
    expect(t.alerts).toMatchObject([{ kind: 'check_urgent' }]);
    expect((await t.buyAs()).order.status).toBe('paid');
    t.at(1.1 * DAY);
    await t.core.runChecks();
    await expect(t.buyAs()).rejects.toMatchObject({ code: 'not_for_sale' });
  });

  test('TC-210-09: 1人が2つの購入で「まだ使えない」を押しても、期限は付かない', async () => {
    const t = await setup();
    await t.sell('potions');
    const player = await t.newPlayer(t.game.id);
    for (let i = 0; i < 2; i += 1) {
      const order = await t.buy(player, 'potions');
      await t.core.reportOrder(player.userId, order.id, complaint);
      await t.core.runChecks();
      await t.core.reportAgain(player.userId, order.id);
      expect(await t.reportState({ player, order })).toBe('person');
    }
    expect(t.alerts).toEqual([]);
  });

  test('TC-210-10: ファイルが取れなかっただけなら決めず、3回続いたら人に回す', () => {
    const startedAt = new Date('2026-01-01T00:00:00Z');
    const results = [{ id: 'stage2', name: '', verdict: 'unsure', reason: 'no_effect' } as const];
    let runs: ItemRuns = { stage2: { at: startedAt.toISOString() } };
    const product = { id: 'stage2', name: '', kind: 'grant', items: [], hint: null } as const;
    const report = { orderId: 'a', at: startedAt, got: {} };
    const plans = [1, 2, 3].map(() => {
      const how = { startedAt, hasFailed: true, waits: runWaits };
      const added = addResults(runs, { results }, how);
      ({ runs } = added);
      expect(added.broken).toEqual([]);
      const now = new Date(startedAt.getTime() + HOUR);
      const { answered, unsure, due } = planRuns({ ...product, items: [] }, [report], {
        ...{ runs, now, waits: runWaits },
      });
      return { answered, unsure, due };
    });
    const retry = { answered: [], unsure: [], due: ['stage2'] };
    const person = { answered: [], unsure: [{ orderId: 'a', why: 'check_failed' }], due: [] };
    expect(plans).toEqual([retry, retry, person]);
  });

  test('TC-210-11: 同時に動かした2回の「使えない」は、続けて2回とは数えない', () => {
    const results = [{ id: 'x', name: '', verdict: 'broken', reason: 'no_effect' } as const];
    const run = (runs: ItemRuns, ms: number) =>
      addResults(
        runs,
        { results },
        {
          ...{ startedAt: new Date(ms), hasFailed: false, waits: runWaits },
        },
      );
    const first = run({}, DAY);
    for (const ms of [DAY - MINUTE, DAY, DAY + 9 * MINUTE]) {
      const second = run(first.runs, ms);
      expect(second.broken).toEqual([]);
      expect(run(second.runs, DAY + 11 * MINUTE).broken).toHaveLength(1);
    }
  });

  test('TC-210-12: ほかの品を動かしている間に届いた知らせには、動かすまで答えない', async () => {
    const t = await setup();
    await t.sell();
    await t.sell('potions');
    t.at(DAY);
    t.broken('potions');
    let late: Awaited<ReturnType<typeof t.report>> = [];
    await t.report(1, 'stage2');
    t.state.during = async () => void (late = await t.report(1, 'potions'));
    await t.core.runChecks();
    expect(await t.reportState(late[0])).toBe('checking');
    t.at(DAY + 11 * MINUTE);
    await t.core.runChecks();
    expect(await t.reportState(late[0])).toBe('refunding');
  });

  test('TC-210-13: 買うボタンまで進めなくなったら、止めずに、AI に手順を作り直させる', async () => {
    const t = await setup();
    await t.sell();
    t.at(DAY);
    const run = t.checks.runner.run.bind(t.checks.runner);
    t.checks.runner.run = async (request) => {
      const traces = await run(request);
      if (t.reviewed.length > 0 || request.url === SAMPLE_URL) return traces;
      const moments = [{ lines: ['メニュー'], cells: [] }];
      return traces.map((one) => ({ ...one, called: [], moments }));
    };
    const made = await t.reportOne();
    expect(t.reviewed).toEqual([['stage2']]);
    expect(await t.reportState(made)).toBe('answered');
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
  });

  /** 品 a か b が付く商品を売り、中身を替える。 */
  const grantsOf = (id: 'a' | 'b') => ({
    items: { a: { name: 'あ' }, b: { name: 'い' } },
    products: { set: { name: '詰め合わせ', price: 100, grants: { [id]: 1 } } },
  });

  test('TC-210-14: 受け取った品がもう商品に入っていなければ、いまの中身が動いても、人が見る', async () => {
    const t = await setup();
    await t.core.putCatalog(t.developer, t.game.id, grantsOf('a'));
    await t.sell('set');
    const [early, late] = [await t.buyAs('set'), await t.buyAs('set')];
    t.at(7 * HOUR);
    await t.core.putCatalog(t.developer, t.game.id, grantsOf('b'));
    // 中身を替えた直後の知らせは AI が、そのあとの知らせは前と同じ手順で確かめる。
    for (const [{ player, order }, ms] of [
      [early, 7 * HOUR],
      [late, DAY],
    ] as const) {
      t.at(ms);
      await t.core.reportOrder(player.userId, order.id, complaint);
      await t.core.runChecks();
      expect(await t.reportState({ player, order })).toBe('person');
    }
    expect(t.reviewed).toEqual([['set']]);
  });

  test('TC-210-15: 1回で動かせる数を超えた景品の知らせも、残りを続けて動かして答える', async () => {
    const t = await setup();
    await t.sellBig();
    t.at(DAY);
    const made = [];
    // 届いた順に動かすので、知らせの時刻をずらす。
    for (t.next.prize = 0; t.next.prize < 25; t.next.prize += 1) {
      t.at(DAY + t.next.prize);
      made.push(...(await t.report(1, 'gacha-big')));
    }
    t.lost.push('p25');
    t.state.page = 'v2';
    await t.core.runChecks();
    // ページが変わったので AI が見る。見た20個の分だけに答え、残りは続けて動かす。
    expect(t.reviewed).toHaveLength(1);
    expect(await t.reportState(made[0])).toBe('answered');
    expect(await t.reportState(made[24])).toBe('checking');
    t.at(DAY + 11 * MINUTE);
    await t.core.runChecks();
    expect(await t.refunded()).toEqual([made[24]?.order.id]);

    // 中身が同じままでも、20個を超える分は2回に分けて動かす。
    const again = await setup();
    await again.sellBig();
    again.at(DAY);
    const all = [];
    for (again.next.prize = 0; again.next.prize < 25; again.next.prize += 1) {
      again.at(DAY + again.next.prize);
      all.push(...(await again.report(1, 'gacha-big')));
    }
    await again.core.runChecks();
    expect(again.runs()).toBe(2);
    for (const one of all) expect(await again.reportState(one)).toBe('answered');
  }, 20_000);

  test('TC-210-16: AI が答えられない間は、ほかの知らせが届いても、品を動かし直さない', async () => {
    const t = await setup();
    await t.sell();
    await t.sell('potions');
    t.at(DAY);
    t.broken();
    t.state.refused.push('https://elsewhere.example/data.json');
    const plan = vi.spyOn(t.checks.reviewer, 'plan').mockRejectedValue(new Error('down'));
    const [made] = await t.report();
    await t.core.runChecks().catch(() => 0);
    const before = t.runsOf('stage2');
    expect(before).toBeGreaterThan(0);
    for (const minutes of [5, 15, 25]) {
      t.at(DAY + minutes * MINUTE);
      await t.report(1, 'potions');
      await t.core.runChecks().catch(() => 0);
    }
    expect(t.runsOf('stage2')).toBe(before);
    expect(plan.mock.calls.length).toBeGreaterThan(1);
    // 何度か試しても AI が答えなければ、人が見る。
    expect(await t.reportState(made)).toBe('person');
  });

  test('TC-210-17: 動いているが前と違う文が出る品は、AI のあと、人が3日の期限で見る', async () => {
    const t = await setup();
    let word = '森';
    const run = t.checks.runner.run.bind(t.checks.runner);
    const reword = (line: string) => (line === '使えます' ? `きょうは${word}のステージ` : line);
    t.checks.runner.run = async (request) =>
      (await run(request)).map((one) => ({
        ...one,
        moments: one.moments.map((moment) => ({ ...moment, lines: moment.lines.map(reword) })),
      }));
    await t.sell();
    word = '海';
    t.at(DAY);
    expect(await t.reportState(await t.reportOne())).toBe('answered');
    expect(t.reviewed).toHaveLength(1);

    word = '山';
    t.at(2 * DAY);
    expect(await t.reportState(await t.reportOne())).toBe('person');
    expect(t.reviewed).toHaveLength(1);
    t.at(4.9 * DAY);
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    t.at(5.1 * DAY);
    await t.core.runChecks();
    await expect(t.buyAs()).rejects.toMatchObject({ code: 'not_for_sale' });
  });

  test('TC-210-18: 待っている間に返金が済んだ購入には、使い方の返事を送らない', async () => {
    const t = await setup();
    await t.sell();
    t.at(2 * HOUR);
    const made = await t.reportOne();
    await t.refund(made.order.id, made.order.amount);
    await t.subjects();
    t.sent.length = 0;
    // 返金を頼んで、済むのを待っている分も同じ。
    const other = await t.reportOne();
    await t.core.requestRefund(other.order.id, by());
    t.at(6 * HOUR + MINUTE);
    await t.core.runChecks();
    expect(t.runs()).toBe(1);
    expect(await t.subjects()).not.toContain('「使えない」とのご連絡への回答');
  });

  test('TC-210-19: 動かしている間に商品の内容が変わったら、その結果では決めない', async () => {
    const t = await setup();
    await t.core.putCatalog(t.developer, t.game.id, grantsOf('a'));
    await t.sell('set');
    t.at(DAY);
    t.broken('set');
    const made = await t.reportOne('set');
    t.at(DAY + 11 * MINUTE);
    t.state.during = () => t.core.putCatalog(t.developer, t.game.id, grantsOf('b'));
    delete t.seen.set;
    await t.core.runChecks();
    expect(await t.stateOf('set')).toMatchObject({ state: 'passed' });
    expect(await t.reportState(made)).toBe('person');
    expect(await t.refunded()).toEqual([]);
  });

  test.each([
    ['品を増やした', { a: 1, b: 1 }],
    ['個数を変えた', { a: 2 }],
  ])('TC-210-21: 買ったあとで%s商品では、いまの中身が動いても、人が見る', async (_, grants) => {
    const t = await setup();
    const items = { a: { name: 'あ', consumable: true }, b: { name: 'い', consumable: true } };
    const catalogOf = (all: Record<string, number>) => ({
      items,
      products: { set: { name: '詰め合わせ', price: 100, grants: all } },
    });
    await t.core.putCatalog(t.developer, t.game.id, catalogOf({ a: 1 }));
    await t.sell('set');
    const old = await t.buyAs('set');
    t.at(7 * HOUR);
    await t.core.putCatalog(t.developer, t.game.id, catalogOf(grants));
    await t.sell('set');
    // いまの中身を買った人には、使い方を返す。
    expect(await t.reportState(await t.reportOne('set'))).toBe('answered');
    await t.core.reportOrder(old.player.userId, old.order.id, complaint);
    await t.core.runChecks();
    expect(await t.reportState(old)).toBe('person');
  });

  test('TC-210-22: 前は押せた要素が見つからないなら、止めずに、AI に手順を作り直させる', async () => {
    const t = await setup();
    await t.sell();
    t.at(DAY);
    t.broken();
    const run = t.checks.runner.run.bind(t.checks.runner);
    t.checks.runner.run = async (request) => {
      const traces = await run(request);
      return traces.map((one) => ({ ...one, missed: t.reviewed.length > 0 ? 0 : 1 }));
    };
    t.hints.length = 0;
    const plan = t.checks.reviewer.plan.bind(t.checks.reviewer);
    t.checks.reviewer.plan = (material) => {
      delete t.seen.stage2;
      return plan(material);
    };
    const made = await t.reportOne();
    expect(t.reviewed).toEqual([['stage2']]);
    expect(await t.reportState(made)).toBe('answered');
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
  });

  test('TC-210-23: 場所やキーで動かすゲームは、止める前に1回だけ、AI に手順を作り直させる', async () => {
    const t = await setup();
    const plan = t.checks.reviewer.plan.bind(t.checks.reviewer);
    t.checks.reviewer.plan = async (material) => {
      const { cost } = await plan(material);
      const use = [{ do: 'tap', x: 0.5, y: 0.5, times: 1 } as const];
      return { answer: material.products.map(({ id }) => ({ product: id, open: [], use })), cost };
    };
    await t.sell();
    t.at(DAY);
    t.broken();
    t.answers.stage2 = 'broken';
    const made = await t.reportOne();
    expect(t.reviewed).toEqual([]);
    t.at(DAY + 11 * MINUTE);
    await t.core.runChecks();
    expect(t.reviewed).toEqual([['stage2']]);
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
    expect(await t.refunded()).toEqual([made.order.id]);
  });

  test('TC-210-24: 止めた商品がまた動くようになれば、ページが同じでも、開発者が頼めば売り始める', async () => {
    const t = await setup();
    await t.sell();
    t.at(DAY);
    t.broken();
    await t.reportOne();
    t.at(DAY + 11 * MINUTE);
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
    // 頼まれるまでは、AI を使わない。
    await t.core.runChecks();
    expect(t.reviewed).toEqual([]);
    delete t.seen.stage2;
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    expect((await t.buyAs()).order.status).toBe('paid');
  });

  test('TC-210-25: 使えない景品で止めても、ほかの景品を受け取った人の分は、運営の一覧で「動かない」にしない', async () => {
    const t = await setup();
    await t.sellBig();
    t.at(DAY);
    const asked: Awaited<ReturnType<typeof t.reportOne>>[] = [];
    for (t.next.prize of [2, 24]) {
      const made = await t.reportOne('gacha-big');
      // 2人とも「まだ使えない」を押すと運営に回るので、書き替えて、人が見ているところにする。
      await t.db
        .update(schema.itemReports)
        .set({ status: 'person' })
        .where(eq(schema.itemReports.orderId, made.order.id));
      asked.push(made);
    }
    t.lost.push('p25');
    t.at(DAY + 7 * HOUR);
    await t.reportOne('gacha-big');
    t.at(DAY + 7 * HOUR + 11 * MINUTE);
    await t.core.runChecks();
    const verdictOf = async (made: (typeof asked)[number] | undefined) =>
      (
        await t.db.query.itemReports.findFirst({
          where: (row) => eq(row.orderId, made?.order.id ?? ''),
        })
      )?.verdict;
    expect(await verdictOf(asked[0])).toBe('works');
    expect(await verdictOf(asked[1])).toBe('broken');
  });

  test('TC-210-26: 手順に書いた要素が初めからなければ数え、押したあとで消えた分は数えない', async () => {
    const buttons =
      '<button id="here">あ</button><button id="once" onclick="this.remove()">い</button>';
    const body = new TextEncoder().encode(gameHtml({}) + buttons);
    const click = (target: string) => ({ do: 'click', target, times: 2 }) as const;
    const [trace] = await new PracticeRunner({ globalName: 'gameShop' }).run({
      ...{ url: 'https://dev.example/game/', sdkUrls: [SDK_URL] },
      trials: [
        {
          ...{ seed: 1, now: Date.now(), buys: null, owned: [], open: [click('#here')] },
          use: [click('#none'), click('#once')],
        },
      ],
      fetchFile: () => Promise.resolve({ body, contentType: 'text/html' }),
      openFile: () => Promise.resolve(null),
    });
    expect(trace?.missed).toBe(1);
  });

  const click = { do: 'click', target: '#game', times: 1 } as const;

  /** AI は、動かして見た景品の中に使えないものがあるときだけ、「動かない」と言う。 */
  const honest = (t: Awaited<ReturnType<typeof setup>>) => {
    const plan = t.checks.reviewer.plan.bind(t.checks.reviewer);
    t.reasons['gacha-big'] = 'prize_missing';
    t.checks.reviewer.plan = (material) => {
      const shown = material.products.flatMap(triedIds);
      t.answers['gacha-big'] = shown.some((id) => t.lost.includes(id)) ? 'broken' : 'works';
      return plan(material);
    };
  };
  const recheckBig = async (t: Awaited<ReturnType<typeof setup>>) => {
    await t.core.recheckProduct(t.developer, t.game.id, 'gacha-big');
    await t.core.runChecks();
    return (await t.stateOf('gacha-big'))?.state;
  };
  /** 25番目の景品が使えず、止めたガチャ。 */
  const withBadPrize = async () => {
    const t = await setup();
    await t.sellBig();
    t.at(DAY);
    t.lost.push('p25');
    t.next.prize = 24;
    await t.reportOne('gacha-big');
    t.at(DAY + 11 * MINUTE);
    await t.core.runChecks();
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'broken' });
    honest(t);
    return t;
  };

  test('TC-210-27: 使えない景品で止めたガチャは、その景品が使えるようになるまで、頼まれても売らない', async () => {
    const t = await withBadPrize();
    expect(await recheckBig(t)).toBe('broken');
    t.at(2 * DAY);
    t.state.page = 'v2';
    expect(await recheckBig(t)).toBe('broken');
    t.lost.length = 0;
    t.at(3 * DAY);
    expect(await recheckBig(t)).toBe('passed');

    // 一度に動かせる数より多くても、残りを続けて動かし、全部が使えれば売る。
    const bad = PRIZES.slice(0, 25);
    await t.db
      .update(schema.productChecks)
      .set({ status: 'stopped', reason: 'prize_missing', missing: bad, unproven: bad })
      .where(eq(schema.productChecks.productId, await t.productId('gacha-big')));
    t.at(4 * DAY);
    t.state.page = 'v3';
    expect(await recheckBig(t)).toBe('passed');
  });

  test('TC-210-39: 景品の多いガチャは、残りの景品も全部動かしてから売り始める。AI は1回しか使わない', async () => {
    const t = await setup();
    t.lost.push('p25');
    honest(t);
    await t.putBig();
    await t.tryOut('gacha-big');
    await t.core.runChecks();
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'waiting' });
    await expect(t.buyAs('gacha-big')).rejects.toMatchObject({ code: 'not_for_sale' });
    t.at(11 * MINUTE);
    await t.core.runChecks();
    expect(await t.stateOf('gacha-big')).toMatchObject({
      ...{ state: 'broken', reason: 'prize_missing', item: '品p25' },
    });
    expect(t.reviewed).toHaveLength(1);
    t.lost.length = 0;
    expect(await recheckBig(t)).toBe('passed');
    expect(t.reviewed).toHaveLength(2);
  });

  test('TC-210-40: 残りの景品で使えるか言い切れなければ、売らずに人が見る', async () => {
    const t = await setup();
    await t.putBig();
    await t.tryOut('gacha-big');
    const run = t.checks.runner.run.bind(t.checks.runner);
    t.checks.runner.run = async (request) => {
      const traces = await run(request);
      if (
        !request.trials.some(({ owned, buys }) =>
          [...owned, ...(buys?.gives ?? [])].some(({ id }) => id === 'p25'),
        )
      )
        return traces;
      return traces.map((one) => ({ ...one, called: [] }));
    };
    await t.core.runChecks();
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'review' });
    const [todo] = await t.todos();
    expect(todo).toMatchObject({ kind: 'check', cause: 'prizes_left' });
    expect(todo?.kind === 'check' && todo.prizes).toBe('品p21、品p22、品p23、ほか7個');
    await t.core.decideCheck(await t.productId('gacha-big'), true, by());
    expect((await t.buyAs('gacha-big')).order.status).toBe('paid');
  });

  /** 運営の一覧に出ている、使えなかった景品と、まだ確かめていない景品。 */
  const prizesShown = async (t: Awaited<ReturnType<typeof setup>>) =>
    (await t.todos()).map((todo) => (todo.kind === 'check' ? [todo.prizes, todo.unseen] : null));
  const askPerson = async (
    t: Awaited<ReturnType<typeof setup>>,
    reviewCause = 'developer_objects',
    key = 'gacha-big',
  ) =>
    t.db
      .update(schema.productChecks)
      .set({ reviewSince: new Date(), reviewCause })
      .where(eq(schema.productChecks.productId, await t.productId(key)));
  const ALL = '品p01、品p02、品p03、ほか27個';

  test('TC-250-01: 自動で決められないガチャは、まだ使えると確かめていない景品を、運営の一覧に出す', async () => {
    const t = await setup();
    t.answers['gacha-big'] = 'unsure';
    await t.putBig();
    await t.tryOut('gacha-big');
    await t.core.runChecks();
    await t.core.setCheckHint(t.developer, t.game.id, 'gacha-big', '「回す」を押すと出ます');
    await t.core.runChecks();
    expect(await prizesShown(t)).toEqual([['', ALL]]);
    await t.core.decideCheck(await t.productId('gacha-big'), true, by());
    expect(await prizesShown(t)).toEqual([]);
  });

  test('TC-250-02: 使えると確かめた景品は、ページか商品が変わるまで、運営の一覧に出さない', async () => {
    const t = await setup();
    await t.sellBig();
    await askPerson(t);
    expect(await prizesShown(t)).toEqual([['', '']]);
    await t.putBig('新しい名前のガチャ');
    expect(await prizesShown(t)).toEqual([['', ALL]]);
    await t.putBig();
    expect(await prizesShown(t)).toEqual([['', '']]);
    await t.core.decideCheck(await t.productId('gacha-big'), true, by());

    t.at(DAY);
    t.state.page = 'v2';
    t.answers['gacha-big'] = 'unsure';
    await t.core.watchPages();
    await t.core.runChecks();
    expect(await prizesShown(t)).toEqual([['', ALL]]);
  });

  test('TC-250-03: 使えなかった景品の名前は、まだ確かめていない景品と分けて出す', async () => {
    const t = await setup();
    t.lost.push('p15');
    honest(t);
    await t.putBig();
    await t.tryOut('gacha-big');
    await t.core.runChecks();
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'broken' });
    await askPerson(t);
    expect(await prizesShown(t)).toEqual([['品p15', '品p21、品p22、品p23、ほか7個']]);
  });

  const LEFT = '品p21、品p22、品p23、ほか7個';
  const objected = async (t: Awaited<ReturnType<typeof setup>>) => {
    await t.core.objectToCheck(t.developer, t.game.id, 'gacha-big');
    return prizesShown(t);
  };
  /** p15 だけが使えず、売る前に止まったガチャ。 */
  const withoutOne = async (reason: 'prize_missing' | 'no_effect' = 'prize_missing') => {
    const t = await setup();
    t.lost.push('p15');
    honest(t);
    t.reasons['gacha-big'] = reason;
    await t.putBig();
    await t.tryOut('gacha-big');
    await t.core.runChecks();
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'broken', reason });
    return t;
  };

  test('TC-250-05: 人が止めたガチャでは、自動で決められなかった景品を、確かめたことにしない', async () => {
    const t = await setup();
    t.answers['gacha-big'] = 'unsure';
    await t.putBig();
    await t.tryOut('gacha-big');
    await t.core.runChecks();
    await t.core.setCheckHint(t.developer, t.game.id, 'gacha-big', '「回す」を押すと出ます');
    await t.core.runChecks();
    const note = { because: 'prize_missing' as const, advice: '' };
    await t.core.decideCheck(await t.productId('gacha-big'), false, by(), { note });
    expect(await objected(t)).toEqual([['', ALL]]);
  });

  test('TC-250-06: 止めたあとに動かして使えなかった景品も、まだ確かめていない景品に出す', async () => {
    const t = await setup();
    await t.sellBig();
    t.at(DAY);
    t.lost.push('p25', 'p02');
    const buy = (prize: number) => {
      t.next.prize = prize;
      return t.buyAs('gacha-big');
    };
    const [first, second] = [await buy(24), await buy(1)];
    const send = async ({ player, order }: typeof first) => {
      await t.core.reportOrder(player.userId, order.id, complaint);
      await t.core.runChecks();
    };
    await send(first);
    t.at(DAY + 11 * MINUTE);
    await t.core.runChecks();
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'broken', item: '品p25' });
    await send(second);
    expect(await objected(t)).toEqual([['品p25', '品p02']]);
  });

  test('TC-250-07: 変わったページを人が通しても、自動で確かめたことにはしない', async () => {
    const t = await setup();
    await t.sellBig();
    t.at(DAY);
    t.state.page = 'v2';
    t.answers['gacha-big'] = 'unsure';
    await t.core.watchPages();
    await t.core.runChecks();
    await t.core.decideCheck(await t.productId('gacha-big'), true, by());
    await askPerson(t);
    expect(await prizesShown(t)).toEqual([['', ALL]]);
  });

  test('TC-250-08: 使えない景品が見つかったとき、一緒に確かめた景品は、どの理由でも出さない', async () => {
    expect(await objected(await withoutOne('no_effect'))).toEqual([['品p15', LEFT]]);

    const t = await withoutOne();
    await t.core.objectToCheck(t.developer, t.game.id, 'gacha-big');
    await t.core.decideCheck(await t.productId('gacha-big'), true, by());
    t.at(DAY);
    t.state.page = 'v2';
    await t.core.watchPages();
    await t.core.runChecks();
    expect(await t.todos()).toMatchObject([{ cause: 'passed_by_person' }]);
    expect(await prizesShown(t)).toEqual([['品p15', LEFT]]);
  });

  test('TC-250-09: 名前が同じ景品でも、まだ動かしていないほうは出す', async () => {
    const t = await setup();
    t.lost.push('p15');
    honest(t);
    await t.core.putCatalog(t.developer, t.game.id, {
      items: Object.fromEntries(
        PRIZES.map((id, index) => [id, { name: index === 0 || index > 19 ? 'はずれ' : `品${id}` }]),
      ),
      products: {
        'gacha-big': {
          ...{ name: '30種類のガチャ', prices: { 1: 100 } },
          odds: Object.fromEntries(PRIZES.map((id, index) => [id, index < 10 ? 3.4 : 3.3])),
        },
      },
    });
    await t.tryOut('gacha-big');
    await t.core.runChecks();
    expect(await objected(t)).toEqual([['品p15', 'はずれ、はずれ、はずれ、ほか7個']]);
  });

  test('TC-250-04: 売れない品かどうかを見るときと、ガチャでない商品には、まだ確かめていない景品を出さない', async () => {
    const t = await setup();
    await t.putBig('30種類のガチャ', { withStage: true });
    await t.tryOut('gacha-big', 'stage2');
    t.forbidden['gacha-big'] = 'cashable';
    t.answers.stage2 = 'unsure';
    await t.core.runChecks();
    await askPerson(t, 'not_sure', 'stage2');
    expect(await prizesShown(t)).toEqual([
      ['', ''],
      ['', ''],
    ]);
    await t.core.decideCheck(await t.productId('gacha-big'), false, by());
    await askPerson(t);
    expect(await prizesShown(t)).toEqual([
      ['', ''],
      ['', ''],
    ]);
  });

  test('TC-210-41: 売っているガチャのページが変わったら、売りながら残りの景品も動かし、使えなければ止める', async () => {
    const t = await setup();
    await t.sellBig();
    t.at(DAY);
    t.state.page = 'v2';
    t.lost.push('p25');
    await t.core.watchPages();
    await t.core.runChecks();
    expect(t.reviewed).toHaveLength(1);
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'passed' });
    t.at(DAY + 11 * MINUTE);
    await t.core.runChecks();
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'broken', item: '品p25' });
    expect(t.reviewed).toHaveLength(1);
  });

  test('TC-210-42: 残りを動かす途中で止まっても、次の見回りで続きから動かす', async () => {
    const t = await setup();
    await t.putBig();
    await t.tryOut('gacha-big');
    // 動かす仕組みが、25番目の景品を動かす回だけ落ちる。
    const run = t.checks.runner.run.bind(t.checks.runner);
    let isDown = true;
    t.checks.runner.run = (request) =>
      isDown && request.trials.some(({ owned }) => owned.some(({ id }) => id === 'p25'))
        ? Promise.reject(new Error('crashed'))
        : run(request);
    await t.core.runChecks().catch(() => 0);
    await t.db.update(schema.gameChecks).set({ status: 'done' });
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'waiting' });
    isDown = false;
    t.at(DAY);
    await t.core.watchPages();
    await t.core.runChecks();
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'passed' });
    expect(t.reviewed).toHaveLength(1);
  });

  test('TC-210-43: 残りを動かしている間に届いた知らせには、その景品を動かしてから答える', async () => {
    const t = await setup();
    await t.sellBig();
    t.next.prize = 24;
    const old = await t.buyAs('gacha-big');
    t.at(DAY);
    t.lost.push('p02');
    t.next.prize = 1;
    await t.reportOne('gacha-big');
    t.at(DAY + 11 * MINUTE);
    await t.core.runChecks();
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'broken' });
    t.lost.length = 0;
    t.at(2 * DAY);
    // AI が先頭の20個を見終え、残りを動かし始めたところで届く。
    const run = t.checks.runner.run.bind(t.checks.runner);
    const states: unknown[] = [];
    t.checks.runner.run = async (request) => {
      if (
        states.length === 0 &&
        request.trials.some(({ owned }) => owned.some(({ id }) => id === 'p25'))
      ) {
        states.push((await t.stateOf('gacha-big'))?.state);
        await t.core.reportOrder(old.player.userId, old.order.id, complaint);
        // 知らせが頼んだ仕事は、売り始める前に済んでしまったことにする。
        await t.db
          .update(schema.gameChecks)
          .set({ status: 'done' })
          .where(eq(schema.gameChecks.status, 'waiting'));
      }
      return run(request);
    };
    expect(await recheckBig(t)).toBe('passed');
    expect(states).toEqual(['waiting']);
    expect(await t.reportState(old)).toBe('answered');
  });

  /** 品 id を持たせて動かす回か。 */
  const isFor =
    (id: string) =>
    ({ trials }: RunRequest) =>
      trials.some(({ owned }) => owned.some((one) => one.id === id));

  test('TC-210-44: 1つの景品で動かす仕組みが落ち続けても、ほかの商品の確認は続け、その商品は人が見る', async () => {
    const t = await setup();
    const others = PRIZES.slice(0, 21).map((id) => id.replace('p', 'q'));
    const oddsOf = (ids: string[], share: number) => ({
      ...Object.fromEntries(ids.map((id) => [id, share])),
      [ids[0] ?? '']: Math.round((100 - share * (ids.length - 1)) * 10) / 10,
    });
    await t.core.putCatalog(t.developer, t.game.id, {
      items: Object.fromEntries([...PRIZES, ...others].map((id) => [id, { name: `品${id}` }])),
      products: {
        'gacha-big': { name: '30種類', prices: { 1: 100 }, odds: oddsOf(PRIZES, 3.3) },
        'gacha-other': { name: '21種類', prices: { 1: 100 }, odds: oddsOf(others, 4.7) },
      },
    });
    await t.tryOut('gacha-big', 'gacha-other');
    const run = t.checks.runner.run.bind(t.checks.runner);
    t.checks.runner.run = (request) =>
      isFor('p25')(request) ? Promise.reject(new Error('crashed')) : run(request);
    // もう片方も1回外れて、次は2つを一度に動かす。
    t.lost.push('q21');
    // 落ちたことは、記録に残るように投げる。
    await expect(t.core.runChecks()).rejects.toThrow();
    expect(await t.stateOf('gacha-other')).toMatchObject({ state: 'waiting' });
    t.lost.length = 0;
    t.at(11 * MINUTE);
    await expect(t.core.runChecks()).rejects.toThrow();
    expect(await t.stateOf('gacha-other')).toMatchObject({ state: 'passed' });
    for (const minutes of [22, 33]) {
      t.at(minutes * MINUTE);
      await t.core.runChecks().catch(() => 0);
    }
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'review' });
    expect(await t.todos()).toMatchObject([{ kind: 'check', cause: 'check_failed' }]);
    expect(t.alerts).toEqual([]);
  });

  test('TC-210-45: 場所を押すゲームの残りの景品が使えなければ、止める前に、その景品を AI に見せる', async () => {
    const t = await setup();
    playWith(t, { use: [tap] });
    honest(t);
    await t.sellBig();
    t.at(DAY);
    t.state.page = 'v2';
    t.lost.push('p25');
    await t.core.watchPages();
    await t.core.runChecks();
    t.at(DAY + 11 * MINUTE);
    const plan = t.checks.reviewer.plan.bind(t.checks.reviewer);
    const shown: string[][] = [];
    t.checks.reviewer.plan = (material) => {
      shown.push(material.products.flatMap(triedIds));
      // 手順を作り直せば使える。
      t.lost.length = 0;
      return plan(material);
    };
    await t.core.runChecks();
    expect(shown).toHaveLength(1);
    expect(shown[0]?.[0]).toBe('p25');
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'passed', until: null });
  });

  test('TC-210-47: AI が手順を作り直すたびに別の景品が外れるなら、同じ景品は1回だけ見せて、人が見る', async () => {
    const t = await setup({ perDay: 50 });
    playWith(t, { use: [tap] });
    await t.sellBig();
    t.at(DAY);
    t.state.page = 'v2';
    t.lost.push('p25');
    const plan = t.checks.reviewer.plan.bind(t.checks.reviewer);
    let shown = 0;
    t.checks.reviewer.plan = (material) => {
      shown += 1;
      // 見せるたびに、25番目と26番目のどちらかだけが使える手順になる。
      if (shown > 1) t.lost.splice(0, 1, shown % 2 === 0 ? 'p26' : 'p25');
      return plan(material);
    };
    await t.core.watchPages();
    for (let minutes = 0; minutes <= 120; minutes += 11) {
      t.at(DAY + minutes * MINUTE);
      await t.core.runChecks();
    }
    expect(shown).toBe(3);
    expect(await t.todos()).toMatchObject([{ kind: 'check', cause: 'prizes_left' }]);
    expect(t.alerts).toMatchObject([{ kind: 'check_urgent' }]);
    expect(await t.refunded()).toEqual([]);
  });

  test('TC-210-48: 場所を押すゲームでは、景品ごとに AI に見せてから返金を決める', async () => {
    const t = await setup();
    playWith(t, { use: [tap] });
    await t.sellBig();
    t.at(DAY);
    t.state.page = 'v2';
    t.next.prize = 0;
    await t.reportOne('gacha-big');
    expect(t.reviewed).toHaveLength(1);
    t.lost.push('p25');
    t.next.prize = 24;
    t.at(DAY + 7 * HOUR);
    const made = await t.reportOne('gacha-big');
    t.at(DAY + 7 * HOUR + 11 * MINUTE);
    await t.core.runChecks();
    expect(await t.reportState(made)).toBe('person');
    expect(await t.refunded()).toEqual([]);
  });

  test('TC-210-49: AI の確認を待つ景品の知らせは、人が見る', async () => {
    const t = await setup();
    playWith(t, { use: [tap] });
    await t.sellBig();
    t.at(DAY);
    t.state.page = 'v2';
    t.lost.push('p25');
    // ページの変化を見たところで、1日の回数を使い切ったことにする。
    for (const minutes of [0, 11]) {
      t.at(DAY + minutes * MINUTE);
      await t.core.watchPages();
      await t.core.runChecks();
      t.checks.perDay = 0;
    }
    t.next.prize = 24;
    t.at(DAY + 7 * HOUR);
    const made = await t.reportOne('gacha-big');
    t.at(DAY + 7 * HOUR + 11 * MINUTE);
    await t.core.runChecks();
    expect(t.reviewed).toHaveLength(1);
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'passed' });
    expect(await t.reportState(made)).toBe('person');
    expect(await t.refunded()).toEqual([]);
  });

  test('TC-210-50: 作り直した手順で確かめていない景品の知らせは、人が見る', async () => {
    const t = await setup({ perDay: 50 });
    playWith(t, { use: [tap] });
    await t.sellBig();
    t.next.prize = 24;
    const made = await t.buyAs('gacha-big');
    t.at(DAY);
    t.state.page = 'v2';
    t.lost.push('p25');
    const plan = t.checks.reviewer.plan.bind(t.checks.reviewer);
    let shown = 0;
    let isSent = false;
    t.checks.reviewer.plan = (material) => {
      shown += 1;
      // 2回目の手順では26番目、3回目からは25番目が使えない。
      if (shown > 1) t.lost.splice(0, 1, shown === 2 ? 'p26' : 'p25');
      return plan(material);
    };
    await t.core.watchPages();
    for (let minutes = 0; minutes <= 120; minutes += 11) {
      t.at(DAY + minutes * MINUTE);
      await t.core.runChecks();
      // 作り直した手順で、25番目がまだ1回しか外れていないとき。
      if (shown === 3 && !isSent) {
        isSent = true;
        await t.core.reportOrder(made.player.userId, made.order.id, complaint);
      }
    }
    expect(await t.reportState(made)).toBe('person');
    expect(await t.refunded()).toEqual([]);
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'passed' });
  });

  test('TC-210-51: 売り始めるのを待つガチャを人が見ることになっても、届いている知らせには答える', async () => {
    const t = await setup();
    await t.sellBig();
    t.next.prize = 0;
    const old = await t.buyAs('gacha-big');
    t.at(DAY);
    t.lost.push('p02');
    t.next.prize = 1;
    await t.reportOne('gacha-big');
    t.at(DAY + 11 * MINUTE);
    await t.core.runChecks();
    t.lost.length = 0;
    t.at(2 * DAY);
    const run = t.checks.runner.run.bind(t.checks.runner);
    let isSent = false;
    t.checks.runner.run = async (request) => {
      if (!isFor('p25')(request)) return run(request);
      if (!isSent) {
        isSent = true;
        await t.core.reportOrder(old.player.userId, old.order.id, complaint);
        await t.db
          .update(schema.gameChecks)
          .set({ status: 'done' })
          .where(eq(schema.gameChecks.status, 'waiting'));
      }
      throw new Error('crashed');
    };
    await recheckBig(t).catch(() => 0);
    for (const minutes of [11, 22, 33, 44]) {
      t.at(2 * DAY + minutes * MINUTE);
      await t.core.runChecks().catch(() => 0);
    }
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'review' });
    expect(await t.reportState(old)).toBe('person');
  });

  test('TC-210-52: AI に見せることにした景品は、いまの手順でもう一度動くまで、確かめていないものとして扱う', () => {
    const at = new Date().toISOString();
    const runs = giveUp({ p25: { at }, p26: { at } }, ['p25'], new Date(), 'hash');
    expect(runs['p25']).toMatchObject({ askedOn: 'hash', missed: { why: 'not_sure' } });
    expect(runs['p25']?.at).toBeUndefined();
    expect(runs['p26']).toEqual({ at });
  });

  test('TC-210-46: 知らせに答えるのを待つ間も、残りの景品を動かし続ける', async () => {
    const t = await setup();
    await t.sellBig();
    t.at(DAY);
    t.state.page = 'v2';
    const run = t.checks.runner.run.bind(t.checks.runner);
    let isReported = false;
    t.checks.runner.run = async (request) => {
      if (!isReported) {
        isReported = true;
        t.next.prize = 24;
        await t.report(1, 'gacha-big');
      }
      return run(request);
    };
    await t.core.watchPages();
    await t.core.runChecks();
    const productId = await t.productId('gacha-big');
    const watch = await t.db.query.fileWatches.findFirst({
      where: eq(schema.fileWatches.productId, productId),
    });
    expect(Object.keys(watch?.runs ?? {})).toHaveLength(30);
  });

  test('TC-210-32: ほかのわけで止めたり、起動できなかったりしても、使えない景品を忘れない', async () => {
    const held = await withBadPrize();
    held.state.page = '宝石は現金と交換できます';
    await recheckBig(held);
    expect(await held.stateOf('gacha-big')).toMatchObject({ reason: 'cashable', inReview: true });
    await held.core.decideCheck(await held.productId('gacha-big'), true, by());
    await held.core.runChecks();
    expect(await held.stateOf('gacha-big')).toMatchObject({ state: 'broken' });

    const failed = await withBadPrize();
    const run = failed.checks.runner.run.bind(failed.checks.runner);
    failed.checks.runner.run = async (request) =>
      (await run(request)).map((one) => ({
        ...one,
        errors: ['Error: x is not defined'],
        moments: [{ lines: [], cells: [] }],
      }));
    failed.state.page = 'v2';
    expect(await recheckBig(failed)).toBe('broken');
    failed.checks.runner.run = run;
    failed.state.page = 'v3';
    failed.at(2 * DAY);
    expect(await recheckBig(failed)).toBe('broken');
  });

  test('TC-210-33: 動かしていない景品は、前に使えなかったことを理由に返金しない', async () => {
    const t = await withBadPrize();
    const bad = PRIZES.slice(0, 25);
    await t.db
      .update(schema.productChecks)
      .set({ missing: bad, unproven: bad })
      .where(eq(schema.productChecks.productId, await t.productId('gacha-big')));
    t.lost.splice(0, 1, 'p01');
    t.state.page = 'v2';
    t.at(2 * DAY);
    expect(await recheckBig(t)).toBe('broken');
    const row = await t.db.query.productChecks.findFirst({
      where: eq(schema.productChecks.productId, await t.productId('gacha-big')),
    });
    expect(row?.missing).toEqual(['p01']);
    expect(row?.unproven).toEqual(['p01', 'p21', 'p22', 'p23', 'p24', 'p25']);
  });

  test('TC-210-34: 止めたガチャのページが変わったあと、場所を押す前の手順で使えなくても、返金せずに人が見る', async () => {
    const t = await setup();
    playWith(t, { use: [tap] });
    await t.sellBig();
    const buyers = [];
    for (t.next.prize of [2, 6]) buyers.push(await t.buyAs('gacha-big'));
    honest(t);
    t.at(DAY);
    t.state.page = 'v2';
    t.lost.push('p03');
    expect(await recheckBig(t)).toBe('broken');
    t.seen['gacha-big'] = false;
    const [, other] = buyers;
    if (!other) throw new Error('nothing was bought');
    await t.core.reportOrder(other.player.userId, other.order.id, complaint);
    await t.core.runChecks();
    t.at(DAY + 11 * MINUTE);
    await t.core.runChecks();
    expect(await t.reportState(other)).toBe('person');
    expect(await t.refunded()).toEqual([]);
  });

  test('TC-210-35: 画面が動き続けるゲームで、使えないと言い切れなかった景品も、使えると確かめるまで売らない', async () => {
    const t = await setup();
    let moved = 0;
    const run = t.checks.runner.run.bind(t.checks.runner);
    t.checks.runner.run = async (request) =>
      (await run(request)).map((one) => ({
        ...one,
        moments: one.moments.map(({ lines }) => ({
          lines,
          cells: Array.from({ length: 10 }, () => (moved += 1)),
        })),
      }));
    await t.sellBig();
    honest(t);
    t.at(DAY);
    t.lost.push('p25');
    t.next.prize = 24;
    await t.reportOne('gacha-big');
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'broken', item: '品p25' });
    expect(await recheckBig(t)).toBe('broken');
    t.lost.length = 0;
    expect(await recheckBig(t)).toBe('passed');
  });

  /** 剣だけが有料のファイルを読む、20種類を超えるガチャ。剣のファイルも、もう見張っている。 */
  const withSword = async ({
    more = [],
    dead = [],
    moving = false,
  }: {
    /** 剣のほかに、1回では動かせない分。 */
    more?: string[];
    /** 売り始めて2時間たつと、持っていても何も変わらなくなる品。 */
    dead?: string[];
    moving?: boolean;
  } = {}) => {
    const html = asyncShow(`
      const isOld = Date.now() > ${Date.now() + 2 * HOUR};
      const hidden = ['sword', ...(isOld ? ${JSON.stringify(dead)} : [])];
      const ids = items.map(({ id }) => id).filter((id) => !hidden.includes(id));
      const file = items.some(({ id }) => id === 'sword')
        ? await gameShop.open('data/sword.json.lock').catch(() => null)
        : null;
      if (file) ids.push((await file.json()).title);
      text('arms', ids.length ? ids.join('と') + 'が使えます' : 'なし');
      text('stage', items.some(({ id }) => id === 'stage2') ? 'ステージ2で遊べます' : 'ステージ1だけ');`);
    const runner = new PracticeRunner({ globalName: 'gameShop' });
    let moved = 0;
    const run = runner.run.bind(runner);
    if (moving) {
      runner.run = async (request) =>
        (await run(request)).map((one) => ({
          ...one,
          moments: one.moments.map(({ lines }) => ({
            lines,
            cells: Array.from({ length: 10 }, () => (moved += 1)),
          })),
        }));
    }
    const plain = [...PRIZES.slice(0, 20), ...more];
    const share = Math.floor(900 / plain.length) / 10;
    /** 次に引く品。 */
    const next = { isSword: true };
    // 品は ID の順に並ぶ。剣は93%のところに、more はそのあとにある。
    const random = () => (next.isSword ? 93_000 : 99_999);
    const t = await realGame('locked', { html, rules: { runWaits, runner }, options: { random } });
    const sword = t.at('data/sword.json.lock');
    const body = await t.make('{"title":"剣"}', 'sword');
    t.files.set(sword, body);
    await t.core.putCatalog(t.developer, t.game.id, {
      items: Object.fromEntries([...plain, 'sword'].map((id) => [id, { name: `品${id}` }])),
      products: {
        gacha: {
          ...{ name: '種類の多いガチャ', prices: { 1: 100 } },
          odds: {
            ...Object.fromEntries(plain.map((id) => [id, share])),
            sword: Math.round((100 - share * plain.length) * 10) / 10,
          },
        },
      },
    });
    const stateAt = (ms: number, work: () => Promise<unknown>) =>
      t.after(ms, async () => {
        await work();
        await t.core.runChecks();
        return (await t.stateOf('gacha'))?.state;
      });
    const askAgain = () => t.core.recheckProduct(t.developer, t.game.id, 'gacha');
    const look = () => t.core.watchPages({ restMs: 0 });
    expect(await stateAt(MINUTE, () => t.tryOut('gacha'))).toBe('passed');
    // 知らせとページの変更が重なると、21番目からの景品も動かして、読むファイルを見張り始める。
    t.files.set(t.at(''), `${html}<!-- v2 -->`);
    expect(await stateAt(HOUR, () => t.report(1, 'gacha'))).toBe('passed');
    return { ...t, next, sword, body, stateAt, askAgain, look };
  };

  test('TC-210-36: ファイルがないために止めたガチャも、その景品が使えるようになるまで、頼まれても売らない', async () => {
    const t = await withSword();
    t.files.delete(t.sword);
    await t.stateAt(DAY, async () => {
      await t.look();
      await t.report(1, 'gacha');
    });
    expect(await t.stateAt(DAY + 11 * MINUTE, t.look)).toBe('broken');
    expect((await t.stateOf('gacha'))?.reason).toBe('files_missing');
    expect(await t.stateAt(DAY + HOUR, t.askAgain)).toBe('broken');
    expect(await t.stateAt(2 * DAY, t.askAgain)).toBe('broken');
    t.files.set(t.sword, t.body);
    expect(await t.stateAt(3 * DAY, t.look)).toBe('passed');
  });

  test('TC-210-37: ファイルが戻っても、別のわけで使えない景品があれば売らない。売上を待たせるのはやめる', async () => {
    const t = await withSword({ more: ['z99'], dead: ['z99'] });
    t.files.delete(t.sword);
    t.next.isSword = false;
    await t.stateAt(DAY, async () => {
      await t.look();
      await t.report(1, 'gacha');
    });
    expect(await t.stateAt(DAY + 11 * MINUTE, t.look)).toBe('broken');
    expect((await t.stateOf('gacha'))?.reason).toBe('files_missing');
    t.files.set(t.sword, t.body);
    expect(await t.stateAt(2 * DAY, t.look)).toBe('broken');
    expect((await t.stateOf('gacha'))?.reason).toBe('prize_missing');
    const watches = await t.db.query.fileWatches.findMany();
    expect(watches.filter(({ stoppedAt }) => stoppedAt)).toEqual([]);
  });

  test('TC-210-38: 画面が動き続けるゲームで、ファイルの中身が悪くて止めた景品も、使えると確かめるまで売らない', async () => {
    const t = await withSword({ moving: true });
    t.files.set(t.sword, await t.make('壊れたファイル', 'sword'));
    await t.stateAt(DAY, async () => {
      await t.look();
      await t.report(1, 'gacha');
    });
    expect(await t.stateAt(DAY + 11 * MINUTE, t.look)).toBe('broken');
    expect(await t.stateAt(2 * DAY, t.askAgain)).toBe('broken');
    t.files.set(t.sword, t.body);
    expect(await t.stateAt(3 * DAY, t.askAgain)).toBe('passed');
  });

  test.each([
    ['買う前に場所を押す', { open: [tap] }, 'v1'],
    ['絵の上のボタンを押す', { use: [click] }, 'v1<canvas id="game"></canvas>'],
  ])(
    'TC-210-28: %sゲームも、止める前に1回だけ、AI に手順を作り直させる',
    async (_, steps, page) => {
      const t = await setup();
      playWith(t, steps);
      t.state.page = page;
      await t.sell();
      t.at(DAY);
      t.broken();
      await t.reportOne();
      t.at(DAY + 11 * MINUTE);
      delete t.answers.stage2;
      const again = t.checks.reviewer.plan.bind(t.checks.reviewer);
      t.checks.reviewer.plan = (material) => {
        delete t.seen.stage2;
        return again(material);
      };
      await t.core.runChecks();
      expect(t.reviewed).toEqual([['stage2']]);
      expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    },
  );

  test('TC-210-29: AI が見て止めた商品も、また動くようになれば、開発者が頼めば売り始める', async () => {
    const t = await setup();
    await t.sell();
    t.at(DAY);
    t.broken();
    t.answers.stage2 = 'broken';
    const run = t.checks.runner.run.bind(t.checks.runner);
    t.checks.runner.run = async (request) => {
      const traces = await run(request);
      return traces.map((one) => ({ ...one, missed: t.reviewed.length > 0 ? 0 : 1 }));
    };
    await t.reportOne();
    expect(t.reviewed).toEqual([['stage2']]);
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
    delete t.seen.stage2;
    delete t.answers.stage2;
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });

    // 人が見ている間は、頼まれても、AI で決めない。
    t.reviewed.length = 0;
    const underReview = { reviewSince: new Date(), reviewCause: 'not_sure' };
    await t.db
      .update(schema.productChecks)
      .set({ status: 'stopped', reason: 'no_effect', ...underReview, missing: ['stage2'] })
      .where(eq(schema.productChecks.productId, await t.productId()));
    await t.db
      .update(schema.fileWatches)
      .set({ runs: { stage2: { brokenAt: new Date().toISOString() } } })
      .where(eq(schema.fileWatches.productId, await t.productId()));
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(t.reviewed).toEqual([]);
  });

  test('TC-210-30: 2回使えなかったのに AI に見せられない日は、次の日を待たずに、1日の期限で人に回す', async () => {
    // 1日の回数を数えるので、途中で日付が変わらないように、昼から始める。
    const noon = dayStart(new Date(), 1).getTime() + 12 * HOUR;
    vi.useFakeTimers({ toFake: ['Date'], now: noon });
    const t = await setup({ perDay: 1 });
    playWith(t, { use: [tap] });
    await t.sell();
    t.at(MINUTE);
    t.broken();
    await t.db.update(schema.fileWatches).set({ runs: {} });
    const made = await t.reportOne();
    t.at(12 * MINUTE);
    await t.core.runChecks();
    expect(t.reviewed).toEqual([]);
    expect(await t.reportState(made)).toBe('person');
    const until = new Date(Date.now() + DAY).toISOString();
    expect(t.alerts).toMatchObject([{ kind: 'check_urgent', until }]);
  });

  test('TC-210-31: 前の中身を買った人の知らせでは、動くと確かめた商品に期限を付けない', async () => {
    const t = await setup();
    await t.core.putCatalog(t.developer, t.game.id, grantsOf('a'));
    await t.sell('set');
    const olds = [await t.buyAs('set'), await t.buyAs('set')];
    t.at(7 * HOUR);
    await t.core.putCatalog(t.developer, t.game.id, grantsOf('b'));
    for (const [index, old] of olds.entries()) {
      t.at(7 * HOUR + index * DAY);
      await t.core.reportOrder(old.player.userId, old.order.id, complaint);
      await t.core.runChecks();
      expect(await t.reportState(old)).toBe('person');
    }
    expect(t.alerts).toEqual([]);
    t.at(5 * DAY);
    await t.core.runChecks();
    expect(await t.stateOf('set')).toMatchObject({ state: 'passed' });
    expect((await t.todos()).map(({ kind }) => kind)).toContain('report');
  });

  test('TC-210-20: 中身が変わる前の「まだ使えない」は、いまの中身の人数に入れない', async () => {
    const t = await setup();
    await t.sell();
    const again = async () => {
      const { player, order } = await t.reportOne();
      await t.core.reportAgain(player.userId, order.id);
    };
    await again();
    t.at(DAY);
    t.state.page = 'v2';
    await t.core.watchPages();
    await t.core.runChecks();
    await again();
    expect(t.alerts).toEqual([]);
    await again();
    expect(t.alerts).toMatchObject([{ kind: 'check_urgent' }]);
  });
});

/** 止めて返金する前に見本のゲームを動かし、こちらの故障と見分ける。 */
import { eq } from 'drizzle-orm';
import { SAMPLE_URL, trySample, type RunRequest } from '@game-api/checks';
import { PracticeRunner } from '@game-api/checks/practice';
import { schema } from '@game-api/db';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { defaultRunWaits } from '../packages/core/src/report-runs.ts';
import { DAY, HOUR, MINUTE, setup as fileGame } from './support/file-watch.ts';
import { setup } from './support/timed-game.ts';

afterEach(() => void vi.useRealTimers());

type Set = Awaited<ReturnType<typeof setup>>;

describe('見本のゲーム', { timeout: 60_000 }, () => {
  test('TC-227-01: 品が渡れば動き、渡らないか、動かす途中で落ちれば動かない', async () => {
    const urls = ['https://hub.example/sdk.js'];
    const good = new PracticeRunner({ globalName: 'gameShop' });
    expect(await trySample(good, urls)).toBe(true);
    // 品を持たせても、渡らない。
    const bad = new PracticeRunner({ globalName: 'gameShop' });
    bad.run = (request) =>
      good.run({
        ...request,
        trials: request.trials.map((trial) => ({
          ...trial,
          owned: [],
          buys: trial.buys && { ...trial.buys, gives: [] },
        })),
      });
    expect(await trySample(bad, urls)).toBe(false);
    bad.run = () => Promise.reject(new Error('crashed'));
    expect(await trySample(bad, urls)).toBe(false);
  });
});

describe('こちらの故障と見分ける', { timeout: 60_000 }, () => {
  /** 見本も、ほかのゲームも、品が渡らない。 */
  const fail = (t: Set, isFailing = true) => {
    for (const id of ['stage2', 'sample-stage', 'sample-gacha']) t.seen[id] = !isFailing;
  };
  const faults = (t: Set) => t.alerts.filter(({ kind }) => kind === 'checks_broken');
  /** その時刻から、知らせに答えるまでの仕事を片付ける。 */
  const work = async (t: Set, ms: number) => {
    t.at(ms);
    await t.core.runChecks();
  };
  const reportState = async (t: Set, orderId: string) =>
    (await t.db.query.itemReports.findFirst({ where: eq(schema.itemReports.orderId, orderId) }))
      ?.status;
  const samples = (t: Set) => t.sampled();

  test('TC-227-02: 見本も動かなければ、止めず、返金もしない。運営への知らせは1日1件', async () => {
    const t = await setup();
    await t.sell();
    fail(t);
    t.at(DAY);
    const made = await t.reportOne();
    await work(t, DAY + 11 * MINUTE);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    expect(await t.refunded()).toEqual([]);
    expect(await reportState(t, made.order.id)).toBe('checking');
    expect(faults(t)).toHaveLength(1);
    // 6時間たつと、1回目から動かし直す。まだ壊れていても、同じ日には知らせない。
    for (const minutes of [0, 11]) await work(t, DAY + 6 * HOUR + (12 + minutes) * MINUTE);
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    expect(faults(t)).toHaveLength(1);
  });

  test('TC-227-03: 故障が直れば、待たせた知らせに答える。動けば「使えます」と答える', async () => {
    const t = await setup();
    await t.sell();
    fail(t);
    t.at(DAY);
    const made = await t.reportOne();
    await work(t, DAY + 11 * MINUTE);
    fail(t, false);
    await work(t, DAY + 2 * HOUR);
    expect(await reportState(t, made.order.id)).toBe('checking');
    await work(t, DAY + 6 * HOUR + 12 * MINUTE);
    expect(await reportState(t, made.order.id)).toBe('answered');
  });

  test('TC-227-04: 見本は動き、その商品だけが2回とも使えなければ、止めて返金する', async () => {
    const t = await setup();
    await t.sell();
    t.broken();
    t.at(DAY);
    const made = await t.reportOne();
    expect(samples(t)).toBe(0);
    await work(t, DAY + 11 * MINUTE);
    expect(samples(t)).toBe(1);
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
    expect(await t.refunded()).toEqual([made.order.id]);
    expect(faults(t)).toEqual([]);
  });

  test('TC-227-05: 故障が2日続いたら、知らせは人が見る', async () => {
    const t = await setup();
    await t.sell();
    fail(t);
    t.at(DAY);
    const made = await t.reportOne();
    for (let hours = 1; hours <= 49; hours += 1) await work(t, DAY + hours * HOUR);
    expect(await reportState(t, made.order.id)).toBe('person');
    expect(await t.refunded()).toEqual([]);
    expect(faults(t).length).toBeLessThanOrEqual(3);
  });

  test('TC-227-06: 見本が動いた結果は、使えなかった回を始めたあとの分だけを使う', async () => {
    // そのあとで壊れたかもしれない。
    for (const isFailing of [true, false]) {
      const t = await setup();
      await t.sell();
      if (isFailing) fail(t);
      else t.broken();
      t.at(DAY);
      await t.reportOne();
      const ranAt = new Date(Date.now() - 20 * MINUTE);
      await t.db.insert(schema.sampleRuns).values({ name: 'sample', ranAt, works: true });
      await work(t, DAY + 11 * MINUTE);
      expect(samples(t)).toBe(1);
      expect(await t.refunded()).toHaveLength(isFailing ? 0 : 1);
    }
  });

  test('TC-227-07: 動かすたびに落ちるときも、見本を動かしてから人に回す', async () => {
    for (const isOurs of [true, false]) {
      const t = await setup();
      await t.sell();
      t.at(DAY);
      const [made] = await t.report(1);
      t.crash(isOurs ? 'all' : 'games');
      for (const minutes of [0, 10, 75, 76, 140, 141, 300]) {
        t.at(DAY + minutes * MINUTE);
        await t.core.runChecks().catch(() => 0);
      }
      const state = await t.stateOf();
      expect(state?.state, String(isOurs)).toBe('passed');
      expect(await reportState(t, made?.order.id ?? '')).toBe(isOurs ? 'checking' : 'person');
      if (isOurs) expect(state?.until).toBeNull();
      else expect(state?.until).toBeTruthy();
      expect(faults(t)).toHaveLength(isOurs ? 1 : 0);
      expect(await t.refunded()).toEqual([]);
    }
  });

  test('TC-227-08: AI の答えで止めるか人に回す前にも、見本を動かす。直るまで、AI は呼ばない', async () => {
    for (const answer of ['broken', 'unsure', 'works'] as const) {
      const t = await setup();
      await t.sell();
      t.at(DAY);
      t.state.page = 'v2';
      t.answers['stage2'] = answer;
      fail(t);
      await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
      await t.core.runChecks();
      expect(await t.stateOf(), answer).toMatchObject({ state: 'passed', until: null });
      expect(faults(t)).toHaveLength(1);
      t.reviewed.length = 0;
      for (let hours = 1; hours <= 20; hours += 1) await work(t, DAY + hours * HOUR + MINUTE);
      expect(t.reviewed).toEqual([]);
      // 直れば、確かめ直す。
      fail(t, false);
      t.answers['stage2'] = 'works';
      await work(t, DAY + 22 * HOUR);
      expect(t.reviewed).toEqual([['stage2']]);
      expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    }
    const t = await setup();
    await t.sell();
    t.at(DAY);
    t.state.page = 'v2';
    t.answers['stage2'] = 'broken';
    t.broken();
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
  });

  test('TC-227-09: 残りの景品を動かす途中で落ちたときも、こちらの故障なら期限を付けない', async () => {
    for (const isOurs of [true, false]) {
      const t = await setup();
      await t.sellBig();
      t.at(DAY);
      t.state.page = 'v2';
      // AI が見る分は動き、残りを動かすところから落ちる。
      const run = t.checks.runner.run.bind(t.checks.runner);
      let count = 0;
      t.checks.runner.run = (request) =>
        count++ < 2 || (!isOurs && request.url === SAMPLE_URL)
          ? run(request)
          : Promise.reject(new Error('crashed'));
      await t.core.recheckProduct(t.developer, t.game.id, 'gacha-big');
      for (const minutes of [0, 11, 22, 33]) {
        t.at(DAY + minutes * MINUTE);
        await t.core.runChecks().catch(() => 0);
      }
      const state = await t.stateOf('gacha-big');
      expect(state?.state).toBe('passed');
      if (isOurs) expect(state?.until).toBeNull();
      else expect(state?.until).toBeTruthy();
      expect(faults(t)).toHaveLength(isOurs ? 1 : 0);
    }
  });

  test('TC-227-11: 有料のファイルが変わったあとの確認でも、こちらの故障なら、止めず、人にも回さない', async () => {
    const good = new PracticeRunner({ globalName: 'gameShop' });
    const state = { isFailing: false };
    const runner = {
      name: 'practice',
      run: (request: RunRequest) =>
        good.run(
          state.isFailing
            ? {
                ...request,
                trials: request.trials.map((trial) => ({
                  ...trial,
                  owned: [],
                  buys: trial.buys && { ...trial.buys, gives: [] },
                })),
              }
            : request,
        ),
    };
    const t = await fileGame('plain', { rules: { runner, runWaits: defaultRunWaits } });
    const [made] = await t.report();
    t.files.set(t.paid, await t.make('{"title":"朝の城"}'));
    state.isFailing = true;
    await t.patrol(DAY);
    await t.tick(DAY + 11 * MINUTE);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    expect(await t.reportState(made)).toBe('checking');
    expect(t.alerts).toMatchObject([{ kind: 'checks_broken' }]);
    state.isFailing = false;
    for (const hours of [2, 4, 7, 8]) await t.tick(DAY + hours * HOUR);
    expect(await t.reportState(made)).toBe('answered');
  });

  /** when の間は、見本も含めて、どのゲームも購入を呼べない。 */
  const mute = (t: Set, when: () => boolean) => {
    const run = t.checks.runner.run.bind(t.checks.runner);
    t.checks.runner.run = async (request) => {
      const traces = await run(request);
      return when() ? traces.map((trace) => ({ ...trace, called: [] })) : traces;
    };
  };

  test('TC-227-12: 言い切れない結果でも、こちらの故障なら、人に回さず期限も付けない', async () => {
    const t = await setup();
    await t.sell();
    const state = { isMute: false, count: 0 };
    mute(t, () => state.isMute || state.count++ === 0);
    // 1人目は AI が「動く」と答え、いまの中身はもう AI に見せたことになる。
    t.at(DAY);
    await t.reportOne();
    for (const hours of [1, 7, 8]) await work(t, DAY + hours * HOUR);
    state.isMute = true;
    t.at(3 * DAY);
    const made = await t.reportOne();
    expect(await reportState(t, made.order.id)).toBe('checking');
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    expect(faults(t).length).toBeGreaterThan(0);
  });

  test('TC-227-13: 残りの景品を動かして言い切れないときも、こちらの故障なら期限を付けない', async () => {
    const t = await setup();
    await t.sellBig();
    t.at(DAY);
    t.state.page = 'v2';
    let count = 0;
    mute(t, () => count++ >= 2);
    await t.core.recheckProduct(t.developer, t.game.id, 'gacha-big');
    for (const minutes of [0, 11, 22, 33]) await work(t, DAY + minutes * MINUTE);
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'passed', until: null });
    expect(faults(t)).toHaveLength(1);
  });

  test('TC-227-14: 売る前の商品も、こちらの故障なら断らず、直ってから確かめる', async () => {
    const t = await setup();
    fail(t);
    t.answers['stage2'] = 'broken';
    await t.tryOut('stage2');
    await t.core.runChecks();
    expect((await t.stateOf())?.state).not.toBe('broken');
    expect(faults(t)).toHaveLength(1);
    expect((await t.subjects()).join()).not.toContain('まだ販売できない');
    fail(t, false);
    delete t.answers['stage2'];
    await work(t, 2 * HOUR);
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
  });

  test('TC-227-15: 待つ時間を0にしても、直るまで同じ仕事を続けて取り出さない', async () => {
    const t = await setup({ runWaits: { ...defaultRunWaits, fresh: 0 } });
    t.crash('all');
    await t.tryOut('stage2');
    for (let hours = 0; hours < 6; hours += 1) await work(t, hours * HOUR);
    expect(faults(t)).toHaveLength(1);
    expect((await t.stateOf())?.state).toBe('waiting');
  });

  test('TC-227-16: こちらの故障の間も、売ってはいけない品になったら止める', async () => {
    for (const how of ['page', 'unsure', 'broken'] as const) {
      const t = await setup();
      await t.sell();
      t.at(DAY);
      fail(t);
      if (how === 'page') {
        const ranAt = new Date();
        await t.db.insert(schema.sampleRuns).values({ name: 'sample', ranAt, works: false });
        t.state.page = '宝石は現金と交換できます';
      } else {
        Object.assign(t.state, { page: 'v2' });
        t.answers['stage2'] = how;
        t.forbidden['stage2'] = 'cashable';
      }
      await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
      await t.core.runChecks();
      expect(await t.stateOf(), how).toMatchObject({ state: 'broken', reason: 'cashable' });
      expect(await t.refunded()).toEqual([]);
    }
  });

  test('TC-227-10: 見本は、外のサイトを読まない', () => {
    expect(new URL(SAMPLE_URL).hostname).toMatch(/\.invalid$/);
  });
});

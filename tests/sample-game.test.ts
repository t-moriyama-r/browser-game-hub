/** 止めて返金する前に見本のゲームを動かし、こちらの故障と見分ける。 */
import { eq } from 'drizzle-orm';
import { SAMPLE_URL, trySample, type RunRequest } from '@game-api/checks';
import { PracticeRunner } from '@game-api/checks/practice';
import { schema } from '@game-api/db';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { defaultRunWaits } from '../packages/core/src/report-runs.ts';
import { DAY, HOUR, MINUTE, setup as fileGame } from './support/file-watch.ts';
import type { JobQueue } from '@game-api/core';
import { checkedGame } from './support/checked-game.ts';
import { by } from './support/harness.ts';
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

  test('TC-229-01: こちらの故障の間は、運営の期限を数えない。返金はできる', async () => {
    const t = await setup();
    await t.sell();
    fail(t);
    t.at(DAY);
    const [first, second] = [await t.reportOne(), await t.reportOne()];
    for (let hours = 1; hours <= 49; hours += 1) await work(t, DAY + hours * HOUR);
    expect(await reportState(t, first.order.id)).toBe('person');
    // 1日の期限を過ぎても、止めない。
    for (let hours = 50; hours <= 100; hours += 1) await work(t, DAY + hours * HOUR);
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    expect(t.alerts.filter(({ kind }) => kind === 'check_due')).toEqual([]);
    const seen = [second.order.id];
    await t.core.settleReports(await t.productId('stage2'), { answer: 'courtesy', seen }, by());
    expect(await t.refunded()).toEqual([second.order.id]);
    expect(await reportState(t, first.order.id)).toBe('person');
  });

  test('TC-229-02: 見本が動くようになったら、人に回した知らせを確かめ直してから決める', async () => {
    for (const isWorking of [true, false]) {
      const t = await setup();
      await t.sell();
      fail(t);
      t.at(DAY);
      const made = await t.reportOne();
      for (let hours = 1; hours <= 80; hours += 1) await work(t, DAY + hours * HOUR);
      expect(await reportState(t, made.order.id)).toBe('person');
      fail(t, false);
      if (!isWorking) t.broken();
      for (let hours = 81; hours <= 90; hours += 1) {
        await work(t, DAY + hours * HOUR);
        await work(t, DAY + hours * HOUR + 11 * MINUTE);
      }
      expect(await reportState(t, made.order.id)).toBe(isWorking ? 'answered' : 'refunded');
      expect(await t.stateOf()).toMatchObject({
        ...{ state: isWorking ? 'passed' : 'broken', until: null },
      });
    }
  });

  test('TC-229-03: 故障の前に付いた期限は、故障の間だけ延びる', async () => {
    const t = await setup();
    await t.sell();
    t.at(DAY);
    const until = new Date(Date.now() + 20 * HOUR);
    const productId = await t.productId('stage2');
    await t.db
      .update(schema.productChecks)
      .set({ reviewSince: new Date(), reviewCause: 'not_sure', reviewBy: until })
      .where(eq(schema.productChecks.productId, productId));
    fail(t);
    const ranAt = new Date(Date.now() - 2 * HOUR);
    await t.db.insert(schema.sampleRuns).values({ name: 'sample', ranAt, works: false });
    for (let hours = 0; hours <= 30; hours += 1) await work(t, DAY + hours * HOUR);
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    fail(t, false);
    await work(t, DAY + 32 * HOUR);
    for (let hours = 33; hours <= 51; hours += 1) await work(t, DAY + hours * HOUR);
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    await work(t, DAY + 54 * HOUR);
    expect(await t.stateOf()).toMatchObject({ state: 'review' });
  });

  /** 見本が3時間前から動かないまま、いま直ったところにする。 */
  const recover = async (t: Set) => {
    const ranAt = new Date(Date.now() - 3 * HOUR);
    await t.db
      .insert(schema.sampleRuns)
      .values({ name: 'sample', ranAt, works: false, pausedAt: ranAt });
    await t.core.runChecks();
  };
  const seed = async (
    t: Set,
    review: Partial<typeof schema.productChecks.$inferInsert>,
    reports: [string, Partial<typeof schema.itemReports.$inferInsert>][],
  ) => {
    const productId = await t.productId('stage2');
    await t.db
      .update(schema.productChecks)
      .set(review)
      .where(eq(schema.productChecks.productId, productId));
    for (const [orderId, set] of reports) {
      await t.db.update(schema.itemReports).set(set).where(eq(schema.itemReports.orderId, orderId));
    }
  };
  const late = { reviewSince: new Date(), reviewCause: 'late' };

  test('TC-229-04: 見本が直っても、ほかのわけで付いた期限は外さない', async () => {
    const t = await setup();
    await t.sell();
    t.at(DAY);
    const until = new Date(Date.now() + 5 * HOUR);
    for (const cause of ['check_failed', 'late'] as const) {
      const made = [await t.reportOne(), await t.reportOne()];
      const [first, second] = made.map(({ order }) => order.id);
      if (!first || !second) throw new Error('no order');
      await seed(t, { ...late, reviewCause: cause, reviewBy: until }, [
        [first, { status: 'person', verdict: 'unsure', cause: 'late' }],
        // こちらの故障とは別のわけで、同じ期限を待つ知らせ。
        [
          second,
          {
            ...{ status: 'person', verdict: 'unsure', cause: 'page_unreachable' },
            answeredAt: new Date(),
          },
        ],
      ]);
      await recover(t);
      expect((await t.stateOf())?.until, cause).not.toBeNull();
      expect(await reportState(t, second)).toBe('person');
      await t.db.delete(schema.sampleRuns);
    }
    // 動くと言えていない景品を、いまも売っている。
    const keys = (await t.db.select({ key: schema.items.key }).from(schema.items)).map(
      ({ key }) => key,
    );
    await t.db.update(schema.itemReports).set({ status: 'closed' });
    await seed(t, { ...late, reviewBy: until, unproven: keys }, []);
    await recover(t);
    expect((await t.stateOf())?.until).not.toBeNull();
  });

  test('TC-229-08: 見本が直ったら、期限の付かない知らせが残っていても、確かめ直す', async () => {
    const t = await setup();
    await t.sell();
    t.at(DAY);
    const made = [await t.reportOne(), await t.reportOne(), await t.reportOne()];
    const [waiting, changed, decided] = made.map(({ order }) => order.id);
    if (!waiting || !changed || !decided) throw new Error('no order');
    const person = { status: 'person', verdict: 'unsure' } as const;
    await seed(t, { ...late, reviewBy: new Date(Date.now() + 5 * HOUR) }, [
      [waiting, { ...person, cause: 'late' }],
      [changed, { ...person, cause: 'contents_changed' }],
      [decided, { ...person, verdict: 'broken', cause: 'late' }],
    ]);
    await recover(t);
    expect((await t.stateOf())?.until).toBeNull();
    expect(await reportState(t, waiting)).toBe('answered');
  });

  test('TC-229-10: 見本が直ったら、前に片付いた期限の知らせや、いまは売っていない景品が残っていても、確かめ直す', async () => {
    const t = await setup();
    await t.sell();
    t.at(DAY);
    const made = [await t.reportOne(), await t.reportOne()];
    const [waiting, old] = made.map(({ order }) => order.id);
    if (!waiting || !old) throw new Error('no order');
    const person = { status: 'person', verdict: 'unsure' } as const;
    const now = new Date();
    const review = { ...late, reviewSince: now, reviewBy: new Date(now.getTime() + 5 * HOUR) };
    await seed(t, { ...review, unproven: ['sold-before'] }, [
      [waiting, { ...person, cause: 'late', answeredAt: now }],
      [
        old,
        {
          ...{ ...person, cause: 'page_unreachable' },
          answeredAt: new Date(now.getTime() - 2 * HOUR),
        },
      ],
    ]);
    await recover(t);
    expect((await t.stateOf())?.until).toBeNull();
    expect(await reportState(t, waiting)).toBe('answered');
  });

  test('TC-229-09: ページが開けずに止めている間に見本が直っても、こちらの故障で付いた期限は残さない', async () => {
    const t = await setup();
    await t.sell();
    t.at(DAY);
    const stopped = { status: 'stopped', reason: 'page_unreachable' } as const;
    await seed(t, { ...late, ...stopped, reviewBy: new Date(Date.now() + 5 * HOUR) }, []);
    await recover(t);
    const row = await t.db.query.productChecks.findFirst({
      where: eq(schema.productChecks.productId, await t.productId('stage2')),
    });
    expect(row).toMatchObject({ reviewBy: null, reviewCause: null });
  });

  test('TC-229-05: 見本が直っても、運営が決めた答えは変えない。確かめ直す知らせには、前の期限を残さない', async () => {
    const t = await setup();
    await t.sell();
    t.at(DAY);
    const made = [await t.reportOne(), await t.reportOne()];
    const [decided, waiting] = made.map(({ order }) => order.id);
    if (!decided || !waiting) throw new Error('no order');
    const answerBy = new Date(Date.now() + HOUR);
    await seed(t, { ...late, reviewBy: answerBy }, [
      [decided, { status: 'person', verdict: 'broken', cause: 'late' }],
      [waiting, { status: 'person', verdict: 'unsure', cause: 'late', answerBy }],
    ]);
    await recover(t);
    const rowOf = (orderId: string) =>
      t.db.query.itemReports.findFirst({ where: eq(schema.itemReports.orderId, orderId) });
    expect(await rowOf(decided)).toMatchObject({ status: 'person', verdict: 'broken' });
    expect((await rowOf(waiting))?.answerBy).toBeNull();
  });

  test('TC-229-06: ページが開けずに止めている商品の期限も、故障の間だけ延びる', async () => {
    const t = await setup();
    await t.sell();
    t.at(DAY);
    const reviewBy = new Date(Date.now() - HOUR);
    await seed(
      t,
      {
        ...{ ...late, reviewSince: new Date(Date.now() - DAY), reviewCause: 'page_unreachable' },
        ...{ status: 'stopped', reason: 'page_unreachable', reviewBy },
      },
      [],
    );
    await recover(t);
    const row = await t.db.query.productChecks.findFirst({
      where: eq(schema.productChecks.productId, await t.productId('stage2')),
    });
    expect(row?.reviewBy?.getTime()).toBe(reviewBy.getTime() + 3 * HOUR);
  });

  test('TC-229-07: 故障の間に何度仕事が動いても、次に起こす予定は1時間に1つだけ頼む', async () => {
    const asked: number[] = [];
    const queue: JobQueue = {
      send: ({ kind }, delay = 0) =>
        Promise.resolve(void (kind === 'checks' && delay > 0 && asked.push(delay))),
    };
    const t = await checkedGame({ runWaits: defaultRunWaits }, { queue });
    for (const id of ['stage2', 'sample-stage', 'sample-gacha']) t.seen[id] = false;
    const startedAt = Date.now();
    const ranAt = new Date(startedAt - 2 * HOUR);
    await t.db
      .insert(schema.sampleRuns)
      .values({ name: 'sample', ranAt, works: false, pausedAt: ranAt });
    for (let minutes = 0; minutes < 6 * 60; minutes += 10) {
      vi.useFakeTimers({ toFake: ['Date'], now: startedAt + minutes * MINUTE });
      await t.core.runChecks();
    }
    expect(asked).toHaveLength(6);
  });

  test('TC-227-10: 見本は、外のサイトを読まない', () => {
    expect(new URL(SAMPLE_URL).hostname).toMatch(/\.invalid$/);
  });
});

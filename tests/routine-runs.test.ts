/** 知らせが届かなくても、売れている品を決まった間隔で動かす。 */
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { CheckedProduct, RunRequest } from '@game-api/checks';
import { schema } from '@game-api/db';
import {
  addResults,
  defaultRoutine,
  oldOf,
  skipped,
  type ItemRuns,
} from '../packages/core/src/report-runs.ts';
import { DAY, HOUR, MINUTE } from './support/file-watch.ts';
import { playWith, PRIZES, setup, tap } from './support/timed-game.ts';

afterEach(() => void vi.useRealTimers());

const now = new Date('2027-02-01T00:00:00Z');
const ago = (days: number) => ({ at: new Date(now.getTime() - days * DAY).toISOString() });
const product = (kind: 'gacha' | 'unlock', ids: string[]) =>
  ({
    kind,
    id: 'product',
    items: ids.map((id) => ({ id, count: 1 })),
  }) as unknown as CheckedProduct;
const old = (one: CheckedProduct, runs: ItemRuns, got: string[]) =>
  oldOf(one, runs, { now, got: new Set(got), routine: defaultRoutine });

type Game = Awaited<ReturnType<typeof setup>>;

/** 見回りと、頼まれた仕事を1回ずつ進める。 */
async function patrol(t: Game, ms: number) {
  t.at(ms);
  await t.core.watchPages();
  await t.core.runChecks();
}

describe('知らせが届かなくても、決まった間隔で動かす', { timeout: 60_000 }, () => {
  test('TC-210-60: 売れている商品は7日、ガチャの受け取られた景品は7日、ほかの景品は30日たったら動かす', () => {
    const one = product('unlock', ['stage2']);
    expect(old(one, { product: ago(5) }, ['stage2'])).toEqual([]);
    // 見回りまでの1日を足しても、7日を過ぎない。
    expect(old(one, { product: ago(6) }, ['stage2'])).toEqual(['product']);
    expect(old(one, { product: ago(90) }, [])).toEqual([]);
    const gacha = product('gacha', ['a', 'b', 'c', 'd', 'e']);
    const runs = { a: ago(8), b: ago(8), c: ago(31), d: ago(40), e: ago(1) };
    // 長くたった景品から動かす。
    expect(old(gacha, runs, ['a', 'e'])).toEqual(['d', 'c', 'a']);
    expect(old(gacha, { ...runs, b: ago(28) }, [])).toEqual(['d', 'c']);
    expect(old(gacha, { ...runs, b: ago(29) }, [])).toEqual(['d', 'c', 'b']);
  });

  test('TC-210-61: うまくいかなかった品は、ほかの決まりで動かし直すので、ここでは動かさない', () => {
    const gacha = product('gacha', ['a', 'b', 'c']);
    const brokenAt = ago(0).at;
    const missed = { count: 1, at: brokenAt };
    expect(old(gacha, { a: { ...ago(40), brokenAt }, b: { ...ago(40), missed } }, [])).toEqual([]);
  });

  test('TC-210-62: 知らせが1件も届かなくても、売れている商品が使えなくなったら見つけて止める。AI は使わない', async () => {
    const t = await setup();
    await t.sell();
    await t.buyAs();
    t.broken();
    await patrol(t, 5 * DAY);
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    expect(t.runs()).toBe(0);
    await patrol(t, 7 * DAY + HOUR);
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    t.at(7 * DAY + HOUR + 11 * MINUTE);
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
    expect(t.reviewed).toEqual([]);
  });

  test('TC-210-63: 動けば、止めず、知らせもメールも出さず、次の回まで動かさない', async () => {
    const t = await setup();
    await t.sell();
    await t.buyAs();
    await patrol(t, 7 * DAY + HOUR);
    const count = t.runs();
    expect(count).toBeGreaterThan(0);
    for (const day of [8, 9, 10, 11, 12]) await patrol(t, day * DAY + HOUR);
    expect(t.runs()).toBe(count);
    await patrol(t, 14 * DAY + 2 * HOUR);
    expect(t.runs()).toBeGreaterThan(count);
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    expect(t.alerts).toEqual([]);
    // 開発者には、何も届かない。
    await t.core.deliverMails();
    const developer = await t.db.query.users.findFirst({
      where: eq(schema.users.id, t.owner.userId),
    });
    expect(t.sent.filter(({ to }) => to === developer?.email)).toEqual([]);
    expect(t.reviewed).toEqual([]);
  });

  test('TC-210-64: 30日売れていない商品は動かさず、売れたら次の見回りで動かす', async () => {
    const t = await setup({ idleDays: 400 });
    await t.sell();
    await t.buyAs();
    await patrol(t, 60 * DAY);
    expect(t.runs()).toBe(0);
    await t.buyAs();
    await patrol(t, 61 * DAY);
    expect(t.runs()).toBeGreaterThan(0);
  });

  test('TC-210-65: ガチャは、受け取られた景品を先に動かし、ほかの景品は30日で一回りする。使えない景品があれば止める', async () => {
    const t = await setup();
    await t.sellBig();
    t.next.prize = 24;
    await t.buyAs('gacha-big');
    const played: string[] = [];
    const run = t.checks.runner.run.bind(t.checks.runner);
    t.checks.runner.run = (request) => {
      played.push(...request.trials.flatMap(({ owned }) => owned.map(({ id }) => id)));
      return run(request);
    };
    await patrol(t, 7 * DAY + HOUR);
    expect([...new Set(played)]).toEqual(['p25']);
    t.lost.push('p03');
    await patrol(t, 30 * DAY + 2 * HOUR);
    await t.core.runChecks();
    expect(new Set(played).size).toBe(PRIZES.length);
    t.at(30 * DAY + 2 * HOUR + 11 * MINUTE);
    await t.core.runChecks();
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'broken', item: '品p03' });
  });

  /** 品 id を持たせて動かす回か。 */
  const isFor =
    (id: string) =>
    ({ trials }: RunRequest) =>
      trials.some(({ owned }) => owned.some((one) => one.id === id));

  test('TC-210-66: 動かせない日があっても、次の見回りで続きから確かめる', async () => {
    const t = await setup();
    await t.sell();
    await t.buyAs();
    const run = t.checks.runner.run.bind(t.checks.runner);
    let tries = 0;
    t.checks.runner.run = () => {
      tries += 1;
      return Promise.reject(new Error('crashed'));
    };
    for (let day = 7; day <= 16; day += 1) {
      t.at(day * DAY + day * HOUR);
      await t.core.watchPages();
      for (let i = 0; i < 3; i += 1) await t.core.runChecks().catch(() => 0);
    }
    // 見回りのたびに1回だけ試す。
    expect(tries).toBe(10);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    expect(t.alerts).toEqual([]);
    expect(await t.todos()).toEqual([]);
    t.checks.runner.run = run;
    t.broken();
    await patrol(t, 17 * DAY + 20 * HOUR);
    t.at(17 * DAY + 20 * HOUR + 11 * MINUTE);
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
  });

  test('TC-210-67: 一度に動かせる数より多くの商品で仕組みが落ち続けても、同じゲームのほかの商品は動かす', async () => {
    const t = await setup();
    const ids = Array.from({ length: 12 }, (_, i) => `stage${i + 10}`);
    await t.core.putCatalog(t.developer, t.game.id, {
      items: Object.fromEntries(ids.map((id) => [id, { name: id }])),
      products: Object.fromEntries(ids.map((id) => [id, { name: `品${id}`, price: 100 }])),
    });
    await t.tryOut(...ids);
    for (let i = 0; i < 3; i += 1) await t.core.runChecks();
    for (const id of ids) await t.buyAs(id);
    const run = t.checks.runner.run.bind(t.checks.runner);
    const bad = ids.slice(0, 10);
    const played = new Set<string>();
    t.checks.runner.run = async (request) => {
      if (bad.some((id) => isFor(id)(request))) throw new Error('crashed');
      for (const { owned } of request.trials) for (const { id } of owned) played.add(id);
      return run(request);
    };
    t.at(7 * DAY);
    await t.core.watchPages();
    for (let i = 0; i < 4; i += 1) await t.core.runChecks().catch(() => 0);
    expect([...played].sort()).toEqual(ids.slice(10));
  });

  test('TC-210-68: 場所を押すゲームの商品が使えなくなったら、止める前に1回だけ AI に見せる', async () => {
    const t = await setup();
    playWith(t, { use: [tap] });
    await t.sell();
    await t.buyAs();
    t.broken();
    t.answers['stage2'] = 'broken';
    await patrol(t, 7 * DAY);
    expect(t.reviewed).toHaveLength(0);
    t.at(7 * DAY + 11 * MINUTE);
    await t.core.runChecks();
    expect(t.reviewed).toHaveLength(1);
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
  });

  /** 次の1回だけ、買うボタンまで進めない。 */
  const slipOnce = (t: Game) => {
    const run = t.checks.runner.run.bind(t.checks.runner);
    t.checks.runner.run = async (request) => {
      t.checks.runner.run = run;
      return (await run(request)).map((trace) => ({ ...trace, called: [] }));
    };
  };

  test('TC-210-69: 1回だけ決められなかったら、10分あけて動かし直す。動けば、人にも AI にも回さない', async () => {
    const t = await setup();
    await t.sell();
    await t.buyAs();
    slipOnce(t);
    await patrol(t, 7 * DAY);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    t.at(7 * DAY + 11 * MINUTE);
    await t.core.runChecks();
    await patrol(t, 8 * DAY);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    expect(t.alerts).toEqual([]);
    expect(t.reviewed).toEqual([]);
  });

  test('TC-210-70: 2回続けて決められなければ、AI に1回だけ見せる', async () => {
    const t = await setup();
    await t.sell();
    await t.buyAs();
    for (const ms of [0, 11 * MINUTE]) {
      slipOnce(t);
      await patrol(t, 7 * DAY + ms);
    }
    expect(t.reviewed).toHaveLength(1);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    expect(t.alerts).toEqual([]);
  });

  test('TC-210-71: 使えないと出たあとに動かせなくなっても、次の見回りで続きを確かめる', async () => {
    const t = await setup();
    await t.sell();
    await t.buyAs();
    t.broken();
    await patrol(t, 7 * DAY);
    const run = t.checks.runner.run.bind(t.checks.runner);
    t.checks.runner.run = () => Promise.reject(new Error('crashed'));
    for (const minutes of [11, 22, 33, 44]) {
      t.at(7 * DAY + minutes * MINUTE);
      await t.core.runChecks().catch(() => 0);
    }
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    expect(t.alerts).toEqual([]);
    t.checks.runner.run = run;
    await patrol(t, 7 * DAY + 13 * HOUR);
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
  });

  /** ゲームのファイルを1つ、取れなくする。返した関数で直る。 */
  const failFiles = (t: Game) => {
    const run = t.checks.runner.run.bind(t.checks.runner);
    t.checks.runner.run = async (request) => {
      t.state.reachable = false;
      await request.fetchFile(new URL('data.json', request.url).href).catch(() => null);
      t.state.reachable = true;
      return run(request);
    };
    return () => void (t.checks.runner.run = run);
  };

  test('TC-210-72: ゲームのファイルを取れない回が3日続いたら、売りながら人が見る', async () => {
    const t = await setup();
    await t.sell();
    await t.buyAs();
    t.broken();
    failFiles(t);
    await patrol(t, 7 * DAY);
    const count = t.runs();
    t.at(7 * DAY + 11 * MINUTE);
    await t.core.runChecks();
    expect(t.runs()).toBe(count);
    await patrol(t, 8 * DAY);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    await patrol(t, 9 * DAY);
    const state = await t.stateOf();
    expect(state).toMatchObject({ state: 'passed' });
    expect(state?.until).toBeTruthy();
    expect(t.alerts).toMatchObject([{ kind: 'check_urgent' }]);
  });

  test('TC-210-73: AI に見せられない日は、次の日を待たずに、期限を付けて人に回す', async () => {
    const t = await setup({ monthlyBudget: null });
    playWith(t, { use: [tap] });
    await t.sell();
    await t.buyAs();
    t.broken();
    t.checks.monthlyBudget = 0;
    await patrol(t, 7 * DAY);
    t.at(7 * DAY + 11 * MINUTE);
    await t.core.runChecks();
    const state = await t.stateOf();
    expect(state).toMatchObject({ state: 'passed' });
    expect(state?.until).toBeTruthy();
    expect(t.alerts).toContainEqual(expect.objectContaining({ kind: 'check_urgent' }));
  });

  test('TC-210-74: テスト購入だけの商品は動かさない', async () => {
    const t = await setup();
    await t.sell();
    await patrol(t, 8 * DAY);
    expect(t.runs()).toBe(0);
  });

  test('TC-210-75: ファイルを取れない回は、続けて3回だけを数える。動いた回や決められなかった回で、数え直す', async () => {
    for (const between of ['works', 'vague'] as const) {
      const t = await setup();
      await t.sell();
      await t.buyAs();
      let mend = failFiles(t);
      // 動かせば使えるかは、ファイルが取れるまで決められない。
      t.broken();
      await patrol(t, 7 * DAY);
      await patrol(t, 8 * DAY);
      mend();
      t.seen['stage2'] = true;
      if (between === 'vague') slipOnce(t);
      await patrol(t, 9 * DAY);
      mend = failFiles(t);
      t.broken();
      const next = between === 'vague' ? 10 : 16;
      await patrol(t, next * DAY);
      await patrol(t, (next + 1) * DAY);
      expect(await t.stateOf(), between).toMatchObject({ state: 'passed', until: null });
      await patrol(t, (next + 2) * DAY);
      expect((await t.stateOf())?.until, between).toBeTruthy();
      mend();
    }
  });

  test('TC-210-76: 知らせた人の返金が済んでも、動かせなかった商品は、あとでまた動かす', async () => {
    const t = await setup();
    await t.sell();
    await t.buyAs();
    t.broken();
    const mend = failFiles(t);
    t.at(DAY);
    const made = await t.reportOne();
    t.at(DAY + 11 * MINUTE);
    await t.core.runChecks();
    await t.refund(made.order.id, made.order.amount);
    t.at(DAY + 22 * MINUTE);
    await t.core.runChecks();
    mend();
    for (const day of [2, 3, 4]) {
      await patrol(t, day * DAY);
      t.at(day * DAY + 11 * MINUTE);
      await t.core.runChecks();
    }
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
  });

  test('TC-210-77: 動かし直しても、しばらく売れていないほかの商品まで AI に見せない', async () => {
    const t = await setup({ idleDays: 30 });
    await t.sell('potions');
    await t.sell();
    await t.buyAs();
    t.at(31 * DAY);
    await t.buyAs();
    t.state.page = 'v2';
    await patrol(t, 31 * DAY + HOUR);
    const seen = t.reviewed.length;
    slipOnce(t);
    await patrol(t, 39 * DAY);
    t.at(39 * DAY + 11 * MINUTE);
    await t.core.runChecks();
    expect(t.reviewed).toHaveLength(seen);
  });

  test('TC-210-78: AI に見せるのを待っている間に、ほかの景品の番が来ても、先に人へ回さない', async () => {
    const t = await setup();
    await t.sellBig();
    t.next.prize = 24;
    await t.buyAs('gacha-big');
    const inspect = t.checks.reviewer.plan.bind(t.checks.reviewer);
    t.checks.reviewer.plan = () => Promise.reject(new Error('busy'));
    for (const ms of [0, 11 * MINUTE]) {
      slipOnce(t);
      await patrol(t, 7 * DAY + ms).catch(() => 0);
    }
    t.next.prize = 23;
    await t.buyAs('gacha-big');
    t.checks.reviewer.plan = inspect;
    t.at(7 * DAY + 30 * MINUTE);
    await t.core.runChecks();
    expect(t.reviewed.length).toBeGreaterThan(0);
    expect(t.alerts.filter(({ kind }) => kind === 'check_urgent')).toEqual([]);
  });

  test('TC-210-79: AI の答えを待つ景品があれば、同時に確かめていたほかの景品が動いても、先に人へ回さない', async () => {
    const t = await setup();
    await t.sellBig();
    t.next.prize = 24;
    await t.buyAs('gacha-big');
    const plan = t.checks.reviewer.plan.bind(t.checks.reviewer);
    t.checks.reviewer.plan = () => Promise.reject(new Error('busy'));
    slipOnce(t);
    await patrol(t, 7 * DAY);
    t.next.prize = 23;
    await t.buyAs('gacha-big');
    // 24番目と25番目の景品を、続けて決められない。
    slipOnce(t);
    await patrol(t, 7 * DAY + 11 * MINUTE).catch(() => 0);
    t.checks.reviewer.plan = plan;
    t.at(7 * DAY + 22 * MINUTE);
    await t.core.runChecks();
    expect(t.alerts.filter(({ kind }) => kind === 'check_urgent')).toEqual([]);
    expect(t.reviewed.length).toBeGreaterThan(0);
  });

  test('TC-210-80: ファイルを取れない回が続いている数は、知らせで動かした回にも取れなければ、そのまま数える', () => {
    const [startedAt, at] = [now, new Date(0).toISOString()];
    const result = { id: 'x', name: '', verdict: 'unsure', reason: 'no_effect' } as const;
    const tried = { product: 'x', results: [result] };
    const waits = { fresh: 0, every: 0, again: 0 };
    const before = { x: { at, skips: 2, skippedAt: at } };
    const { runs } = addResults(before, tried, { startedAt, hasFailed: true, waits });
    const next = skipped(runs, tried, { startedAt, hasFailed: true, hasCrashed: false });
    expect(next.runs['x']?.missed?.why).toBe('check_failed');
  });
});

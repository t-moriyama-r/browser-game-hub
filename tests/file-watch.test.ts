import { eq, inArray } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import { BROKEN_REASONS, collectFiles, PracticeReviewer } from '@game-api/checks';
import { PracticeRunner } from '@game-api/checks/practice';
import { lockFile } from '@game-api/contracts/locked';
import type { CheckOptions, CoreOptions } from '@game-api/core';
import { schema } from '@game-api/db';
import { checkedGame } from './support/checked-game.ts';
import { gameHtml } from './support/games.ts';
import { by, payoutRules } from './support/harness.ts';

const [MINUTE, HOUR, DAY] = [60_000, 60 * 60_000, 24 * 60 * 60_000];
const OTHER = Buffer.alloc(32, 9).toString('base64url');
const STAGE = '{"title":"雪の城"}';
const ORDINARY = '<!doctype html><p>ページがありません</p>'.repeat(10);
const KINDS = ['locked', 'plain'] as const;
type Kind = (typeof KINDS)[number];
type Body = string | Uint8Array;

/** 持っているときだけファイルを読み、中に書いてある名前を画面に出すゲーム。 */
const pageOf = (kind: Kind, name = 'data/stage2.json') => {
  const read =
    kind === 'locked'
      ? `await gameShop.open('${name}.lock').then((file) => file.json())`
      : `await fetch('${name}').then((file) => file.json())`;
  const apply = `
    const paid = items.some(({ id }) => id === 'stage2') ? ${read} : null;
    text('stage', paid ? paid.title + 'で遊べます' : 'ステージ1だけ');`;
  return gameHtml({ apply }).replace('function show(items)', 'async function show(items)');
};

/** 有料のファイルを使うゲームを1本、売り始めたところ。時刻は after で進める。 */
async function setup(
  kind: Kind,
  {
    html = pageOf(kind),
    extra = {},
    rules = {},
    options = {},
  }: {
    html?: string;
    extra?: Record<string, string>;
    rules?: Partial<CheckOptions>;
    options?: Partial<CoreOptions>;
  } = {},
) {
  const files = new Map<string, Body>();
  /** ここに入れた場所は、500を返し続ける。 */
  const failing = new Set<string>();
  /** slow は、ファイルを1つ取るたびに進む時間。 */
  const state = { isDown: false, slow: 0 };
  const reviewer = new PracticeReviewer();
  const judged = vi.spyOn(reviewer, 'judge');
  const t = await checkedGame(
    {
      ...{ reviewer, runner: new PracticeRunner({ globalName: 'gameShop' }), ...rules },
      fetchFile: (asked) => {
        const { href, pathname } = new URL(asked);
        if (state.slow && !pathname.endsWith('/')) vi.setSystemTime(Date.now() + state.slow);
        if (state.isDown || failing.has(href)) return Promise.reject(new Error('status 500'));
        // ファイルを置くだけのサイトは、`?` より後ろを見ない。
        const found = files.get(href.split('?')[0] ?? href);
        if (found === undefined) return Promise.resolve(null);
        const body = typeof found === 'string' ? new TextEncoder().encode(found) : found;
        const isPage = typeof found === 'string' && found.startsWith('<!');
        const contentType = isPage || pathname.endsWith('/') ? 'text/html' : 'application/json';
        return Promise.resolve({ body, contentType });
      },
    },
    options,
  );
  // 先の時刻で頼んだままの、ほかのテストのメールを片付けておく。
  const deliver = async () => {
    await t.db.update(schema.mails).set({ nextAttemptAt: new Date(0) });
    await t.core.deliverMails();
  };
  await deliver();
  t.sent.length = 0;
  const site = await t.db.query.gameOrigins.findFirst({
    where: (row, { eq: is }) => is(row.gameId, t.game.id),
  });
  const at = (path: string) => new URL(path, site?.url ?? '').href;
  const { keys } = await t.core.takeItemKeys(t.developer, t.game.id, ['stage2', 'sword', 'shield']);
  const make = (
    content: string,
    itemId: 'stage2' | 'sword' | 'shield' = 'stage2',
  ): Promise<Body> | Body =>
    kind === 'plain'
      ? content
      : lockFile(new TextEncoder().encode(content), { itemId, key: keys[itemId] ?? '' });
  const nameOf = (name: string) => at(kind === 'locked' ? `${name}.lock` : name);
  const paid = nameOf('data/stage2.json');
  files.set(at(''), html);
  for (const [name, content] of Object.entries(extra)) files.set(at(name), content);
  files.set(paid, await make(STAGE));
  await t.tryOut('stage2');
  await t.core.runChecks();
  expect(await t.stateOf()).toMatchObject({ state: 'passed' });
  judged.mockClear();
  const startedAt = Date.now();
  /** 売り始めてから ms たったときに、work をする。 */
  const after = async <T>(ms: number, work: () => Promise<T>): Promise<T> => {
    vi.useFakeTimers({ toFake: ['Date'], now: startedAt + ms });
    try {
      return await work();
    } finally {
      vi.useRealTimers();
    }
  };
  /** 毎日の見回り。続けて、頼まれた仕事も片付ける。 */
  const patrol = (ms: number) =>
    after(ms, async () => {
      await t.core.watchPages({ restMs: 0 });
      await t.core.runChecks();
    });
  /** 決めておいた時刻に見る分だけを片付ける。 */
  const tick = (ms: number) => after(ms, () => t.core.runChecks());
  const lettersOf = async () => {
    await deliver();
    return t.sent.map(({ to, subject, text }) => ({ to, subject, text }));
  };
  const lettersTo = async (title: string) =>
    (await lettersOf()).filter(({ subject }) => subject.endsWith(title));
  const stops = () => lettersTo('1つの商品の販売を止めました');
  const troubles = () => lettersTo('買った商品が使えないかもしれません');
  /** ms の時刻に、別の人が買う。 */
  const buyAt = async (ms: number) => {
    const { player, order } = await t.buyAs();
    const paidAt = new Date(startedAt + ms);
    await t.db.update(schema.orders).set({ paidAt }).where(eq(schema.orders.id, order.id));
    return { player, order };
  };
  const stateNow = async () => (await t.stateOf())?.state;
  const watch = async () => {
    const productId = await t.productId();
    return t.db.query.fileWatches.findFirst({
      where: (row, { eq: is }) => is(row.productId, productId),
    });
  };
  return {
    ...{ ...t, files, failing, state, at, make, nameOf, paid, judged, after, patrol, tick },
    ...{ lettersOf, stops, troubles, buyAt, stateNow, watch, startedAt },
  };
}

type Set = Awaited<ReturnType<typeof setup>>;

/** 渡せなくなってから2回目に見るまでを進める。 */
async function untilStopped(t: Set, from = DAY) {
  await t.patrol(from);
  expect(await t.stateNow()).toBe('passed');
  expect(await t.stops()).toHaveLength(0);
  await t.tick(from + 11 * MINUTE);
  expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'files_missing' });
}

describe.each(KINDS)('買った人に渡すファイルを見張る（%s）', { timeout: 60_000 }, (kind) => {
  test.each<[string, (t: Set) => Promise<Body> | Body | null]>([
    ['なくなった', () => null],
    ['ふつうのページが返る', () => ORDINARY],
    ...(kind === 'locked'
      ? ([
          ['ほかの商品のもの', (t) => t.make(STAGE, 'sword')],
          [
            'いまの鍵で開かない',
            () => lockFile(new Uint8Array(9), { itemId: 'stage2', key: OTHER }),
          ],
        ] as [string, (t: Set) => Body][])
      : []),
  ])('TC-188-01: 2回続けて渡せなければ止め、戻れば自動でまた売る: %s', async (_, swap) => {
    const t = await setup(kind);
    const kept = t.files.get(t.paid) ?? '';
    const swapped = await swap(t);
    if (swapped === null) t.files.delete(t.paid);
    else t.files.set(t.paid, swapped);
    await untilStopped(t);
    const [letter, ...rest] = await t.stops();
    expect(rest).toHaveLength(0);
    expect(letter?.text).toContain(new URL(t.paid).pathname);
    expect(letter?.text).toContain('ここからAIに貼る文');

    t.files.set(t.paid, kept);
    const runs = t.judged.mock.calls.length;
    await t.tick(DAY + 2 * HOUR);
    expect(await t.stateNow()).toBe('passed');
    expect(t.judged.mock.calls).toHaveLength(runs);
    expect(await t.stops()).toHaveLength(1);
    expect(await t.troubles()).toHaveLength(0);
  });

  test('TC-188-02: 同じ中身を公開し直しても、何もしない', async () => {
    const t = await setup(kind);
    t.files.set(t.paid, await t.make(STAGE));
    await t.lettersOf();
    const before = t.sent.length;
    await t.patrol(DAY);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    expect(t.judged).not.toHaveBeenCalled();
    await t.lettersOf();
    expect(t.sent).toHaveLength(before);
  });

  test('TC-188-03: 中身が変わったら、売ったまま確かめ直す。動けば知らせず、使えなければ止める', async () => {
    const t = await setup(kind);
    t.files.set(t.paid, await t.make('{"title":"夜の城"}'));
    await t.lettersOf();
    const before = t.sent.length;
    await t.patrol(DAY);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    expect(t.judged).not.toHaveBeenCalled();
    await t.lettersOf();
    expect(t.sent).toHaveLength(before);
    // 新しい中身を覚えたので、次の見回りでは動かさない。
    expect(await t.watch()).toMatchObject({ isWanted: false, tried: null });

    t.files.set(t.paid, await t.make(''));
    await t.patrol(2 * DAY);
    expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'files_missing' });
    expect(await t.stops()).toHaveLength(1);
    // 直して、別の中身で動くようになった。
    t.files.set(t.paid, await t.make('{"title":"朝の城"}'));
    await t.tick(2 * DAY + 2 * HOUR);
    expect(await t.stateNow()).toBe('passed');
  });

  test('TC-188-04: 名前を変えて、ゲームのコードも直したときは止めない', async () => {
    const t = await setup(kind);
    const kept = t.files.get(t.paid) ?? '';
    t.files.delete(t.paid);
    t.files.set(t.nameOf('data/castle.json'), kept);
    t.files.set(t.at(''), pageOf(kind, 'data/castle.json'));
    await t.patrol(DAY);
    await t.tick(DAY + 11 * MINUTE);
    await t.patrol(2 * DAY);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null, unopened: [] });
    expect(await t.stops()).toHaveLength(0);
    const { pathname } = new URL(t.nameOf('data/castle.json'));
    expect((await t.watch())?.files.map(({ path }) => path)).toEqual([pathname]);
  });
});

describe('ファイルが渡せないわけを見分ける', { timeout: 60_000 }, () => {
  test('TC-188-05: 1回目だけなかったときは止めない。待たせた「使えない」にも答える', async () => {
    const t = await setup('locked');
    const kept = t.files.get(t.paid) ?? '';
    t.files.delete(t.paid);
    await t.patrol(DAY);
    const [made] = await t.report();
    await t.tick(DAY + MINUTE);
    expect(await t.reportState(made)).toBe('checking');
    t.files.set(t.paid, kept);
    await t.tick(DAY + 11 * MINUTE);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    expect(await t.reportState(made)).toBe('answered');
    expect(await t.stops()).toHaveLength(0);
  });

  test('TC-188-06: 渡せないと分かった商品の「使えない」は、人を待たずに返金する', async () => {
    const t = await setup('locked');
    t.files.delete(t.paid);
    await t.patrol(DAY);
    const [made] = await t.report();
    await t.tick(DAY + MINUTE);
    await t.tick(DAY + 11 * MINUTE);
    expect(await t.stateNow()).toBe('broken');
    expect(await t.reportState(made)).toMatch(/^refund/);
  });

  test('TC-188-07: ページは開けるのにファイルだけ取れない日が続いたら、売ったまま、期限を付けて人に回す', async () => {
    const t = await setup('locked');
    t.failing.add(t.paid);
    for (const day of [1, 2, 3]) await t.patrol(day * DAY);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    await t.patrol(4 * DAY);
    expect(await t.stateOf()).toMatchObject({
      state: 'passed',
      until: expect.any(String) as string,
    });
    expect((await t.todos())[0]).toMatchObject({ cause: 'files_unseen' });
    t.failing.clear();
    await t.patrol(5 * DAY);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    // 人が見ないまま期限が過ぎたら止まり、売上は振り込まずに待つ。取れるようになれば、また売る。
    t.failing.add(t.paid);
    for (const day of [6, 9, 12, 13]) await t.patrol(day * DAY);
    expect(await t.stateNow()).not.toBe('passed');
    expect((await t.watch())?.stoppedAt).toBeInstanceOf(Date);
    t.failing.clear();
    await t.patrol(14 * DAY);
    expect(await t.stateNow()).toBe('passed');
    expect((await t.watch())?.stoppedAt).toBeNull();
  });

  test('TC-188-08: サイトごと20分落ちても、ファイルのことでは止めず、買った人にも知らせない', async () => {
    const t = await setup('locked');
    await t.buyAt(HOUR);
    t.state.isDown = true;
    await t.patrol(DAY);
    await t.tick(DAY + 11 * MINUTE);
    t.state.isDown = false;
    await t.tick(DAY + 20 * MINUTE);
    await t.patrol(2 * DAY);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    expect(await t.stops()).toHaveLength(0);
    expect(await t.troubles()).toHaveLength(0);
  });

  test('TC-188-09: ページは返ってもスクリプトが1つもなければ、サイトごと落ちているとみなす', async () => {
    const [head = '', script = '', tail = ''] = pageOf('locked').split(
      /<script>|<\/script><\/body>/,
    );
    const t = await setup('locked', {
      html: `${head}<script src="game.js"></script></body>${tail}`,
      extra: { 'game.js': script },
    });
    const code = t.files.get(t.at('game.js')) ?? '';
    t.files.delete(t.at('game.js'));
    t.files.delete(t.paid);
    await t.patrol(DAY);
    await t.tick(DAY + 11 * MINUTE);
    expect(await t.stateNow()).toBe('passed');
    expect(await t.watch()).toMatchObject({ goneAt: null });
    t.files.set(t.at('game.js'), code);
    await untilStopped(t, 2 * DAY);
  });

  test('TC-188-10: 20分だけなくなって戻れば、1時間後にはまた売り、買った人には知らせない', async () => {
    const t = await setup('locked');
    await t.buyAt(HOUR);
    const kept = t.files.get(t.paid) ?? '';
    t.files.delete(t.paid);
    await untilStopped(t);
    t.files.set(t.paid, kept);
    await t.tick(DAY + 75 * MINUTE);
    expect(await t.stateNow()).toBe('passed');
    await t.patrol(3 * DAY);
    expect(await t.troubles()).toHaveLength(0);
  });

  test('TC-188-11: 止めて24時間たっても戻らなければ、前の見回りのあとに買った人にだけ、1通ずつ知らせる', async () => {
    const t = await setup('locked');
    await t.buyAt(HOUR);
    await t.patrol(DAY);
    const late = await t.buyAt(DAY + HOUR);
    await t.db
      .update(schema.users)
      .set({ email: 'late@example.com' })
      .where(eq(schema.users.id, late.player.userId));
    t.files.delete(t.paid);
    await untilStopped(t, 2 * DAY);
    for (const hours of [2, 7, 23]) await t.tick(2 * DAY + hours * HOUR);
    expect(await t.troubles()).toHaveLength(0);
    await t.tick(3 * DAY + 12 * MINUTE);
    expect(await t.troubles()).toHaveLength(1);
    expect((await t.troubles())[0]?.to).toBe('late@example.com');
    for (const day of [4, 5]) await t.patrol(day * DAY);
    expect(await t.troubles()).toHaveLength(1);
    expect(await t.stops()).toHaveLength(1);
  });

  test('TC-188-12: 知らせる時刻にサイトごと落ちていたら知らせず、戻ってから数え直す', async () => {
    const t = await setup('locked');
    await t.buyAt(HOUR);
    t.files.delete(t.paid);
    await untilStopped(t);
    t.state.isDown = true;
    await t.tick(2 * DAY + 12 * MINUTE);
    expect(await t.troubles()).toHaveLength(0);
    t.state.isDown = false;
    await t.patrol(3 * DAY);
    expect(await t.troubles()).toHaveLength(0);
    await t.tick(4 * DAY - HOUR);
    expect(await t.troubles()).toHaveLength(0);
    await t.tick(4 * DAY + 2 * MINUTE);
    expect(await t.troubles()).toHaveLength(1);
  });

  test('TC-188-13: 止まっている間の月末には振込に入らず、直した次の回に入る', async () => {
    const cost = { fixed: 0, percent: 0 };
    const terms = { JP: { minimum: 1, cost }, other: { minimum: 1, cost } };
    const options = { payoutRules: { ...payoutRules, terms } };
    const t = await setup('locked', { options });
    const { order } = await t.buyAt(0);
    const paidAt = new Date('2026-01-10T00:00:00+09:00');
    await t.db.update(schema.orders).set({ paidAt }).where(eq(schema.orders.id, order.id));
    const settle = async (date: string) =>
      (await t.core.settlePayouts(new Date(`${date}T12:00:00+09:00`))).filter(
        ({ developerId }) => developerId === t.developer.developerId,
      );
    const kept = t.files.get(t.paid) ?? '';
    t.files.delete(t.paid);
    await untilStopped(t);
    expect((await t.core.viewSales(t.developer.developerId)).held).toBeGreaterThan(0);
    expect(await settle('2026-02-28')).toHaveLength(0);
    t.files.set(t.paid, kept);
    await t.patrol(2 * DAY);
    expect((await t.core.viewSales(t.developer.developerId)).held).toBe(0);
    expect(await settle('2026-03-31')).toHaveLength(1);
  });

  test('TC-188-14: ゲームのサイトそのものが消えたら、いつまでも売り続けず、人に回って止まる', async () => {
    const t = await setup('locked');
    t.files.clear();
    await t.patrol(DAY);
    await t.patrol(2 * DAY);
    expect(await t.stateOf()).toMatchObject({
      state: 'passed',
      until: expect.any(String) as string,
    });
    expect(await t.todos()).toHaveLength(1);
    for (const day of [3, 4, 5]) await t.patrol(day * DAY + HOUR);
    expect(await t.stateNow()).not.toBe('passed');
  });

  test('TC-188-15: 画面は変わっても、ゲームがいまも頼むファイルを渡せなければ止める', async () => {
    const both = pageOf('locked').replace(
      ': null;',
      `: null;
    if (paid) await gameShop.open('data/map.json.lock').catch(() => null);`,
    );
    const t = await setup('locked', { html: both });
    const map = t.at('data/map.json.lock');
    t.files.set(map, await t.make('{}'));
    await t.core.repeatCheck(await t.productId(), by());
    await t.core.runChecks();
    expect((await t.watch())?.files).toHaveLength(2);
    t.files.delete(map);
    await untilStopped(t);
    expect((await t.stops())[0]?.text).toContain('map.json.lock');
  });

  test('TC-188-16: 人が「動いている」と通した商品は、決められなければ期限を付けて人に回す。同じ様子では繰り返さない', async () => {
    const t = await setup('locked');
    await t.db
      .update(schema.productChecks)
      .set({ overruled: [...BROKEN_REASONS], byPerson: true })
      .where(eq(schema.productChecks.productId, await t.productId()));
    t.files.set(t.paid, await t.make(''));
    await t.patrol(DAY);
    expect(await t.stateOf()).toMatchObject({ until: expect.any(String) as string });
    const [todo] = await t.todos();
    expect(todo).toMatchObject({ kind: 'check' });
    await t.core.decideCheck(await t.productId(), true, by());
    const runs = t.judged.mock.calls.length;
    for (const day of [2, 3]) await t.patrol(day * DAY);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    expect(t.judged.mock.calls).toHaveLength(runs);
  });

  test('TC-188-17: 待つ時間は、どれも設定で変えられる', async () => {
    const fileWaits = {
      ...{ again: 2 * HOUR, stopped: [3 * HOUR], notice: 5 * HOUR, unseen: DAY },
    };
    const t = await setup('locked', { rules: { fileWaits } });
    await t.buyAt(HOUR);
    t.files.delete(t.paid);
    await t.patrol(DAY);
    await t.tick(DAY + HOUR);
    expect(await t.stateNow()).toBe('passed');
    await t.tick(DAY + 2 * HOUR + MINUTE);
    expect(await t.stateNow()).toBe('broken');
    await t.tick(DAY + 5 * HOUR + 2 * MINUTE);
    expect(await t.troubles()).toHaveLength(0);
    await t.tick(DAY + 7 * HOUR + 3 * MINUTE);
    expect(await t.troubles()).toHaveLength(1);
  });

  test.each(KINDS)(
    'TC-188-18: ページも一緒に変わっていても、ファイルの決まりで止める。売上は待たせ、戻れば自動でまた売る: %s',
    async (kind) => {
      const t = await setup(kind);
      await t.buyAt(HOUR);
      const kept = t.files.get(t.paid) ?? '';
      t.files.set(t.at(''), `${pageOf(kind)}<!-- 2 -->`);
      t.files.delete(t.paid);
      await untilStopped(t);
      expect(await t.troubles()).toHaveLength(0);
      expect(await t.stops()).toHaveLength(1);
      expect((await t.core.viewSales(t.developer.developerId)).held).toBeGreaterThan(0);
      t.files.set(t.paid, kept);
      await t.tick(DAY + 75 * MINUTE);
      await t.patrol(2 * DAY);
      expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
      expect((await t.core.viewSales(t.developer.developerId)).held).toBe(0);
      expect(await t.troubles()).toHaveLength(0);
    },
  );

  test('TC-188-19: 2つのうち1つが渡せなくなったら、ページが変わっていても見落とさない', async () => {
    const both = pageOf('locked').replace(
      ': null;',
      `: null;
    if (paid) await gameShop.open('data/map.json.lock').catch(() => null);`,
    );
    const t = await setup('locked', { html: both });
    const map = t.at('data/map.json.lock');
    t.files.set(map, await t.make('{}'));
    await t.core.repeatCheck(await t.productId(), by());
    await t.core.runChecks();
    t.files.delete(map);
    t.files.set(t.at(''), `${both}<!-- 2 -->`);
    await untilStopped(t);
    expect((await t.stops())[0]?.text).toContain('map.json.lock');
  });

  test('TC-188-20: ガチャで、持っていない景品のファイルも頼むゲームを、止めない', async () => {
    const apply = `const got = [];
      for (const name of ['sword', 'shield']) {
        const file = items.length ? await gameShop.open('data/' + name + '.json.lock').catch(() => null) : null;
        if (file) got.push((await file.json()).title);
      }
      text('arms', '武器: ' + (got.join('と') || 'なし'));`;
    const t = await setup('locked');
    const html = gameHtml({ apply }).replace('function show(items)', 'async function show(items)');
    t.files.set(t.at(''), html);
    for (const id of ['sword', 'shield'] as const) {
      t.files.set(t.at(`data/${id}.json.lock`), await t.make(`{"title":"${id}の絵"}`, id));
    }
    await t.tryOut('gacha');
    await t.core.runChecks();
    expect(await t.stateOf('gacha')).toMatchObject({ state: 'passed' });
    t.files.set(t.at('data/sword.json.lock'), await t.make('{"title":"新しい剣"}', 'sword'));
    await t.patrol(DAY);
    await t.tick(DAY + 11 * MINUTE);
    expect(await t.stateOf('gacha')).toMatchObject({ state: 'passed', until: null });
  });

  test('TC-188-21: 失敗の文を出すだけのゲームを、前と同じ手順だけでは「動く」と決めない', async () => {
    const caught = '.then((file) => file.json())';
    const html = pageOf('plain').replace(
      caught,
      `${caught}.catch(() => ({ title: '読み込みに失敗しました。' }))`,
    );
    const t = await setup('plain', { html });
    t.files.set(t.paid, 'こわれた');
    await t.patrol(DAY);
    expect(t.judged).toHaveBeenCalledTimes(1);
  });

  test('TC-188-22: 関係のないファイルが取れない日が続いても、使えないファイルを、いつまでも売り続けない', async () => {
    const html = pageOf('plain').replace(
      'gameShop.items().then(show);',
      "fetch('bgm.mp3').catch(() => null); gameShop.items().then(show);",
    );
    const t = await setup('plain', { html });
    t.failing.add(t.at('bgm.mp3'));
    t.files.set(t.paid, '');
    for (const day of [1, 2, 3]) await t.patrol(day * DAY);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    await t.patrol(4 * DAY + HOUR);
    expect(await t.stateOf()).toMatchObject({ until: expect.any(String) as string });
    expect((await t.todos())[0]).toMatchObject({ cause: 'files_unseen' });
  });

  test('TC-188-23: 返事の遅いサイトでも、なくなったファイルを見落とさない', async () => {
    const names = Array.from({ length: 14 }, (_, i) => `data/m${i}.json`);
    const apply = `
      const paid = items.some(({ id }) => id === 'stage2')
        ? await Promise.all(${JSON.stringify(names)}.map((name) => fetch(name).then((file) => file.json())))
        : null;
      text('stage', paid ? paid.map(({ title }) => title).join('') + 'で遊べます' : 'ステージ1だけ');`;
    const html = gameHtml({ apply }).replace('function show(items)', 'async function show(items)');
    const extra = Object.fromEntries(names.map((name, i) => [name, `{"title":"${i}"}`]));
    const t = await setup('plain', { html, extra });
    expect((await t.watch())?.files).toHaveLength(14);
    t.files.delete(t.at(names[3] ?? ''));
    t.state.slow = 5000;
    for (const day of [1, 2, 3, 4, 5]) {
      await t.patrol(day * DAY);
      await t.tick(day * DAY + 12 * MINUTE);
    }
    const now = await t.stateOf();
    expect(now?.state === 'broken' || typeof now?.until === 'string').toBe(true);
  });

  test('TC-188-24: 止まったあとに販売をやめた商品も、ファイルが戻れば、売上を待たせない', async () => {
    const t = await setup('locked');
    await t.buyAt(HOUR);
    const kept = t.files.get(t.paid) ?? '';
    t.files.delete(t.paid);
    await untilStopped(t);
    await t.core.stopProduct(t.developer, t.game.id, 'stage2');
    await t.patrol(2 * DAY);
    const held = async () => (await t.core.viewSales(t.developer.developerId)).held;
    expect(await held()).toBeGreaterThan(0);
    // 中身の違うファイルを置いただけでは、渡せるようになったとはみなさない。買った人にも知らせる。
    t.files.set(t.paid, await t.make('こわれた'));
    await t.patrol(3 * DAY);
    expect(await held()).toBeGreaterThan(0);
    expect(await t.troubles()).toHaveLength(1);
    t.files.set(t.paid, kept);
    await t.patrol(4 * DAY);
    expect(await held()).toBe(0);
  });

  test('TC-188-25: 運営が売らないと決めた商品も、ファイルが取れるようになれば、売上を待たせない。売り始めもしない', async () => {
    const t = await setup('locked');
    await t.buyAt(HOUR);
    t.failing.add(t.paid);
    for (const day of [1, 2, 3, 4, 8]) await t.patrol(day * DAY);
    const held = async () => (await t.core.viewSales(t.developer.developerId)).held;
    expect(await held()).toBeGreaterThan(0);
    await t.after(8 * DAY + HOUR, async () => t.core.decideCheck(await t.productId(), false, by()));
    t.failing.clear();
    for (const day of [9, 10]) await t.patrol(day * DAY);
    expect(await held()).toBe(0);
    expect(await t.stateNow()).not.toBe('passed');
  });

  test('TC-188-26: 名前の一覧だけを直して頼み直しても、動けばまた売る', async () => {
    const apply = `
      const list = await fetch('data/list.json').then((file) => file.json());
      const paid = items.some(({ id }) => id === 'stage2')
        ? await fetch(list.stage2).then((file) => file.json()) : null;
      text('stage', paid ? paid.title + 'で遊べます' : 'ステージ1だけ');`;
    const html = gameHtml({ apply }).replace('function show(items)', 'async function show(items)');
    const extra = { 'data/list.json': '{"stage2":"data/stage2.json"}' };
    const t = await setup('plain', { html, extra });
    t.files.delete(t.paid);
    await untilStopped(t);
    const again = (ms: number) =>
      t.after(ms, async () => {
        await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
        await t.core.runChecks();
      });
    // 直さずに頼み直したときは、変わっていないと伝える。メールは重ねない。
    await again(DAY + 2 * HOUR);
    expect(await t.stateOf()).toMatchObject({ state: 'broken', note: 'same_content' });
    expect(await t.stops()).toHaveLength(1);
    t.files.set(t.at('data/list.json'), '{"stage2":"data/new.json"}');
    t.files.set(t.at('data/new.json'), STAGE);
    await again(DAY + 3 * HOUR);
    expect(await t.stateNow()).toBe('passed');
    const { pathname } = new URL(t.at('data/new.json'));
    expect((await t.watch())?.files.map(({ path }) => path)).toEqual([pathname]);
  });

  test('TC-188-27: コードがページの中にあれば、ほかのスクリプトがなくても、サイトごと落ちているとはみなさない', async () => {
    const html = pageOf('plain').replace('</body>', '<script src="stats.js"></script></body>');
    const t = await setup('plain', { html, extra: { 'stats.js': '0;' } });
    t.files.delete(t.at('stats.js'));
    t.files.delete(t.paid);
    await untilStopped(t);
  });

  test('TC-188-28: しばらく売れていない商品で、ページだけが先に変わっていても、ファイルを見張り続ける', async () => {
    const t = await setup('plain');
    t.files.set(t.at(''), `${pageOf('plain')}<!-- 2 -->`);
    await t.patrol(40 * DAY);
    t.files.delete(t.paid);
    await untilStopped(t, 41 * DAY);
  });

  test('TC-188-29: 途中で止まったワーカーの分も、次に見る', async () => {
    const t = await setup('plain');
    t.files.delete(t.paid);
    await t.patrol(DAY);
    const stop = new AbortController();
    stop.abort();
    await t.after(DAY + 11 * MINUTE, () => t.core.runChecks({ signal: stop.signal }));
    expect(await t.stateNow()).toBe('passed');
    await t.tick(DAY + 25 * MINUTE);
    expect(await t.stateNow()).toBe('broken');
  });

  test('TC-188-30: 見張りを始める前から売っていた商品も、次の見回りから見張る', async () => {
    const t = await setup('locked');
    await t.db
      .delete(schema.fileWatches)
      .where(eq(schema.fileWatches.productId, await t.productId()));
    await t.patrol(DAY);
    const { pathname } = new URL(t.paid);
    expect((await t.watch())?.files.map(({ path }) => path)).toEqual([pathname]);
    t.files.delete(t.paid);
    await untilStopped(t, 2 * DAY);
  });

  test('TC-188-31: たくさんの商品のファイルが一度に変わっても、決まらないまま動かし続けない', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `p${i}`);
    const apply = `const out = [];
      for (const { id } of items) {
        if (/^p[0-9]$/.test(id)) out.push((await fetch('data/' + id + '.json').then((file) => file.json())).title);
      }
      text('stage', out.length ? out.join('と') + 'で遊べます' : 'ステージ1だけ');`;
    const buttons = ids.map(
      (id) =>
        `<button id="buy-${id}" onclick="gameShop.buy('${id}').then(async (ok) => { if (ok) show(await gameShop.items()); })">買う${id}</button>`,
    );
    const html = gameHtml({ apply, extra: buttons.join('') }).replace(
      'function show(items)',
      'async function show(items)',
    );
    const runner = new PracticeRunner({ globalName: 'gameShop' });
    const t = await setup('plain', { rules: { runner, perDay: 1 } });
    await t.core.putCatalog(t.developer, t.game.id, {
      items: Object.fromEntries(ids.map((id) => [id, { name: id }])),
      products: Object.fromEntries(ids.map((id) => [id, { name: `品${id}`, price: 100 }])),
    });
    t.files.set(t.at(''), html);
    for (const id of ids) t.files.set(t.at(`data/${id}.json`), `{"title":"x${id}"}`);
    await t.tryOut(...ids);
    for (const day of [1, 2, 3]) await t.patrol(day * DAY);
    const run = vi.spyOn(runner, 'run').mockRejectedValue(new Error('crashed'));
    for (const id of ids) t.files.set(t.at(`data/${id}.json`), 'こわれた');
    const stop = new AbortController();
    await t.after(4 * DAY, async () => {
      await t.core.watchPages({ restMs: 0 });
      const onStep = () => void (run.mock.calls.length > 20 && stop.abort());
      await t.core.runChecks({ signal: stop.signal, onStep }).catch(() => null);
    });
    expect(stop.signal.aborted).toBe(false);
  });

  const asyncShow = (apply: string) =>
    gameHtml({ apply }).replace('function show(items)', 'async function show(items)');
  /** 持っていない品のファイルも、まとめて頼むゲーム。 */
  const greedy = (names: string[], text = "got.join('と')") =>
    asyncShow(`const got = [];
      for (const name of ${JSON.stringify(names)}) {
        const file = items.length ? await gameShop.open('data/' + name + '.json.lock').catch(() => null) : null;
        if (file) got.push((await file.json()).title);
      }
      text('stage', got.length ? ${text} + 'で遊べます' : 'ステージ1だけ');`);
  const recheck = async (t: Set, ms: number) =>
    t.after(ms, async () => {
      await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
      await t.core.runChecks();
    });
  /** 商品で渡す品を変える。 */
  const regrant = (t: Set, ...ids: ('stage2' | 'sword')[]) =>
    t.core.putCatalog(t.developer, t.game.id, {
      items: { stage2: { name: 'ステージ2' }, sword: { name: '剣' } },
      products: {
        stage2: {
          ...{ name: 'ステージ2', price: 300 },
          grants: Object.fromEntries(ids.map((id) => [id, 1])),
        },
      },
    });

  /** 剣も付く商品を売ったあと、剣を外したところ。 */
  async function withoutSword() {
    const t = await setup('locked');
    t.files.set(t.at(''), greedy(['stage2', 'sword']));
    t.files.set(t.at('data/sword.json.lock'), await t.make('{"title":"剣"}', 'sword'));
    await regrant(t, 'stage2', 'sword');
    await recheck(t, MINUTE);
    expect((await t.watch())?.files).toHaveLength(2);
    await regrant(t, 'stage2');
    await recheck(t, HOUR);
    expect(await t.stateNow()).toBe('passed');
    t.judged.mockClear();
    return t;
  }

  test('TC-188-32: 商品から外した品のファイルが変わっても、いまの商品は止めない', async () => {
    const t = await withoutSword();
    const { pathname } = new URL(t.paid);
    expect((await t.watch())?.files.map(({ path }) => path)).toEqual([pathname]);
    t.files.set(t.at('data/sword.json.lock'), await t.make('{"title":"新しい剣"}', 'sword'));
    await t.patrol(DAY);
    await t.tick(DAY + 11 * MINUTE);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    expect(t.judged).not.toHaveBeenCalled();
  });

  test('TC-188-33: 商品の内容を変えたあとでページが壊れたら、1回の確認で止める', async () => {
    const t = await withoutSword();
    t.files.set(
      t.at(''),
      greedy(['stage2', 'sword'], "''").replace("+ 'で遊べます'", "+ 'ステージ1だけ'"),
    );
    for (const day of [1, 2, 3]) await t.patrol(day * DAY);
    expect(await t.stateNow()).toBe('broken');
    expect(t.judged).toHaveBeenCalledTimes(1);
  });

  test.each(['名前を変えた', '毎回変わる印を付けている'])(
    'TC-188-34: 画面の変わらないファイルでも、AI の確認を毎日は繰り返さない: %s',
    async (how) => {
      const isNamed = how === '名前を変えた';
      const page = (name: string) =>
        asyncShow(`const has = items.some(({ id }) => id === 'stage2');
          if (has) await fetch('${name}'${isNamed ? '' : " + '?v=' + Date.now()"}).catch(() => null);
          text('stage', has ? 'ステージ2で遊べます' : 'ステージ1だけ');`);
      const t = await setup('plain', { html: page('data/stage2.json') });
      if (isNamed) {
        t.files.delete(t.paid);
        t.files.set(t.at('data/new.json'), STAGE);
        t.files.set(t.at(''), page('data/new.json'));
      } else t.files.set(t.paid, '{"title":"夜の城"}');
      for (const day of [1, 2, 3, 4]) {
        await t.patrol(day * DAY);
        await t.tick(day * DAY + 11 * MINUTE);
      }
      expect(t.judged).toHaveBeenCalledTimes(1);
      expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
      expect((await t.watch())?.files).toHaveLength(1);
    },
  );

  test.each(KINDS)(
    'TC-188-35: 新しい名前のファイルを後から公開しても、頼み直せばまた売る: %s',
    async (kind) => {
      const t = await setup(kind);
      t.files.delete(t.paid);
      await untilStopped(t);
      t.files.set(t.at(''), pageOf(kind, 'data/new.json'));
      await t.patrol(2 * DAY);
      expect(await t.stateNow()).toBe('broken');
      t.files.set(t.nameOf('data/new.json'), await t.make(STAGE));
      await recheck(t, 2 * DAY + HOUR);
      expect(await t.stateNow()).toBe('passed');
      const { pathname } = new URL(t.nameOf('data/new.json'));
      expect((await t.watch())?.files.map(({ path }) => path)).toEqual([pathname]);
    },
  );

  test('TC-188-36: 1回では見終わらないサイトでも、どのファイルも正常なら、売り続ける', async () => {
    const names = Array.from({ length: 14 }, (_, i) => `data/m${i}.json`);
    const html = asyncShow(`
      const paid = items.some(({ id }) => id === 'stage2')
        ? await Promise.all(${JSON.stringify(names)}.map((name) => fetch(name).then((file) => file.json())))
        : null;
      text('stage', paid ? paid.map(({ title }) => title).join('') + 'で遊べます' : 'ステージ1だけ');`);
    const extra = Object.fromEntries(names.map((name, i) => [name, `{"title":"${i}"}`]));
    const t = await setup('plain', { html, extra });
    t.state.slow = 5000;
    for (let day = 1; day <= 8; day += 1) {
      await t.patrol(day * DAY);
      expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    }
  });

  test('TC-188-37: 渡せないまま商品の内容を変えても、自動では片付けず、人が見る', async () => {
    const t = await setup('locked', { html: greedy(['stage2', 'sword']) });
    await t.buyAt(HOUR);
    const kept = t.files.get(t.paid) ?? '';
    t.files.delete(t.paid);
    await untilStopped(t);
    t.files.set(t.at('data/sword.json.lock'), await t.make('{"title":"剣"}', 'sword'));
    await regrant(t, 'sword');
    await recheck(t, DAY + HOUR);
    const held = async () => (await t.core.viewSales(t.developer.developerId)).held;
    expect(await held()).toBeGreaterThan(0);
    expect(await t.stateNow()).toBe('review');
    expect((await t.todos())[0]).toMatchObject({ cause: 'files_left' });
    // 前のファイルが戻れば、人を待たずに片付く。
    t.files.set(t.paid, kept);
    for (const day of [2, 3]) await t.patrol(day * DAY);
    expect(await t.stateNow()).toBe('passed');
    expect(await held()).toBe(0);
  });

  test('TC-188-38: 取れないまま運営が売らないと決めた商品の売上は、取れるようになるまで待たせる', async () => {
    const t = await setup('locked');
    await t.buyAt(HOUR);
    t.failing.add(t.paid);
    for (const day of [1, 2, 3, 4]) await t.patrol(day * DAY);
    await t.after(4 * DAY + HOUR, async () => t.core.decideCheck(await t.productId(), false, by()));
    const held = async () => (await t.core.viewSales(t.developer.developerId)).held;
    expect(await held()).toBeGreaterThan(0);
    expect(await t.troubles()).toHaveLength(1);
    // もう知らせてあるので、24時間たっても重ねて送らない。
    t.failing.clear();
    t.files.delete(t.paid);
    for (const day of [5, 6, 7]) await t.patrol(day * DAY);
    expect(await t.troubles()).toHaveLength(1);
  });

  test('TC-188-39: 運営が「取れなくてもよい」と決めても、いちど直れば、次に取れなくなったときはまた人に回す', async () => {
    const t = await setup('locked');
    t.failing.add(t.paid);
    for (const day of [1, 2, 3, 4]) await t.patrol(day * DAY);
    await t.after(4 * DAY + HOUR, async () => t.core.decideCheck(await t.productId(), true, by()));
    for (const day of [5, 8, 12]) await t.patrol(day * DAY);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until: null });
    t.failing.clear();
    await t.patrol(13 * DAY);
    t.failing.add(t.paid);
    for (const day of [14, 15, 16, 17.1]) await t.patrol(day * DAY);
    expect(await t.stateOf()).toMatchObject({ until: expect.any(String) as string });
  });

  test('TC-188-40: 販売をやめている間にファイルが戻った商品は、再開すればそのまま売れる', async () => {
    const t = await setup('locked');
    const kept = t.files.get(t.paid) ?? '';
    t.files.delete(t.paid);
    await untilStopped(t);
    await t.core.stopProduct(t.developer, t.game.id, 'stage2');
    t.files.set(t.paid, kept);
    await t.patrol(2 * DAY);
    await t.core.resumeProduct(t.developer, t.game.id, 'stage2');
    await t.patrol(3 * DAY);
    expect(await t.stateNow()).toBe('passed');
  });

  test('TC-188-41: なくなったファイルが、2回目には取れるかも分からなくなっても、「使えない」を待たせ続けない', async () => {
    const t = await setup('locked');
    t.files.delete(t.paid);
    await t.patrol(DAY);
    const [made] = await t.after(DAY + MINUTE, () => t.report());
    await t.tick(DAY + 2 * MINUTE);
    t.failing.add(t.paid);
    await t.tick(DAY + 11 * MINUTE);
    for (const hours of [1, 3]) await t.tick(DAY + hours * HOUR);
    expect(await t.reportState(made)).not.toBe('checking');
  });

  test('TC-188-42: 使えないと分かったわけではなく、人が見なかっただけの商品では、買った人に知らせない', async () => {
    const t = await setup('locked');
    await t.buyAt(HOUR);
    t.judged.mockImplementation((_, seen) =>
      Promise.resolve({
        answer: seen.map(({ product }) => ({ product, verdict: 'unsure', reason: null })),
        cost: 0,
      }),
    );
    t.files.set(t.at(''), `${pageOf('locked')}<!-- 2 -->`);
    t.files.set(t.paid, await t.make('{"title":"夜の城"}'));
    for (const day of [1, 4.1, 5.2, 6.3]) await t.patrol(day * DAY);
    expect(await t.stateNow()).toBe('review');
    expect((await t.core.viewSales(t.developer.developerId)).held).toBeGreaterThan(0);
    expect(await t.troubles()).toHaveLength(0);
  });

  test('TC-188-43: ゲームの本体を別のサイトから読むページは、手元のスクリプトがなくても、落ちているとはみなさない', async () => {
    const isBare = async (html: string) => {
      const body = new TextEncoder().encode(html);
      const page = 'https://game.example/';
      const read = (url: string) =>
        Promise.resolve(url === page ? { body, contentType: 'text/html' } : null);
      return (await collectFiles(read, page, [])).isBare;
    };
    const own = '<script src="game.js"></script>';
    expect(await isBare(own)).toBe(true);
    expect(await isBare(`<script src="https://cdn.example/game.js"></script>${own}`)).toBe(false);
    expect(await isBare(`<script>start()</script>${own}`)).toBe(false);
  });

  /** AI が決められないと答えるようにする。 */
  const unsure = (t: Set) =>
    t.judged.mockImplementation((_, seen) =>
      Promise.resolve({
        answer: seen.map(({ product }) => ({ product, verdict: 'unsure', reason: null })),
        cost: 0,
      }),
    );
  const decide = (t: Set, ms: number, sell: boolean) =>
    t.after(ms, async () => t.core.decideCheck(await t.productId(), sell, by()));
  const heldNow = async (t: Set) => (await t.core.viewSales(t.developer.developerId)).held;

  test('TC-188-44: 運営が売らないと決めた商品は、何も直さずに頼み直しても、売り始めない', async () => {
    const t = await setup('locked');
    await t.buyAt(HOUR);
    unsure(t);
    t.files.set(t.at(''), `${pageOf('locked')}<!-- 2 -->`);
    t.files.set(t.paid, await t.make('{"title":"夜の城"}'));
    await t.patrol(DAY);
    await decide(t, DAY + HOUR, false);
    t.judged.mockRestore();
    await recheck(t, DAY + 2 * HOUR);
    expect(await t.stateOf()).toMatchObject({ state: 'broken', note: 'same_content' });
    expect(await heldNow(t)).toBeGreaterThan(0);
  });

  test('TC-188-45: 変わったファイルを運営が通したら、それをもとに見張る。あとで別のわけで止めても、売上は待たせない', async () => {
    const t = await setup('locked');
    await t.buyAt(HOUR);
    unsure(t);
    t.files.set(t.at(''), `${pageOf('locked')}<!-- 2 -->`);
    t.files.set(t.paid, await t.make('{"title":"夜の城"}'));
    await t.patrol(DAY);
    await decide(t, DAY + HOUR, true);
    const asked = t.judged.mock.calls.length;
    for (const day of [2, 3]) await t.patrol(day * DAY);
    expect(t.judged.mock.calls).toHaveLength(asked);
    await t.db
      .update(schema.productChecks)
      .set({ reviewSince: new Date(), reviewCause: 'reported' });
    await decide(t, 4 * DAY, false);
    expect(await heldNow(t)).toBe(0);
  });

  test('TC-188-46: 名前の変わったファイルを運営が通したら、新しいほうを見張る', async () => {
    const t = await setup('locked');
    unsure(t);
    t.files.delete(t.paid);
    const renamed = t.nameOf('data/new.json');
    t.files.set(renamed, await t.make(STAGE));
    t.files.set(t.at(''), pageOf('locked', 'data/new.json'));
    await t.patrol(DAY);
    await t.tick(DAY + 11 * MINUTE);
    await decide(t, DAY + HOUR, true);
    expect((await t.watch())?.files.map(({ path }) => path)).toEqual([new URL(renamed).pathname]);
    t.judged.mockRestore();
    t.files.delete(renamed);
    await untilStopped(t, 2 * DAY);
  });

  test('TC-188-47: ファイルが戻っていれば、動かないわけをファイルのせいにしない', async () => {
    const t = await setup('locked');
    const kept = t.files.get(t.paid) ?? '';
    t.files.delete(t.paid);
    await untilStopped(t);
    t.files.set(t.paid, kept);
    t.files.set(
      t.at(''),
      pageOf('locked').replace("paid ? paid.title + 'で遊べます'", "false ? ''"),
    );
    await t.patrol(2 * DAY);
    const now = await t.stateOf();
    expect(now?.state).toBe('broken');
    expect(now?.reason).not.toBe('files_missing');
  });

  test('TC-188-48: 止まった商品の名前だけを変えて、ファイルを直したときは、人を待たない', async () => {
    const t = await setup('locked');
    t.files.delete(t.paid);
    await untilStopped(t);
    t.files.set(t.paid, await t.make('{"title":"夜の城"}'));
    await t.core.putCatalog(t.developer, t.game.id, {
      items: { stage2: { name: 'ステージ2' } },
      products: { stage2: { name: '夜のステージ', price: 300, grants: { stage2: 1 } } },
    });
    await recheck(t, 2 * DAY);
    expect(await t.stateNow()).toBe('passed');
  });

  const rename = (t: Set) =>
    t.core.putCatalog(t.developer, t.game.id, {
      items: { stage2: { name: 'ステージ2' } },
      products: { stage2: { name: '夜のステージ', price: 300, grants: { stage2: 1 } } },
    });
  /** なくても画面の変わらないファイルも、買った人に渡すゲーム。 */
  const both = pageOf('locked').replace(
    ': null;',
    `: null;
    if (paid) await gameShop.open('data/map.json.lock').catch(() => null);`,
  );
  /** 買った人がいて、2つのファイルのうち地図がなくなり、止まったところ。 */
  const withoutMap = async () => {
    const t = await setup('locked', { html: both });
    const map = t.at('data/map.json.lock');
    t.files.set(map, await t.make('{}'));
    await t.core.repeatCheck(await t.productId(), by());
    await t.core.runChecks();
    await t.buyAt(HOUR);
    t.files.delete(map);
    await untilStopped(t);
    return { t, map };
  };

  test.each(['元の中身に戻す', '別の中身に直す'])(
    'TC-188-49: 運営が売らないと決めたあとでも、ファイルを直して頼めば、また売る: %s',
    async (how) => {
      const t = await setup('locked');
      await t.buyAt(HOUR);
      const kept = t.files.get(t.paid) ?? '';
      t.files.delete(t.paid);
      await untilStopped(t);
      await t.core.objectToCheck(t.developer, t.game.id, 'stage2');
      await decide(t, DAY + HOUR, false);
      await recheck(t, DAY + 2 * HOUR);
      expect(await t.stateOf()).toMatchObject({ state: 'broken', note: 'same_content' });
      const mended = how === '元の中身に戻す' ? kept : await t.make('{"title":"夜の城"}');
      t.files.set(t.paid, mended);
      await recheck(t, DAY + 3 * HOUR);
      expect(await t.stateNow()).toBe('passed');
      expect(await heldNow(t)).toBe(0);
    },
  );

  test('TC-188-50: 商品の名前を変えても、ファイルを渡せないままなら、自動では売らず、売上も待たせる', async () => {
    const { t } = await withoutMap();
    await rename(t);
    await recheck(t, DAY + HOUR);
    await t.patrol(3 * DAY);
    expect(await t.stateNow()).toBe('review');
    expect(await heldNow(t)).toBeGreaterThan(0);
  });

  test('TC-188-51: 1回では見終わらない数の商品を頼まれても、残りを続きで見直す', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `p${i}`);
    const apply = `
      const list = await fetch('data/list.json').then((file) => file.json());
      const out = [];
      for (const { id } of items) {
        if (/^p[0-9]+$/.test(id)) out.push((await fetch(list.dir + id + '.json').then((file) => file.json())).title);
      }
      text('stage', out.length ? out.join('と') + 'で遊べます' : 'ステージ1だけ');`;
    const buttons = ids.map(
      (id) =>
        `<button id="buy-${id}" onclick="gameShop.buy('${id}').then(async (ok) => { if (ok) show(await gameShop.items()); })">買う${id}</button>`,
    );
    const page = gameHtml({ apply })
      .replace('function show(items)', 'async function show(items)')
      .replace('</body>', `${buttons.join('')}</body>`);
    const t = await setup('plain', { rules: { perDay: 50 } });
    await t.core.putCatalog(t.developer, t.game.id, {
      items: Object.fromEntries(ids.map((id) => [id, { name: id }])),
      products: Object.fromEntries(ids.map((id) => [id, { name: `品${id}`, price: 100 }])),
    });
    const put = (dir: string) => {
      t.files.set(t.at('data/list.json'), `{"dir":"${dir}/"}`);
      for (const id of ids) t.files.set(t.at(`${dir}/${id}.json`), `{"title":"x${id}"}`);
    };
    t.files.set(t.at(''), page);
    put('data');
    await t.tryOut(...ids);
    for (const day of [1, 2]) await t.patrol(day * DAY);
    const states = async () => {
      const found = (await t.core.viewChecks(t.game.id)) ?? {};
      return [...new Set(ids.map((id) => found[id]?.state))];
    };
    expect(await states()).toEqual(['passed']);
    for (const id of ids) t.files.delete(t.at(`data/${id}.json`));
    await t.patrol(3 * DAY);
    for (const minutes of [11, 30]) await t.tick(3 * DAY + minutes * MINUTE);
    expect(await states()).toEqual(['broken']);
    put('new');
    const own = await Promise.all(ids.map((id) => t.productId(id)));
    await t.after(3 * DAY + 2 * HOUR, async () => {
      // 頼める回数には上限があるので、1つだけ頼み、残りは頼んだことにする。
      const asked = { note: null, askedAt: new Date() };
      await t.db
        .update(schema.productChecks)
        .set(asked)
        .where(inArray(schema.productChecks.productId, own));
      await t.core.recheckProduct(t.developer, t.game.id, 'p0');
      await t.core.runChecks();
    });
    await t.tick(3 * DAY + 8 * HOUR);
    expect(await states()).toEqual(['passed']);
  });

  test('TC-188-52: ファイルがないと分かったばかりで、別のわけで運営が通しても、ファイルは見張り続ける', async () => {
    const t = await setup('locked');
    t.files.delete(t.paid);
    await t.patrol(DAY);
    await t.db
      .update(schema.productChecks)
      .set({ reviewSince: new Date(), reviewCause: 'developer_objects' });
    await decide(t, DAY + MINUTE, true);
    expect(await t.stateNow()).toBe('passed');
    await t.tick(DAY + 11 * MINUTE);
    expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'files_missing' });
  });

  test('TC-188-53: 確かめている間に運営が売れない品と決めたら、ファイルのわけで上書きしない', async () => {
    const { t, map } = await withoutMap();
    await rename(t);
    await t.db.update(schema.productChecks).set({ reviewSince: new Date(), reviewCause: 'x' });
    const productId = await t.productId();
    t.judged.mockImplementationOnce(async (_, seen) => {
      await t.core.decideCheck(productId, false, by(), {
        note: { because: 'cashable', advice: '' },
      });
      return {
        answer: seen.map(({ product }) => ({ product, verdict: 'works' as const, reason: null })),
        cost: 0,
      };
    });
    await recheck(t, DAY + HOUR);
    expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'cashable' });
    t.files.set(map, await t.make('{}'));
    await t.patrol(2 * DAY);
    expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'cashable' });
  });

  test('TC-188-54: 直しかけのファイルを消して元に戻した商品は、もう売らなくても、売上を待たせない', async () => {
    const t = await setup('locked');
    await t.buyAt(HOUR);
    const kept = t.files.get(t.paid) ?? '';
    t.files.delete(t.paid);
    await untilStopped(t);
    unsure(t);
    const renamed = t.nameOf('data/new.json');
    t.files.set(renamed, await t.make('{"title":"夜の城"}'));
    t.files.set(t.at(''), pageOf('locked', 'data/new.json'));
    await recheck(t, DAY + HOUR);
    expect(await heldNow(t)).toBeGreaterThan(0);
    t.files.delete(renamed);
    t.files.set(t.paid, kept);
    await t.core.stopProduct(t.developer, t.game.id, 'stage2');
    await t.patrol(2 * DAY);
    expect(await heldNow(t)).toBe(0);
  });

  test('TC-188-55: 止まったあとで商品の名前も変えた商品を運営が通したら、新しいファイルを見張る', async () => {
    const t = await setup('locked');
    t.files.delete(t.paid);
    await untilStopped(t);
    unsure(t);
    const renamed = t.nameOf('data/new.json');
    t.files.set(renamed, await t.make(STAGE));
    t.files.set(t.at(''), pageOf('locked', 'data/new.json'));
    await rename(t);
    await recheck(t, DAY + HOUR);
    await t.db.update(schema.productChecks).set({ reviewSince: new Date(), reviewCause: 'x' });
    await decide(t, DAY + 2 * HOUR, true);
    t.judged.mockRestore();
    t.files.delete(renamed);
    await t.patrol(2 * DAY);
    await t.tick(2 * DAY + 11 * MINUTE);
    expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'files_missing' });
  });

  test('TC-188-56: 元のファイルが戻れば、ページが壊れていて売れなくても、売上は待たせない', async () => {
    const t = await setup('locked');
    await t.buyAt(HOUR);
    const kept = t.files.get(t.paid) ?? '';
    t.files.delete(t.paid);
    await untilStopped(t);
    t.files.set(t.paid, kept);
    t.files.set(
      t.at(''),
      pageOf('locked').replace("paid ? paid.title + 'で遊べます'", "false ? ''"),
    );
    await t.patrol(2 * DAY);
    expect(await t.stateNow()).toBe('broken');
    expect(await heldNow(t)).toBe(0);
  });

  /** 確かめている間に、運営が売らないと決める。確かめた結果は「動く」。 */
  const refuseMeanwhile = async (t: Set) => {
    const productId = await t.productId();
    await t.db.update(schema.productChecks).set({ reviewSince: new Date(), reviewCause: 'x' });
    t.judged.mockImplementationOnce(async (_, seen) => {
      await t.core.decideCheck(productId, false, by());
      return {
        answer: seen.map(({ product }) => ({ product, verdict: 'works' as const, reason: null })),
        cost: 0,
      };
    });
    await recheck(t, DAY + HOUR);
  };

  test('TC-188-57: AIが確かめている間に運営が売らないと決めたら、AIの答えで上書きしない', async () => {
    const { t, map } = await withoutMap();
    await rename(t);
    await refuseMeanwhile(t);
    expect(await t.stateOf()).toMatchObject({ state: 'broken', byPerson: true });
    t.files.set(map, await t.make('{}'));
    await t.patrol(2 * DAY);
    expect(await t.stateOf()).toMatchObject({ state: 'broken', byPerson: true });

    const paged = await setup('locked');
    paged.files.set(paged.at(''), `${pageOf('locked')}<!-- 2 -->`);
    await refuseMeanwhile(paged);
    expect(await paged.stateOf()).toMatchObject({ state: 'broken', byPerson: true });
  });

  test.each(['見回り', '開発者の頼み'])(
    'TC-188-58: 前の手順で動かしている間に運営が売らないと決めたら、その仕事では売り始めない: %s',
    async (how) => {
      const t = await setup('locked');
      await t.buyAt(HOUR);
      t.files.delete(t.paid);
      await untilStopped(t);
      await t.core.objectToCheck(t.developer, t.game.id, 'stage2');
      t.files.set(t.paid, await t.make('{"title":"夜の城"}'));
      const productId = await t.productId();
      const runs = vi.spyOn(PracticeRunner.prototype, 'run');
      runs.mockImplementationOnce(async function (this: PracticeRunner, request) {
        await t.core.decideCheck(productId, false, by());
        return this.run(request);
      });
      if (how === '見回り') await t.patrol(2 * DAY);
      else await recheck(t, DAY + HOUR);
      runs.mockRestore();
      expect(await t.stateOf()).toMatchObject({ state: 'broken', byPerson: true });
      await t.patrol(3 * DAY);
      expect(await t.stateOf()).toMatchObject({ state: 'broken', byPerson: true });
      expect(await heldNow(t)).toBeGreaterThan(0);
    },
  );

  test('TC-188-59: 変わったファイルを運営が通しても、その直前になくなった別のファイルは見張り続ける', async () => {
    const t = await setup('locked', { html: both });
    const map = t.at('data/map.json.lock');
    t.files.set(map, await t.make('{}'));
    await t.core.repeatCheck(await t.productId(), by());
    await t.core.runChecks();
    unsure(t);
    t.files.set(t.at(''), `${both}<!-- 2 -->`);
    t.files.set(map, await t.make('{"a":1}'));
    await t.patrol(DAY);
    t.files.delete(t.paid);
    await t.patrol(2 * DAY);
    await decide(t, 2 * DAY + MINUTE, true);
    expect(await t.stateNow()).toBe('passed');
    await t.tick(2 * DAY + 11 * MINUTE);
    expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'files_missing' });
  });

  test('TC-188-60: いちど断った商品を動かし直している間に、運営がもう一度断っても、売り始めない', async () => {
    const t = await setup('locked');
    await t.buyAt(HOUR);
    t.files.delete(t.paid);
    await untilStopped(t);
    await t.core.objectToCheck(t.developer, t.game.id, 'stage2');
    await decide(t, DAY + HOUR, false);
    t.files.set(t.paid, await t.make('{"title":"夜の城"}'));
    await t.core.objectToCheck(t.developer, t.game.id, 'stage2');
    const productId = await t.productId();
    const runs = vi.spyOn(PracticeRunner.prototype, 'run');
    runs.mockImplementationOnce(async function (this: PracticeRunner, request) {
      await t.core.decideCheck(productId, false, by());
      return this.run(request);
    });
    await recheck(t, DAY + 2 * HOUR);
    expect(runs).toHaveBeenCalled();
    runs.mockRestore();
    expect(await t.stateOf()).toMatchObject({ state: 'broken', byPerson: true });
    expect(await heldNow(t)).toBeGreaterThan(0);
  });

  test('TC-188-61: 運営が通した中身は、ほかのファイルがない間でも、もとになる。あとで断っても、売上は待たせない', async () => {
    const t = await setup('locked', { html: both });
    const map = t.at('data/map.json.lock');
    t.files.set(map, await t.make('{}'));
    await t.core.repeatCheck(await t.productId(), by());
    await t.core.runChecks();
    await t.buyAt(HOUR);
    unsure(t);
    const kept = t.files.get(t.paid) ?? '';
    t.files.set(t.at(''), `${both}<!-- 2 -->`);
    t.files.set(map, await t.make('{"a":1}'));
    await t.patrol(DAY);
    t.files.delete(t.paid);
    await t.patrol(2 * DAY);
    await decide(t, 2 * DAY + MINUTE, true);
    t.files.set(t.paid, kept);
    await t.tick(2 * DAY + 11 * MINUTE);
    await t.db.update(schema.productChecks).set({ reviewSince: new Date(), reviewCause: 'x' });
    await decide(t, 3 * DAY, false);
    expect(await heldNow(t)).toBe(0);
  });

  test('TC-188-62: 元のファイルが戻れば、直しかけのファイルがなく、ページも壊れていても、売上は待たせない', async () => {
    const t = await setup('locked');
    await t.buyAt(HOUR);
    const kept = t.files.get(t.paid) ?? '';
    t.files.delete(t.paid);
    await untilStopped(t);
    unsure(t);
    const renamed = t.nameOf('data/new.json');
    t.files.set(renamed, await t.make('{"title":"夜の城"}'));
    t.files.set(t.at(''), pageOf('locked', 'data/new.json'));
    await recheck(t, DAY + HOUR);
    t.judged.mockRestore();
    t.files.delete(renamed);
    t.files.set(t.paid, kept);
    t.files.set(
      t.at(''),
      pageOf('locked').replace("paid ? paid.title + 'で遊べます'", "false ? ''"),
    );
    await t.patrol(2 * DAY);
    expect(await t.stateNow()).toBe('broken');
    expect(await heldNow(t)).toBe(0);
  });

  test('TC-188-63: 売れない品として断ったあとは、前の「売らない」のあとのファイルの直しでは見直さない', async () => {
    const t = await setup('locked');
    t.files.delete(t.paid);
    await untilStopped(t);
    await t.core.objectToCheck(t.developer, t.game.id, 'stage2');
    await decide(t, DAY + HOUR, false);
    t.files.set(t.paid, await t.make('{"title":"夜の城"}'));
    unsure(t);
    t.files.set(t.at(''), `${pageOf('locked')}<!-- 2 -->`);
    await recheck(t, DAY + 2 * HOUR);
    await t.db.update(schema.productChecks).set({ reviewSince: new Date(), reviewCause: 'x' });
    const productId = await t.productId();
    const note = { because: 'cashable' as const, advice: '' };
    await t.after(DAY + 3 * HOUR, () => t.core.decideCheck(productId, false, by(), { note }));
    await recheck(t, DAY + 4 * HOUR);
    expect(await t.stateOf()).toMatchObject({
      ...{ state: 'broken', reason: 'cashable', note: 'same_content', inReview: false },
    });
  });
});

import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { BROKEN_REASONS } from '@game-api/checks';
import { lockFile } from '@game-api/contracts/locked';
import { schema } from '@game-api/db';
import { by, payoutRules } from './support/harness.ts';
import {
  MINUTE,
  HOUR,
  DAY,
  OTHER,
  STAGE,
  ORDINARY,
  KINDS,
  pageOf,
  setup,
  untilStopped,
  type Body,
  type Set,
} from './support/file-watch.ts';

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

  test('TC-188-14: ゲームのサイトそのものが消えたら、2回目で止める', async () => {
    const t = await setup('locked');
    const { game: other } = await t.newGame();
    t.files.clear();
    await t.patrol(DAY);
    expect(await t.stateNow()).toBe('passed');
    // ほかのゲームは、そのあとも開けている。
    const now = new Date(t.startedAt + DAY + HOUR);
    await t.db
      .insert(schema.gamePages)
      .values({ gameId: other.id, hash: 'x', seenAt: now, lookedAt: now });
    await t.patrol(2 * DAY);
    expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'page_unreachable' });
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
});

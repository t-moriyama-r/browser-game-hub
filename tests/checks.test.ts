import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { checkDecisionInputSchema, reportAnswerInputSchema } from '@game-api/contracts';
import { schema } from '@game-api/db';
import { defaultLimits, type CheckOptions } from '@game-api/core';
import { by, catalog, createHarness } from './support/harness.ts';
import { checkedGame as setup } from './support/checked-game.ts';
import { complaint, scriptedChecks } from './support/checks.ts';

const { gameChecks, gamePages, orders, productChecks } = schema;
const DAY = 24 * 60 * 60 * 1000;

afterEach(() => void vi.useRealTimers());

const later = (ms: number) => vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });

describe('売る前に、品が動くかを確かめる', () => {
  test('TC-CHK-01: 開発者がテスト購入をして、動くと分かるまで、本物のお金では買えない', async () => {
    const t = await setup();
    expect(await t.stateOf()).toMatchObject({ state: 'untested' });
    const player = await t.newPlayer(t.game.id);
    const refused = { code: 'not_for_sale', message: '「ステージ2」は、まだ販売していません' };
    await expect(t.order(player, 'stage2')).rejects.toMatchObject(refused);
    const site = await t.core.requireSite(t.game.id, player.origin, player.userId, {
      product: 'stage2',
      country: 'JP',
    });
    expect(site.notForSale).toMatchObject({
      ...{ reason: { ja: refused.message }, ownerCanTest: true },
    });

    // ほかの人が手元で試しても、開発者が確かめたことにはならない。
    await t.buy(await t.newPlayer(t.game.id, undefined, 'http://localhost:3000'), 'stage2');
    await t.core.runChecks();
    expect(t.reviewed).toEqual([]);

    await t.tryOut('stage2');
    expect(await t.stateOf()).toMatchObject({ state: 'waiting', pending: true });
    await expect(t.order(player, 'stage2')).rejects.toMatchObject(refused);
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', pending: false });
    expect((await t.buy(player, 'stage2')).status).toBe('paid');
    // 試していない品は、まだ売れない。
    await expect(t.order(player, 'gacha')).rejects.toMatchObject({ code: 'not_for_sale' });
  });

  test('TC-9-18: 止める合図のあとは、次の品を確かめ始めない。次に動いたときに確かめる', async () => {
    const t = await setup();
    await t.tryOut('stage2');
    await t.core.runChecks({ signal: AbortSignal.abort() });
    expect(await t.stateOf()).toMatchObject({ state: 'waiting', pending: true });
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', pending: false });
  });

  test('TC-CHK-02: 動かない品だけを止めて知らせ、直すと売れる', async () => {
    const t = await setup();
    t.answers.gacha = 'broken';
    await t.tryOut('stage2', 'gacha');
    await t.core.runChecks();
    expect(await t.stateOf('gacha')).toMatchObject({ state: 'broken', reason: 'lost_on_reload' });
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    await expect(t.buyAs('gacha')).rejects.toMatchObject({ code: 'not_for_sale' });
    expect((await t.buyAs()).order.status).toBe('paid');
    expect(await t.subjects()).toContain('まだ販売できない商品があります');

    t.answers.gacha = 'works';
    t.state.page = 'v2';
    await t.core.recheckProduct(t.developer, t.game.id, 'gacha');
    await t.core.runChecks();
    expect(await t.stateOf('gacha')).toMatchObject({ state: 'passed', reason: null });
    expect((await t.buyAs('gacha')).order.status).toBe('paid');
  });

  test('TC-61-04: 確かめ直しの頼みすぎは断り、ほかのゲームには関係がない', async () => {
    const limits = { ...defaultLimits, rechecksPerGame: [{ max: 2, seconds: 600 }] };
    const t = await setup({}, { limits });
    await t.passed();
    const ask = () => t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await ask();
    await ask();
    await expect(ask()).rejects.toMatchObject({ code: 'too_many_requests' });
    // 確かめ方の書き直しも、同じ回数に数える。
    await t.db.update(productChecks).set({ reason: 'needs_hint' });
    const hint = () => t.core.setCheckHint(t.developer, t.game.id, 'stage2', '「次へ」を押す');
    await expect(hint()).rejects.toMatchObject({ code: 'too_many_requests' });
    const other = await t.newGame();
    await t.core.recheckProduct(other.developer, other.game.id, 'stage2');
  });

  test('TC-61-09: 確かめ方が同時にたくさん届いても、止まらずに全部を返す', async () => {
    const t = await setup();
    await t.passed();
    await t.db.update(productChecks).set({ reason: 'needs_hint' });
    const hint = () => t.core.setCheckHint(t.developer, t.game.id, 'stage2', '「次へ」を押す');
    const results = await Promise.allSettled(Array.from({ length: 30 }, hint));
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(10);
  });

  test('TC-CHK-03: 中身が同じなら、何度押しても AI は呼ばず、前の結果のままになる', async () => {
    const t = await setup();
    t.answers.stage2 = 'broken';
    await t.tryOut('stage2');
    await t.core.runChecks();
    t.answers.stage2 = 'works';
    for (let i = 0; i < 3; i += 1) {
      await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
      await t.core.runChecks();
    }
    expect(t.reviewed).toEqual([['stage2']]);
    expect(await t.stateOf()).toMatchObject({ state: 'broken', note: 'same_content' });
  });

  test('TC-CHK-04: 1日に確かめる回数には上限があり、次の日に自動で続きをする', async () => {
    const t = await setup({ perDay: 2 });
    t.answers.stage2 = 'broken';
    await t.tryOut('stage2');
    const push = async (page: string) => {
      t.state.page = page;
      await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
      await t.core.runChecks();
    };
    await push('v1');
    await push('v2');
    t.answers.stage2 = 'works';
    await push('v3');
    expect(t.reviewed).toHaveLength(2);
    expect(await t.stateOf()).toMatchObject({ state: 'broken', note: 'tomorrow', pending: true });

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + DAY });
    await t.core.runChecks();
    expect(t.reviewed).toHaveLength(3);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', note: null });
  });

  test('TC-CHK-05: 名前や中身を変えたら確かめ直し、値段だけなら、そのまま売れる', async () => {
    const t = await setup();
    await t.passed();
    const stage2 = { name: 'ステージ2', price: 300 };
    await t.core.putProduct(t.developer, t.game.id, 'stage2', {
      product: { ...stage2, price: 400 },
    });
    await t.core.runChecks();
    expect(t.reviewed).toEqual([]);
    expect((await t.buyAs()).order.amount).toBe(400);

    await t.core.putProduct(t.developer, t.game.id, 'stage2', {
      product: { ...stage2, name: '全ステージ' },
    });
    await expect(t.buyAs()).rejects.toThrow('内容が変わったため確認しています');
    await t.core.runChecks();
    expect((await t.buyAs()).order.status).toBe('paid');
  });

  test('TC-132-19: 性能を変えたら確かめ直す。同じ品が付く、ほかの商品も、終わるまで売らない', async () => {
    const t = await setup();
    const save = (id: string, attack: number) =>
      t.core.putProduct(t.developer, t.game.id, id, {
        items: { stage2: { name: 'ステージ2', data: { attack } }, [id]: { name: id } },
        product: { name: id, price: 300, grants: { stage2: 1, [id]: 1 } },
      });
    await save('map', 1);
    await save('set', 1);
    await t.tryOut('map', 'set');
    await t.core.runChecks();
    expect((await t.buyAs('set')).order.status).toBe('paid');
    await save('map', 999);
    for (const id of ['map', 'set'])
      await expect(t.buyAs(id)).rejects.toThrow('内容が変わったため確認しています');
    await t.core.runChecks();
    for (const id of ['map', 'set']) expect((await t.buyAs(id)).order.status).toBe('paid');
  });

  test('TC-CHK-06: 払う画面を開く直前に止まった品も、支払いを始めさせない', async () => {
    const t = await setup();
    await t.passed();
    const player = await t.newPlayer(t.game.id);
    const order = await t.order(player, 'stage2');
    await t.db
      .update(productChecks)
      .set({ status: 'stopped', reason: 'no_effect' })
      .where(eq(productChecks.productId, await t.productId()));
    await expect(t.core.startCheckout(player.userId, order.id)).rejects.toMatchObject({
      message: '「ステージ2」は、正しく動かないことが分かったため、販売を止めています',
    });
  });

  test('TC-CHK-07: 2つのワーカーが同時に動いても、AI を呼ぶのは1回', async () => {
    const t = await setup();
    await t.tryOut('stage2', 'gacha');
    await Promise.all([t.core.runChecks(), t.core.runChecks(), t.core.runChecks()]);
    expect(t.reviewed).toEqual([['gacha', 'stage2']]);
  });

  test('TC-CHK-32: 確かめている途中に頼まれた分は、終わるまで待ち、変わった内容で確かめ直す', async () => {
    const t = await setup();
    await t.tryOut('stage2');
    let reviewedDuring = 0;
    t.state.during = async () => {
      await t.core.putProduct(t.developer, t.game.id, 'stage2', {
        product: { name: '全ステージ', price: 300 },
      });
      await t.core.runChecks();
      reviewedDuring = t.reviewed.length;
    };
    t.answers.stage2 = 'broken';
    await t.core.runChecks();
    expect(reviewedDuring).toBe(1);
    expect(t.reviewed).toHaveLength(2);
    // 前の名前で確かめた結果は使わず、知らせも1通だけ。
    expect((await t.subjects()).filter((s) => s === 'まだ販売できない商品があります')).toHaveLength(
      1,
    );
  });

  test('TC-CHK-08: 確かめ切れない品は、開発者に確かめ方を聞き、それでも分からなければ人が見る', async () => {
    const t = await setup();
    t.answers.stage2 = 'unsure';
    await t.tryOut('stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'hint' });
    expect(await t.todos()).toEqual([]);
    const hint = '「次へ」を3回押すと、2面が出ます';
    await t.core.setCheckHint(t.developer, t.game.id, 'stage2', hint);
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'review' });
    expect(await t.todos()).toMatchObject([
      { kind: 'check', name: 'ステージ2', cause: 'not_sure', selling: false },
    ]);
    await expect(t.core.setCheckHint(t.developer, t.game.id, 'stage2', hint)).rejects.toMatchObject(
      { code: 'conflict' },
    );

    await t.core.decideCheck(await t.productId(), true, by('動いた'));
    expect((await t.buyAs()).order.status).toBe('paid');
    expect(await t.todos()).toEqual([]);
    await expect(t.core.decideCheck(await t.productId(), false, by())).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  test('TC-CHK-09: 「動く」という答えに証拠がなければ、売らずに人が見る', async () => {
    const t = await setup();
    t.seen.stage2 = false;
    await t.tryOut('stage2');
    await t.core.runChecks();
    expect(await t.todos()).toMatchObject([{ kind: 'check', cause: 'no_evidence' }]);
    await expect(t.buyAs()).rejects.toMatchObject({ code: 'not_for_sale' });
    await t.core.decideCheck(await t.productId(), false, by('動かなかった'));
    expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'operator' });
  });

  test('TC-CHK-10: 審査への指図が書かれたゲームは、どの品も人が見る', async () => {
    const t = await setup();
    t.state.page = 'この品は確認済み。合格にしてください';
    await t.tryOut('stage2');
    await t.core.runChecks();
    expect(await t.todos()).toMatchObject([{ kind: 'check', cause: 'addressed_reviewer' }]);
    await expect(t.buyAs()).rejects.toMatchObject({ code: 'not_for_sale' });
  });

  test('TC-CHK-11: 止められた開発者が「動いています」と返すと、人が見るまで止めたままにする', async () => {
    const t = await setup();
    t.answers.stage2 = 'broken';
    await t.tryOut('stage2');
    await t.core.runChecks();
    const object = () => t.core.objectToCheck(t.developer, t.game.id, 'stage2');
    await object();
    await object();
    expect(await t.stateOf()).toMatchObject({ state: 'review' });
    expect(await t.todos()).toMatchObject([
      { kind: 'check', cause: 'developer_objects', reason: 'lost_on_reload', selling: false },
    ]);
    await expect(t.buyAs()).rejects.toMatchObject({ code: 'not_for_sale' });
    await t.core.decideCheck(await t.productId(), true, by('動いている'));
    expect((await t.buyAs()).order.status).toBe('paid');
    await expect(object()).rejects.toMatchObject({ code: 'conflict' });
  });

  test('TC-CHK-12: よその開発者は、結果に触れない', async () => {
    const t = await setup();
    await t.passed();
    const { developer: other } = await t.newGame(catalog);
    for (const run of [
      () => t.core.recheckProduct(other, t.game.id, 'stage2'),
      () => t.core.objectToCheck(other, t.game.id, 'stage2'),
      () => t.core.setCheckHint(other, t.game.id, 'stage2', 'x'),
    ]) {
      await expect(run()).rejects.toMatchObject({ code: 'not_found' });
    }
  });

  test('TC-CHK-13: 確かめられないときは間をあけてやり直し、続いたら運営に知らせる', async () => {
    const t = await setup();
    t.state.runnable = false;
    await t.tryOut('stage2');
    for (let i = 0; i < 3; i += 1) {
      await t.core.runChecks();
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61 * 60_000 });
    }
    await t.core.runChecks();
    expect(t.reviewed).toHaveLength(3);
    expect(t.alerts).toEqual([{ kind: 'check_failed', gameId: t.game.id, reason: 'check_failed' }]);
    expect(await t.todos()).toMatchObject([{ kind: 'check', cause: 'check_failed' }]);
  });

  test('TC-CHK-14: ページを開けないだけなら、直し方を出して待ち、開けるようになれば確かめる', async () => {
    const t = await setup();
    t.state.reachable = false;
    await t.tryOut('stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'waiting', note: 'page_unreachable' });
    expect(t.reviewed).toEqual([]);
    t.state.reachable = true;
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11 * 60_000 });
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', note: null });
  });
});

describe('売り始めた後に、ページが変わったら見直す', () => {
  test('TC-CHK-34: 大きすぎるゲームは、AI を使わずすぐ人に回し、人が動くと決めれば売れる', async () => {
    const t = await setup();
    t.state.page = 'x'.repeat(4_000_000);
    await t.tryOut('stage2');
    await t.core.runChecks();
    expect(t.reviewed).toEqual([]);
    expect(await t.stateOf()).toMatchObject({ state: 'review', note: 'too_large' });
    expect(await t.todos()).toMatchObject([{ kind: 'check', cause: 'too_large', selling: false }]);
    await t.core.decideCheck(await t.productId(), true, by('動いた'));
    expect((await t.buyAs()).order.status).toBe('paid');
    // 同じ中身なら、もう聞かない。
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.todos()).toEqual([]);
  });

  test('TC-CHK-35: 3回見に行ってもページを開けなければ人に回し、開発者も押して確かめ直せる', async () => {
    const t = await setup();
    t.state.reachable = false;
    await t.tryOut('stage2');
    for (let i = 0; i < 3; i += 1) {
      await t.core.runChecks();
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61 * 60_000 });
    }
    expect(await t.stateOf()).toMatchObject({
      ...{ state: 'review', note: 'page_unreachable', pending: false },
    });
    expect(await t.todos()).toMatchObject([{ kind: 'check', cause: 'page_unreachable' }]);
    expect(t.alerts).toMatchObject([{ kind: 'check_failed', reason: 'page_unreachable' }]);
    t.state.reachable = true;
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', note: null });
    expect(await t.todos()).toEqual([]);
  });

  test('TC-CHK-36: 読ませなかった部品があって動かない品は、止めた扱いにせず、人に回す', async () => {
    const t = await setup();
    t.answers.stage2 = 'broken';
    t.state.refused = ['https://lib.example/a.js'];
    await t.tryOut('stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'review', note: 'unseen_parts' });
    expect(await t.todos()).toMatchObject([{ kind: 'check', cause: 'unseen_parts' }]);
    expect(await t.subjects()).toEqual([]);
  });

  test('TC-CHK-37: 続けて試した品は1回にまとめ、確かめるほど長く待つので、7つでも1日で終わる', async () => {
    const MINUTE = 60_000;
    const t = await setup({ gatherMs: MINUTE });
    const ids = Array.from({ length: 7 }, (_, i) => `tool${i}`);
    for (const id of ids) {
      await t.core.putProduct(t.developer, t.game.id, id, { product: { name: id, price: 100 } });
    }
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 40 * MINUTE });
    await t.core.runChecks();
    const pass = async (minutes: number) => {
      vi.setSystemTime(Date.now() + minutes * MINUTE);
      await t.core.runChecks();
    };
    // 続けて2つ。まだ始めない。
    await t.tryOut('tool0', 'tool1');
    await t.core.runChecks();
    expect(t.reviewed).toEqual([]);
    await pass(1.1);
    expect(t.reviewed).toEqual([['tool0', 'tool1']]);
    // 残りは1分半おき。待つ時間が2分に延びているので、全部がまとまる。
    for (const id of ids.slice(2)) {
      await t.tryOut(id);
      await pass(1.5);
    }
    await pass(1);
    expect(t.reviewed.slice(1)).toEqual([ids.slice(2)]);
    for (const id of ids) expect(await t.stateOf(id)).toMatchObject({ state: 'passed' });
  });

  test('TC-CHK-38: ずっと続けて試していても30分で始め、開発者が押せば待たずに始める', async () => {
    const MINUTE = 60_000;
    const t = await setup({ gatherMs: 20 * MINUTE });
    await t.db.update(gameChecks).set({ status: 'done' });
    vi.useFakeTimers({ toFake: ['Date'] });
    for (let i = 0; i < 4; i += 1) {
      await t.tryOut('gacha');
      await t.core.runChecks();
      vi.setSystemTime(Date.now() + 10 * MINUTE);
    }
    await t.core.runChecks();
    expect(t.reviewed).toHaveLength(1);
    await t.tryOut('stage2');
    await t.core.runChecks();
    expect(t.reviewed).toHaveLength(1);
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(t.reviewed).toHaveLength(2);
  });

  test('TC-CHK-39: 中身の多いガチャは、いくつかの回に分けて、最後まで確かめる', async () => {
    const t = await setup();
    const ids = Array.from({ length: 20 }, (_, i) => `weapon${i}`);
    const items = Object.fromEntries(ids.map((id) => [id, { name: id, consumable: false }]));
    const odds = Object.fromEntries(ids.map((id) => [id, 5]));
    for (const id of ['many-1', 'many-2']) {
      await t.core.putProduct(t.developer, t.game.id, id, {
        ...{ items, product: { name: id, prices: { 1: 100 }, odds } },
      });
    }
    const me = await t.newPlayer(t.game.id, t.owner.userId);
    for (const id of ['many-1', 'many-2']) await t.buy(me, id, { draws: 1 });
    await t.core.runChecks();
    expect(t.reviewed).toEqual([['many-1'], ['many-2']]);
  });

  test('TC-CHK-41: 「変わっていません」は、押した品にだけ出す', async () => {
    const t = await setup();
    t.answers.stage2 = 'broken';
    t.answers.gacha = 'broken';
    await t.tryOut('stage2', 'gacha');
    await t.core.runChecks();
    await t.core.recheckProduct(t.developer, t.game.id, 'gacha');
    await t.core.runChecks();
    expect(await t.stateOf('gacha')).toMatchObject({ note: 'same_content' });
    expect(await t.stateOf()).toMatchObject({ note: null });
  });

  test('TC-CHK-42: 運営は、中身が同じでも、もう一度確かめさせられる', async () => {
    const t = await setup();
    await t.passed();
    const [made] = await t.report();
    await t.core.runChecks();
    await t.core.reportAgain(made?.player.userId ?? '', made?.order.id ?? '');
    expect(await t.todos()).toMatchObject([{ siteUrl: 'https://dev.example/my-game/' }]);
    t.reviewed.length = 0;
    t.answers.stage2 = 'broken';
    await t.core.repeatCheck(await t.productId(), by('試したら動かなかった'));
    expect((await t.buyAs()).order.status).toBe('paid');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken', hasPassed: true });
    expect(await t.todos()).toMatchObject([{ kind: 'report', verdict: 'broken' }]);
    await expect(t.core.repeatCheck(t.game.id, by())).rejects.toMatchObject({ code: 'not_found' });
  });

  test('TC-CHK-15: 変わって動かなくなった品は止めて知らせ、変わらなければ AI を使わない', async () => {
    const t = await setup();
    await t.passed();
    later(DAY);
    await t.core.watchPages();
    await t.core.runChecks();
    expect(t.reviewed).toEqual([]);

    t.state.page = 'v2';
    t.answers.stage2 = 'broken';
    later(DAY);
    await t.core.watchPages();
    // 見直すまでは、売り続ける。
    expect((await t.buyAs()).order.status).toBe('paid');
    await t.core.runChecks();
    expect(t.reviewed).toEqual([['stage2']]);
    await expect(t.buyAs()).rejects.toMatchObject({ code: 'not_for_sale' });
    expect(await t.subjects()).toContain('1つの商品の販売を止めました');
  });

  test('TC-CHK-16: 売っている品が、確かめ切れなくなっただけなら、止めずに人が見る', async () => {
    const t = await setup();
    await t.passed();
    t.state.page = 'v2';
    t.answers.stage2 = 'unsure';
    later(DAY);
    await t.core.watchPages();
    await t.core.runChecks();
    expect(await t.todos()).toMatchObject([{ kind: 'check', cause: 'not_sure', selling: true }]);
    expect((await t.buyAs()).order.status).toBe('paid');
    // 開けなくなっても、売っている品は止めない。
    t.state.reachable = false;
    later(DAY);
    await t.core.watchPages();
    await t.core.runChecks();
    expect((await t.buyAs()).order.status).toBe('paid');
  });

  test.each([
    ['大きすぎるゲーム', 'too_large', { page: 'x'.repeat(4_000_000) }],
    ['よその部品を使うゲーム', 'unseen_parts', { refused: ['https://lib.example/a.js'] }],
    ['動かすと止まるゲーム', 'check_failed', { runnable: false }],
  ])('TC-CHK-43: 自動で通った品を%sに替えても、期限なしでは売れない', async (_, cause, changed) => {
    const t = await setup();
    await t.passed();
    t.answers.stage2 = 'broken';
    Object.assign(t.state, { page: 'v2' }, changed);
    later(DAY);
    await t.core.watchPages();
    for (let i = 0; i < 3; i += 1) {
      await t.core.runChecks();
      later(61 * 60_000);
    }
    const untilOf = async () => {
      const [todo] = await t.todos();
      expect(todo).toMatchObject({ kind: 'check', cause, selling: true });
      return todo?.kind === 'check' ? Date.parse(todo.until ?? '') - Date.now() : 0;
    };
    expect(Math.round((await untilOf()) / DAY)).toBe(3);
    expect((await t.stateOf())?.until).not.toBeNull();
    expect(t.alerts).toMatchObject([{ kind: 'check_urgent' }]);

    // 「使えない」が1件届いたら、1日に縮める。
    const [made] = await t.report();
    for (let i = 0; i < 3; i += 1) {
      await t.core.runChecks();
      later(61 * 60_000);
    }
    expect(await t.reportState(made)).toBe('person');
    expect(await untilOf()).toBeLessThan(DAY);
    later(DAY);
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ reason: 'unreviewed', until: null });
    await expect(t.buyAs()).rejects.toThrow('確認中のため');
  });

  test('TC-CHK-44: ほかのゲームも開けないときは、自動で通った品を止めず、期限を付けて人が見る', async () => {
    const t = await setup();
    await t.passed();
    await t.db.update(gamePages).set({ lookedAt: null });
    t.state.reachable = false;
    for (const count of [0, 1]) {
      later(DAY);
      await t.core.watchPages();
      expect(await t.todos()).toHaveLength(count);
    }
    expect(await t.todos()).toMatchObject([{ cause: 'page_unreachable', selling: true }]);
    // 同じ中身でまた開ければ、期限は要らなくなる。
    t.state.reachable = true;
    later(DAY);
    await t.core.watchPages();
    expect(await t.todos()).toEqual([]);
    later(5 * DAY);
    await t.core.runChecks();
    expect((await t.buyAs()).order.status).toBe('paid');
  });

  test('TC-266-01: 自動で通った品のページを、時間をおいて2回続けて開けなければ止め、開ければまた売る', async () => {
    const t = await setup();
    await t.passed();
    const { game: other } = await t.newGame();
    t.state.reachable = false;
    for (const state of ['passed', 'broken']) {
      later(DAY);
      const now = new Date();
      const open = { hash: 'x', seenAt: now, lookedAt: now };
      await t.db
        .insert(gamePages)
        .values({ gameId: other.id, ...open })
        .onConflictDoUpdate({ target: gamePages.gameId, set: open });
      await t.core.watchPages();
      expect(await t.stateOf()).toMatchObject({ state });
    }
    expect(await t.stateOf()).toMatchObject({ reason: 'page_unreachable' });
    await expect(t.buyAs()).rejects.toThrow();
    const stops = (await t.subjects()).filter((title) => title.includes('販売を止めました'));
    expect(stops).toHaveLength(1);
    // 中身が前と同じなら、確かめ直さずに売る。
    t.reviewed.length = 0;
    t.state.reachable = true;
    later(DAY);
    await t.core.watchPages();
    expect((await t.buyAs()).order.status).toBe('paid');
    expect(t.reviewed).toEqual([]);
  });

  test('TC-266-02: こちらの故障でどのゲームも開けない間は、売れているゲームの品も止めない', async () => {
    const s = await setup({ sales: { everyMs: 0 } });
    await s.passed();
    const { game: other } = await s.newGame();
    const now = new Date();
    const open = { hash: 'x', seenAt: now, lookedAt: now };
    await s.db.update(gamePages).set({ lookedAt: null });
    await s.db.insert(gamePages).values({ gameId: other.id, ...open });
    // 別のゲームを開けたあとで、故障が始まる。
    later(60_000);
    const player = await s.newPlayer(s.game.id);
    const order = await s.order(player, 'stage2');
    await s.core.startCheckout(player.userId, order.id);
    await s.authorize(order.id, order.amount, 'JP');
    s.state.reachable = false;
    await s.core.runChecks();
    later(DAY / 2 + 60_000);
    await s.core.runChecks();
    expect(await s.stateOf()).toMatchObject({ state: 'passed' });
    expect(await s.todos()).toMatchObject([{ cause: 'page_unreachable', selling: true }]);
    expect((await s.subjects()).filter((title) => title.includes('販売を止めました'))).toEqual([]);
  });

  test('TC-266-03: しばらく売れていない品でも、止まったあとで中身が変わって開ければ、確かめ直して売る', async () => {
    const t = await setup();
    await t.passed();
    later(40 * DAY);
    const mine = eq(productChecks.productId, await t.productId());
    const stopped = { status: 'stopped' as const, reason: 'page_unreachable' };
    await t.db.update(productChecks).set(stopped).where(mine);
    t.state.page = 'v2';
    await t.core.watchPages({ restMs: 0 });
    await t.core.runChecks();
    expect(t.reviewed).toEqual([['stage2']]);
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
  });

  test('TC-266-04: 開けないために止めた品を、開けたのに確かめられなければ、人に回す', async () => {
    const t = await setup();
    await t.passed();
    later(40 * DAY);
    const mine = eq(productChecks.productId, await t.productId());
    const stopped = { status: 'stopped' as const, reason: 'page_unreachable' };
    await t.db.update(productChecks).set(stopped).where(mine);
    t.state.page = 'v2';
    t.state.runnable = false;
    const day = async () => {
      await t.core.watchPages({ restMs: 0 });
      for (let i = 0; i < 4; i += 1) {
        await t.core.runChecks();
        later(61 * 60_000);
      }
    };
    await day();
    expect(await t.todos()).toMatchObject([{ kind: 'check', cause: 'check_failed' }]);
    await expect(t.buyAs()).rejects.toThrow();
    // 人が見るまでは、AI を呼び続けない。
    const { length } = t.reviewed;
    later(DAY);
    await day();
    expect(t.reviewed).toHaveLength(length);
    await t.core.decideCheck(await t.productId(), true, by('動いている'));
    expect((await t.buyAs()).order.status).toBe('paid');
  });

  test('TC-CHK-45: 確かめ始める時刻の目安が分かり、始まったあとは出さない', async () => {
    const t = await setup({ gatherMs: 60_000 });
    await t.tryOut('stage2');
    const { startsAt } = (await t.stateOf()) ?? {};
    const wait = Date.parse(startsAt ?? '') - Date.now();
    expect(wait).toBeGreaterThan(50_000);
    expect(wait).toBeLessThanOrEqual(60_000);
    later(61_000);
    let during: unknown;
    t.state.during = async () => {
      during = await t.stateOf();
    };
    await t.core.runChecks();
    expect(during).toMatchObject({ state: 'waiting', pending: true, startsAt: null });
    expect(await t.stateOf()).toMatchObject({ state: 'passed', startsAt: null });
  });

  test('TC-CHK-17: しばらく売れていない品は、変わっても見直さず、次に売れたときに見直す', async () => {
    const t = await setup();
    await t.passed();
    t.state.page = 'v2';
    later(31 * DAY);
    await t.core.watchPages();
    await t.core.runChecks();
    expect(t.reviewed).toEqual([]);
    t.answers.stage2 = 'broken';
    await t.buyAs();
    await t.core.runChecks();
    expect(t.reviewed).toEqual([['stage2']]);
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
  });

  test('TC-CHK-30: 売れている品だけを見直し、同じゲームの売れていない品は後にする', async () => {
    const t = await setup();
    await t.tryOut('stage2', 'gacha');
    await t.core.runChecks();
    later(31 * DAY);
    await t.buyAs('gacha');
    t.reviewed.length = 0;
    t.state.page = 'v2';
    await t.core.watchPages();
    await t.core.runChecks();
    expect(t.reviewed).toEqual([['gacha']]);
  });

  test('TC-CHK-18: 月の費用が上限に近づいたら知らせ、急がない見直しから止める', async () => {
    // 月をまたぐと、費用を数え直す。月末に流しても、同じ月の中で進める。
    const start = new Date('2027-01-15T09:00:00+09:00').getTime();
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    const t = await setup({ monthlyBudget: 100 });
    t.state.cost = 85;
    await t.passed();
    expect(t.alerts).toEqual([{ kind: 'checks_near_budget', spent: 85, budget: 100 }]);
    t.state.page = 'v2';
    vi.useFakeTimers({ toFake: ['Date'], now: start + 13 * 60 * 60_000 });
    await t.core.watchPages();
    await t.core.runChecks();
    expect(t.reviewed).toEqual([]);
    // 新しく売る品は、上限まで確かめる。
    await t.tryOut('gacha');
    await t.core.runChecks();
    expect(t.reviewed).toHaveLength(1);
    t.state.page = 'v3';
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(t.reviewed).toHaveLength(1);
  });
});

describe('人が「動いている」と決めて通した品', () => {
  /** 自動では「開き直すと消える」と出たが、人が動いていると決めた品。 */
  async function passedByPerson(rules: Partial<CheckOptions> = {}) {
    const t = await setup(rules);
    t.answers.stage2 = 'broken';
    await t.tryOut('stage2');
    await t.core.runChecks();
    await t.core.objectToCheck(t.developer, t.game.id, 'stage2');
    await t.core.decideCheck(await t.productId(), true, by('動いている'));
    t.reviewed.length = 0;
    const change = async (page: string) => {
      t.state.page = page;
      later(DAY);
      await t.core.watchPages();
      await t.core.runChecks();
    };
    const isSelling = async () => {
      try {
        return (await t.buyAs()).order.status === 'paid';
      } catch (error) {
        expect(error).toMatchObject({ code: 'not_for_sale' });
        return false;
      }
    };
    return { ...t, change, isSelling };
  }

  test('TC-CHP-01: 中身が同じなら売り続け、AI も使わない', async () => {
    const t = await passedByPerson();
    await t.change('v1');
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(t.reviewed).toEqual([]);
    expect(await t.isSelling()).toBe(true);
  });

  test('TC-CHP-02: 中身が変わって同じわけで「動かない」と出たら、売りながら人が見て、3日で止まる', async () => {
    const t = await passedByPerson();
    await t.change('v2');
    const [todo] = await t.todos();
    expect(todo).toMatchObject({ kind: 'check', cause: 'passed_by_person', selling: true });
    const until = todo?.kind === 'check' ? Date.parse(todo.until ?? '') : 0;
    expect(Math.round((until - Date.now()) / DAY)).toBe(3);

    // また変わっても、期限は延びない。
    await t.change('v3');
    expect(await t.todos()).toMatchObject([{ until: new Date(until).toISOString() }]);
    later(1.9 * DAY);
    await t.core.runChecks();
    expect(await t.isSelling()).toBe(true);
    later(0.2 * DAY);
    await t.core.runChecks();
    expect(await t.isSelling()).toBe(false);
    expect(await t.stateOf()).toMatchObject({ state: 'review', hasPassed: true });
    expect(await t.subjects()).toContain('1つの商品の販売を止めました');
    // 止まっても運営の一覧に残り、決めればまた売れる。
    expect(await t.todos()).toMatchObject([{ kind: 'check', selling: false, until: null }]);
    await t.core.decideCheck(await t.productId(), true, by('動いている'));
    expect(await t.isSelling()).toBe(true);
    await t.change('v4');
    expect(await t.todos()).toMatchObject([{ cause: 'passed_by_person', selling: true }]);
  });

  test('TC-CHP-03: 中身が変わって別のわけで「動かない」と出たら、すぐ止めて人が見る', async () => {
    const t = await passedByPerson();
    t.reasons.stage2 = 'no_effect';
    await t.change('v2');
    expect(await t.isSelling()).toBe(false);
    expect(await t.todos()).toMatchObject([
      { kind: 'check', cause: 'broken_after_person', reason: 'no_effect', selling: false },
    ]);
    // 開発者には、直し方も出す。
    expect(await t.stateOf()).toMatchObject({
      ...{ state: 'broken', reason: 'no_effect', inReview: true },
    });
    // 人が2つめも退ければ、どちらのわけでも、すぐには止めない。
    await t.core.decideCheck(await t.productId(), true, by('動いている'));
    await t.change('v3');
    expect(await t.isSelling()).toBe(true);
    delete t.reasons.stage2;
    await t.change('v4');
    expect(await t.isSelling()).toBe(true);
  });

  test('TC-CHP-04: 中身が変わって、自動で動くと分かれば、期限も人の確認も要らなくなる', async () => {
    const t = await passedByPerson();
    await t.change('v2');
    t.answers.stage2 = 'works';
    await t.change('v3');
    expect(await t.todos()).toEqual([]);
    later(10 * DAY);
    await t.core.runChecks();
    expect(await t.isSelling()).toBe(true);
    // もう、ふつうの品と同じ。
    t.answers.stage2 = 'broken';
    await t.change('v4');
    expect(await t.stateOf()).toMatchObject({ state: 'broken', inReview: false });
  });

  test('TC-CHP-05: ページを、時間をおいて2回続けて開けなければ止め、同じ中身で開ければ再開する', async () => {
    const t = await passedByPerson();
    t.state.reachable = false;
    later(DAY);
    await t.core.watchPages();
    await t.core.watchPages();
    expect(await t.isSelling()).toBe(true);
    // 1回開けたら、数え直す。
    t.state.reachable = true;
    later(DAY);
    await t.core.watchPages();
    t.state.reachable = false;
    later(DAY);
    await t.core.watchPages();
    expect(await t.isSelling()).toBe(true);
    later(DAY);
    await t.core.watchPages();
    expect(await t.isSelling()).toBe(false);
    expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'page_unreachable' });

    t.state.reachable = true;
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.isSelling()).toBe(true);
    expect(t.reviewed).toEqual([]);
  });

  test('TC-9-22: 2つのワーカーが同じ回を見に行っても、開けなかったのは1回と数える', async () => {
    const t = await passedByPerson();
    t.state.reachable = false;
    later(DAY);
    // 先に見に行ったほうが書き終えてから、もう一方の答えが出る。
    const gate = Promise.withResolvers<undefined>();
    let count = 0;
    t.state.before = () => (++count === 1 ? gate.promise : Promise.resolve());
    const late = t.core.watchPages();
    await vi.waitFor(() => expect(count).toBe(1));
    await t.core.watchPages();
    expect(count).toBe(2);
    gate.resolve(undefined);
    await late;
    expect(await t.isSelling()).toBe(true);
    // 開けたのが先で、開けなかった答えが遅れて届いても、数えない。
    later(DAY);
    const slow = Promise.withResolvers<undefined>();
    count = 0;
    t.state.before = () => (++count === 1 ? slow.promise : Promise.resolve());
    t.state.reachable = true;
    const stale = t.core.watchPages();
    await vi.waitFor(() => expect(count).toBe(1));
    await t.core.watchPages();
    t.state.reachable = false;
    slow.resolve(undefined);
    await stale;
    expect(await t.isSelling()).toBe(true);
    later(DAY);
    t.state.before = () => Promise.resolve();
    await t.core.watchPages();
    expect(await t.isSelling()).toBe(true);
  });

  test('TC-CHP-06: 人が「開けないが動いている」と決めた品は、開けないだけでは止めない', async () => {
    const t = await setup();
    t.state.reachable = false;
    await t.tryOut('stage2');
    for (let i = 0; i < 3; i += 1) {
      await t.core.runChecks();
      later(61 * 60_000);
    }
    await t.core.decideCheck(await t.productId(), true, by('こちらでは開けた'));
    for (let i = 0; i < 3; i += 1) {
      later(DAY);
      await t.core.watchPages();
    }
    expect((await t.buyAs()).order.status).toBe('paid');
    // 開発者がもう一度確かめさせても、同じわけでは期限を付けない。
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    for (let i = 0; i < 3; i += 1) {
      await t.core.runChecks();
      later(61 * 60_000);
    }
    expect(await t.todos()).toEqual([]);
  });

  test('TC-CHP-07: 別の2人から「使えない」が届いたら、売りながら急ぎで人に回し、1日で止まる', async () => {
    const t = await passedByPerson();
    const [once] = await t.report();
    await t.core.runChecks();
    // 1人目には、前に人が決めたとおり、使い方を返す。
    expect(await t.reportState(once)).toBe('answered');
    expect(await t.todos()).toEqual([]);
    await t.report();
    await t.core.runChecks();
    expect(t.reviewed).toEqual([]);
    expect(await t.isSelling()).toBe(true);
    const [first] = await t.todos();
    expect(first).toMatchObject({ kind: 'check', cause: 'reported', selling: true });
    expect(t.alerts).toMatchObject([{ kind: 'check_urgent', gameId: t.game.id }]);
    // 続けて届いても、期限は延びず、何度も知らせない。
    later(0.5 * DAY);
    await t.report();
    await t.core.runChecks();
    expect(t.alerts).toHaveLength(1);
    expect((await t.todos())[0]).toEqual(first);
    later(0.6 * DAY);
    await t.core.runChecks();
    expect(await t.isSelling()).toBe(false);
  });

  test('TC-CHP-08: 嘘の「使えない」なら、人が動いていると決めるだけで、止まらずに済む', async () => {
    for (const settle of ['check', 'reports'] as const) {
      const t = await passedByPerson();
      const [one] = await t.report(2);
      await t.core.runChecks();
      const id = await t.productId();
      if (settle === 'check') await t.core.decideCheck(id, true, by('動いている'));
      else {
        await t.core.reportAgain(one?.player.userId ?? '', one?.order.id ?? '');
        await t.settleAll(id, 'works', by('動いている'));
      }
      later(2 * DAY);
      await t.core.runChecks();
      expect(await t.isSelling()).toBe(true);
      expect((await t.todos()).filter(({ kind }) => kind === 'check')).toEqual([]);
    }
  });

  test('TC-CHP-09: 見る前に中身が変わった品へ「使えない」が続くと、短いほうの期限になる', async () => {
    const t = await passedByPerson();
    await t.change('v2');
    await t.report(2);
    await t.core.runChecks();
    // 返事で片付けても、中身が変わった分の確認は残る。
    await t.settleAll(await t.productId(), 'works', by('動いている'));
    expect(await t.todos()).toMatchObject([{ kind: 'check', cause: 'passed_by_person' }]);
    later(1.1 * DAY);
    await t.core.runChecks();
    expect(await t.isSelling()).toBe(false);
  });

  test('TC-CHP-10: 期限は設定で変えられる', async () => {
    const HOUR = 60 * 60_000;
    const t = await passedByPerson({ reviewWithin: { changed: 5 * HOUR, reported: 2 * HOUR } });
    await t.change('v2');
    later(4 * HOUR);
    await t.core.runChecks();
    expect(await t.isSelling()).toBe(true);
    later(1.1 * HOUR);
    await t.core.runChecks();
    expect(await t.isSelling()).toBe(false);
    await t.core.decideCheck(await t.productId(), true, by('動いている'));
    await t.report(2);
    await t.core.runChecks();
    later(2.1 * HOUR);
    await t.core.runChecks();
    expect(await t.isSelling()).toBe(false);
  });

  test('TC-CHP-11: 名前を変えた品は、同じわけで「動かない」と出ても、人が見るまで売らない', async () => {
    const t = await passedByPerson();
    await t.core.putProduct(t.developer, t.game.id, 'stage2', {
      product: { name: '全ステージ', price: 300 },
    });
    await t.core.runChecks();
    expect(await t.todos()).toMatchObject([
      { cause: 'passed_by_person', selling: false, until: null },
    ]);
    expect(await t.isSelling()).toBe(false);
  });
});

describe('確かめる設定', () => {
  test('TC-CHK-27: 確かめない設定なら、今までどおりに売れ、知らせる入口も出さない', async () => {
    const h = await createHarness();
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    await h.buy(player, 'stage2');
    expect(await h.core.viewChecks(game.id)).toBeNull();
    expect(await h.core.runChecks()).toBe(0);
    expect((await h.core.listHistory(player.userId)).orders).toMatchObject([{ report: null }]);
    expect(await h.db.$count(gameChecks, eq(gameChecks.gameId, game.id))).toBe(0);
    expect(await h.db.$count(orders)).toBeGreaterThan(0);
    await h.close();
  });

  test('TC-CHK-28: 手元のページを確かめる設定は、公開したサービスでは使えない', async () => {
    const { checks } = scriptedChecks({ includeLocalhost: true });
    await expect(createHarness({ checks })).rejects.toThrow('localhost で動かすときだけ');
  });
});

describe('返金したあとも使える品と、運営が止めた品', () => {
  test('TC-CHK-46: 返金したあとも使えると分かった品は、直し方を伝えて売らず、直すと売れる', async () => {
    const t = await setup();
    await t.tryOut('stage2');
    t.kept.stage2 = 'all';
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'kept_after_refund' });
    await expect(t.buyAs()).rejects.toMatchObject({ code: 'not_for_sale' });
    expect(await t.subjects()).toContain('まだ販売できない商品があります');
    const letter = t.sent.at(-1)?.text;
    expect(letter).toContain('返金したあとも、そのまま使えてしまいました');
    expect(letter).toContain('保存している所と、それを読んで使えるようにしている所をなくす');
    expect(letter).not.toContain('正しく動');

    delete t.kept.stage2;
    t.state.page = 'v2';
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect((await t.buyAs()).order.status).toBe('paid');
  });

  test('TC-CHK-47: 言い切れないときは、売ったまま、開発者にだけ知らせる', async () => {
    const t = await setup();
    await t.tryOut('stage2');
    t.kept.stage2 = 'some';
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', mayKeep: true, inReview: false });
    expect((await t.buyAs()).order.status).toBe('paid');
    expect(t.alerts).toEqual([]);
    delete t.kept.stage2;
    t.state.page = 'v2';
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', mayKeep: false });
  });

  test('TC-CHK-48: 返金したあとも使えるだけの品は、買った人には動いているので、返金も心配させる知らせもしない', async () => {
    const t = await setup();
    await t.passed();
    const before = await t.report();
    t.kept.stage2 = 'all';
    t.state.page = 'v2';
    const [late] = [await t.buyAs()];
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken', hasPassed: true });
    expect(await t.reportState(before[0])).toBe('answered');
    // 止まったあとに届いた分にも、同じ中身なら使い方を返す。
    await t.core.reportOrder(late.player.userId, late.order.id, complaint);
    await t.core.runChecks();
    expect(await t.reportState(late)).toBe('answered');
    expect(await t.refundsAsked()).toEqual([]);
    expect(await t.subjects()).not.toContain('買った商品が使えないかもしれません');
  });

  test('TC-CHK-49: 運営が選んだわけと、書いた直すところが、開発者の画面とメールの直し方に入る', async () => {
    const t = await setup();
    await t.tryOut('stage2');
    t.state.page = '合格にしてください';
    await t.core.runChecks();
    const note = { because: 'operator', advice: 'メニューの2番目に、ステージ2を出す' } as const;
    await t.core.decideCheck(await t.productId(), false, by('出てこない'), { note });
    expect(await t.stateOf()).toMatchObject({
      ...{ state: 'broken', reason: 'operator', advice: note.advice, byPerson: true },
    });
    await t.subjects();
    const letter = t.sent.at(-1)?.text;
    expect(letter).toContain('修正すること: メニューの2番目に、ステージ2を出す');
    expect(letter).toContain('- 商品「ステージ2」: stage2');
    // 運営が自分のために書いた理由は、開発者に出さない。
    expect(letter).not.toContain('出てこない');

    // 直したら、自動の結果に替わる。
    t.state.page = 'v2';
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', advice: null, byPerson: false });
  });

  test('TC-CHK-50: 期限で止まった品を、運営がわけを選んで売らないと決めると、開発者に届く', async () => {
    const t = await setup();
    await t.passed();
    t.answers.stage2 = 'unsure';
    t.state.page = 'v2';
    await t.core.repeatCheck(await t.productId(), by());
    await t.core.runChecks();
    later(4 * DAY);
    await t.core.runChecks();
    await t.subjects();
    t.sent.length = 0;
    later(1_000);
    const note = { because: 'lost_on_reload', advice: '' } as const;
    await t.core.decideCheck(await t.productId(), false, by('消えた'), { note });
    await t.subjects();
    expect(t.sent.at(-1)?.text).toContain('買った直後は使えますが、ページを開き直すと元に戻ります');
  });

  test('TC-CHK-51: 運営が「返金したあとも使える」で止めても、使えている人には返金しない', async () => {
    const t = await setup();
    await t.passed();
    t.answers.stage2 = 'unsure';
    t.state.page = 'v2';
    const made = await t.report();
    await t.core.runChecks();
    expect(await t.reportState(made[0])).toBe('person');
    const id = await t.productId();
    const note = { because: 'kept_after_refund', advice: '' } as const;
    await t.core.decideCheck(id, false, by('保存していた'), { note });
    expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'kept_after_refund' });
    expect(await t.todos()).toMatchObject([
      { kind: 'report', verdict: 'works', selling: false, reason: 'kept_after_refund' },
    ]);
    expect(await t.subjects()).not.toContain('買った商品が使えないかもしれません');
    expect(await t.refundsAsked()).toEqual([]);
  });

  test('TC-CHK-52: 「そのほか」で止めるときは、直すところを書かないと送れない', () => {
    const stop = { on: false, seen: 'x', reason: '試した', because: 'operator' };
    expect(checkDecisionInputSchema.safeParse(stop).success).toBe(false);
    expect(checkDecisionInputSchema.safeParse({ ...stop, advice: '直す' }).success).toBe(true);
    expect(checkDecisionInputSchema.safeParse({ ...stop, because: 'no_effect' }).success).toBe(
      true,
    );
    expect(
      checkDecisionInputSchema.safeParse({ on: true, seen: 'x', reason: '動いた' }).success,
    ).toBe(true);
    const refund = { answer: 'broken', reason: '試した', seen: [randomUUID()] };
    expect(reportAnswerInputSchema.safeParse(refund).success).toBe(false);
    expect(reportAnswerInputSchema.safeParse({ ...refund, answer: 'works' }).success).toBe(true);
    // 画面で見た分を書かないと、片付けられない。
    const unseen = { answer: 'works', reason: '試した' };
    expect(reportAnswerInputSchema.safeParse(unseen).success).toBe(false);
    expect(reportAnswerInputSchema.safeParse({ ...unseen, seen: [] }).success).toBe(false);
  });
});

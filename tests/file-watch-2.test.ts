import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import { PracticeRunner } from '@game-api/checks/practice';
import { schema } from '@game-api/db';
import { gameHtml } from './support/games.ts';
import { by } from './support/harness.ts';
import {
  MINUTE,
  HOUR,
  DAY,
  STAGE,
  KINDS,
  pageOf,
  setup,
  untilStopped,
  greedy,
  withoutSword,
} from './support/file-watch.ts';

describe('ファイルが渡せないわけを見分ける', { timeout: 60_000 }, () => {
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
});

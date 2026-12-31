import { describe, expect, test } from 'vitest';
import { collectFiles } from '@game-api/checks';
import { schema } from '@game-api/db';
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
  asyncShow,
  greedy,
  recheck,
  regrant,
  unsure,
  decide,
  heldNow,
} from './support/file-watch.ts';

describe('ファイルが渡せないわけを見分ける', { timeout: 60_000 }, () => {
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
});

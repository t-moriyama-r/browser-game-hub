import { inArray } from 'drizzle-orm';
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
  pageOf,
  setup,
  untilStopped,
  recheck,
  unsure,
  decide,
  heldNow,
  rename,
  both,
  withoutMap,
  refuseMeanwhile,
  type Set,
} from './support/file-watch.ts';

describe('ファイルが渡せないわけを見分ける', { timeout: 60_000 }, () => {
  test('TC-188-50: 商品の名前を変えても、ファイルを渡せないままなら、自動では売らず、売上も待たせる', async () => {
    const { t } = await withoutMap();
    await rename(t);
    await recheck(t, DAY + HOUR);
    await t.patrol(3 * DAY);
    expect(await t.stateNow()).toBe('review');
    expect(await heldNow(t)).toBeGreaterThan(0);
  });

  // 1つのテストだけで30秒かかる。ほかのテストと同時に動かすと1分を超えるので、待つ時間を延ばす。
  const long = { timeout: 180_000 };
  test('TC-188-51: 1回では見終わらない数の商品を頼まれても、残りを続きで見直す', long, async () => {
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
    t.judged.mockClear();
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
    expect(t.judged).not.toHaveBeenCalled();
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

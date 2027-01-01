/** ログインもお金も要らない「お試し」。組み込んだ AI が、買う、やめる、失敗、開き直し、返金を自分で確かめる。 */
import { expect, test, vi } from 'vitest';
import { createApp } from '@game-api/api';
import { schema } from '@game-api/db';
import type { CatalogInput } from '@game-api/contracts';
import type { PurchaseScreen } from '@game-api/sdk/host';
import { SERVICE, openPage, type Storage } from './support/browser.ts';
import { GAME_ORIGIN, catalog, sdkTag, useHarness } from './support/harness.ts';

const LOCAL = 'http://localhost:5173';
const h = await useHarness();
const asleep = { now: false, asked: 0 };
const app = createApp({
  ...{ core: h.core, serviceOrigin: SERVICE, countryOf: () => 'JP' },
  isAwake: () => {
    asleep.asked += 1;
    return Promise.resolve(!asleep.now);
  },
  auth: { authenticate: () => null },
});
const { stage2, gacha } = catalog.products;
const sold = {
  items: { sword: { name: '剣' }, shield: { name: '盾' } },
  products: { stage2, gacha: { ...gacha, prices: { 5: 50 } } },
};
const screen: PurchaseScreen = () => Promise.reject(new Error('the real screen opened'));

async function start(input: CatalogInput = sold) {
  const { developer, game } = await h.newGame(input);
  const guide = async () =>
    (await app.request((await h.core.viewGuide(developer.developerId, game.id)).url)).text();
  const keyIn = (text: string) => /\?tameshi=([0-9A-Za-z]{22})/.exec(text)?.[1] ?? '';
  const open = (key: string, at = LOCAL, storage?: Storage) =>
    openPage({
      ...{ app, screen, html: sdkTag(game.id), user: { id: null } },
      ...{ url: `${at}/?tameshi=${key}`, ...(storage && { storage }) },
    });
  return { developer, game, guide, keyIn, key: keyIn(await guide()), open };
}
type Page = Awaited<ReturnType<typeof openPage>>;
const ready = (page: Page) =>
  vi.waitFor(() => {
    if (!page.sdk.trial) throw new Error('the trial has not started');
    return page.sdk.trial;
  });
const inScreen = (page: Page) =>
  [...page.document.body.children].flatMap(({ shadowRoot }) => (shadowRoot ? [shadowRoot] : []));
const press = (page: Page, label: string) =>
  vi.waitFor(() => {
    const buttons = inScreen(page).flatMap((root) => [...root.querySelectorAll('button')]);
    const found = buttons.find(({ textContent }) => textContent === label);
    if (!found) throw new Error(`${label} is not shown`);
    found.click();
  });

test('TC-239-01: 説明の合い鍵で開くと、ログインせずに、報告のとおりに全部を確かめられる', async () => {
  const t = await start();
  let page = await t.open(t.key);
  let trial = await ready(page);
  expect(await page.sdk.items()).toEqual([]);

  const ids = (await h.core.listProducts(t.game.id)).map(({ id }) => id);
  const call = (id: string) => (id === 'stage2' ? page.sdk.buy(id) : page.sdk.gacha(id));
  for (const outcome of ['cancel', 'fail', 'buy'] as const)
    for (const id of ids) {
      expect(trial.report().next).toContain(`trial.next('${outcome}') のあとに「${id}」`);
      trial.next(outcome);
      const got = call(id);
      if (outcome === 'fail') await expect(got).rejects.toMatchObject({ code: 'internal' });
      else if (id === 'stage2') expect(await got).toBe(outcome === 'buy');
      else expect(await got).toHaveLength(outcome === 'buy' ? 5 : 0);
    }
  // 同じページのままでは、開き直しても残るかは分からない。
  await page.sdk.items();
  expect(trial.report().next).toContain('読み込み直し');
  page = await t.open(t.key, LOCAL, page.storage());
  trial = await ready(page);
  // 起動したときに取りに来ないゲームは、「戻す」を押しても、見届けたことにならない。
  await page.sdk.restore();
  expect(trial.report().next).toContain('読み込み直し');
  expect((await page.sdk.items()).length).toBeGreaterThan(1);
  // 持っている買い切りは、画面を出さずに true になる。
  expect(await page.sdk.buy('stage2')).toBe(true);
  expect(await page.sdk.restore()).toEqual(await page.sdk.items());
  const all = { bought: true, canceled: true, failed: true, shownAfterReload: true };
  const seen = {
    ...{ products: { stage2: all, gacha: all }, restoreCalled: true, calledOnClick: true },
  };
  expect(trial.report()).toMatchObject({ ...seen, done: false, goneAfterRefund: false });

  // 返金のあとに開き直し、有料のものが消えるのを見るまでは、終わらない。
  expect(trial.report().next).toMatch(/trial\.refund\(\).*読み込み直し.*使えなくなる/);
  trial.refund();
  expect(await page.sdk.items()).toEqual([]);
  expect(trial.report()).toMatchObject({ done: false });
  expect(trial.report().next).toMatch(/^ページを読み込み直し.*使えなくなる/);
  page = await t.open(t.key, LOCAL, page.storage());
  trial = await ready(page);
  expect(trial.report().done).toBe(false);
  expect(await page.sdk.items()).toEqual([]);
  expect(trial.report()).toEqual({ ...seen, done: true, goneAfterRefund: true, next: null });
  trial.reset();
  expect(trial.report().done).toBe(false);
  expect(page.popups).toEqual([]);
  const paths = new Set(page.requests.map(({ path }) => path));
  expect([...paths].filter((path) => !path.startsWith('/ai/t/'))).toEqual([]);
  expect(await h.db.select().from(schema.orders)).toEqual([]);
});

test('TC-239-02: 使えない合い鍵と、登録したサイトでは、付いていないときと同じに動く', async () => {
  const t = await start();
  const other = await start();
  const { url } = await h.core.viewGuide(t.developer.developerId, t.game.id);
  const guideToken = url.slice(-26, -4);
  const isTrial = async (key: string, at?: string) => {
    const page = await t.open(key, at);
    expect(await page.sdk.items()).toEqual([]);
    const asked = page.requests.some(({ path }) => path.startsWith('/ai/'));
    return { on: page.sdk.trial !== undefined, asked };
  };
  expect(await isTrial(t.key)).toEqual({ on: true, asked: true });
  // 形が違えば、通信もしない。
  for (const wrong of ['', 'short', `${t.key}0`, `${t.key.slice(1)}-`])
    expect(await isTrial(wrong), wrong).toEqual({ on: false, asked: false });
  for (const wrong of [other.key, guideToken, t.key.replace(/^./, (c) => (c === 'a' ? 'b' : 'a'))])
    expect(await isTrial(wrong), wrong).toEqual({ on: false, asked: true });
  expect((await isTrial(t.key, GAME_ORIGIN)).on).toBe(false);
  // 手元のアドレスは、登録してあってもお試しになる。
  await h.db.insert(schema.gameOrigins).values({ gameId: t.game.id, origin: LOCAL, url: LOCAL });
  expect((await isTrial(t.key)).on).toBe(true);
  // 合い鍵では、説明は開けない。
  expect((await app.request(`/ai/${t.key}.txt`)).status).toBe(404);

  await h.core.renewGuide(t.developer, t.game.id);
  expect((await isTrial(t.key)).on).toBe(false);
  const next = t.keyIn(await t.guide());
  expect(next).not.toBe(t.key);
  expect((await isTrial(next)).on).toBe(true);
});

test('TC-239-03: 人が押すときは、画面で選べて、買うと大きな丸が出る。買うまでは何も渡さない', async () => {
  const t = await start();
  const page = await t.open(t.key);
  await ready(page);
  const shown = () =>
    inScreen(page)
      .map(({ textContent }) => textContent)
      .join(' ');
  expect(shown()).toContain('お試し・お金は動きません');

  const bought = page.sdk.buy('stage2');
  await vi.waitFor(() => expect(shown()).toContain('ステージ2 300円'));
  await expect(page.sdk.gacha('gacha')).rejects.toMatchObject({ code: 'conflict' });
  await press(page, '買う');
  expect(shown()).toContain('◯買えました');
  expect(await page.sdk.items()).toEqual([]);
  await press(page, 'ゲームに戻る');
  expect(await bought).toBe(true);
  expect(await page.sdk.items()).toMatchObject([{ id: 'stage2', count: 1 }]);

  const canceled = page.sdk.gacha('gacha');
  await press(page, 'やめる');
  expect(await canceled).toEqual([]);
  const failed = expect(page.sdk.gacha('gacha')).rejects.toMatchObject({ code: 'internal' });
  await press(page, '失敗させる');
  await failed;
});

test('TC-239-04: ID の間違いと、押された処理の外からの呼び出しは、直し方が分かる', async () => {
  const t = await start();
  const page = await t.open(t.key);
  const trial = await ready(page);
  await expect(page.sdk.buy('stage3')).rejects.toThrow('buy で使えるのは stage2');
  await expect(page.sdk.buy('gacha')).rejects.toThrow('buy で使えるのは stage2');

  expect(trial.report().restoreCalled).toBe(false);
  const activation = { isActive: false };
  Object.defineProperty(page.window.navigator, 'userActivation', { value: activation });
  trial.next('buy');
  await page.sdk.buy('stage2');
  expect(trial.report()).toMatchObject({ calledOnClick: false });
  expect(trial.report().next).toContain('クリックの処理の中で');
  trial.reset();
  // サーバーが起きるのを待つ間に押しても、押したときのことで決める。
  const slow = await t.open(t.key);
  const pressed = { isActive: true };
  Object.defineProperty(slow.window.navigator, 'userActivation', { value: pressed });
  const waited = slow.sdk.buy('stage2');
  pressed.isActive = false;
  await press(slow, 'やめる');
  expect(await waited).toBe(false);
  expect(slow.sdk.trial?.report().calledOnClick).toBe(true);
  activation.isActive = true;
  trial.next('buy');
  await page.sdk.buy('stage2');
  expect(trial.report().calledOnClick).toBe(true);
});

test('TC-239-07: 買ってから、やめるや失敗を確かめるときも、返金してから開き直すときも、次にすることのとおりに進めば終わる', async () => {
  const t = await start();
  let page = await t.open(t.key);
  let trial = await ready(page);
  const reload = async () => {
    page = await t.open(t.key, LOCAL, page.storage());
    trial = await ready(page);
    await page.sdk.items();
  };
  for (const [id, call] of [
    ['stage2', () => page.sdk.buy('stage2')],
    ['gacha', () => page.sdk.gacha('gacha')],
  ] as const) {
    trial.next('buy');
    expect(await call(), id).toBeTruthy();
  }
  trial.refund();
  await reload();
  // 次にすることを文のとおりに行う。30回で終わらなければ、行き止まりがある。
  const done: string[] = [];
  for (let i = 0; i < 30 && !trial.report().done; i += 1) {
    const next = trial.report().next ?? '';
    done.push(next);
    if (next.includes('trial.refund()')) trial.refund();
    if (next.includes('読み込み直し')) await reload();
    const outcome = /trial\.next\('(\w+)'\)/.exec(next)?.[1];
    if (outcome) {
      trial.next(outcome as 'buy');
      await (next.includes('「stage2」') ? page.sdk.buy('stage2') : page.sdk.gacha('gacha')).catch(
        () => undefined,
      );
    }
    if (next.includes('restore()')) await page.sdk.restore();
  }
  expect(trial.report().done, done.join('\n')).toBe(true);

  // 持っている品を買っても、次の結果の指定を、別の商品に持ち越さない。
  trial.next('buy');
  await page.sdk.buy('stage2');
  trial.next('fail');
  expect(await page.sdk.buy('stage2')).toBe(true);
  const gacha = page.sdk.gacha('gacha');
  await press(page, 'やめる');
  expect(await gacha).toEqual([]);

  // 持っているままでは、やめる動きは確かめられない。
  trial.reset();
  trial.next('buy');
  await page.sdk.buy('stage2');
  trial.next('cancel');
  await page.sdk.gacha('gacha');
  expect(trial.report().next).toContain('trial.refund()');
});

test('TC-239-09: 同じ品が付く商品がいくつあっても、使うと減る品があっても、次にすることのとおりに進めば終わる', async () => {
  const t = await start({
    items: {
      night: { name: '夜' },
      star: { name: '星' },
      potion: { name: '薬', consumable: true },
    },
    products: {
      all: { name: 'セット', price: 500, grants: { night: 1, star: 1 } },
      night: { name: '夜', price: 300 },
      potions: { name: '薬5本', price: 100, grants: { potion: 5 } },
    },
  });
  let page = await t.open(t.key);
  let trial = await ready(page);
  const done: string[] = [];
  for (let i = 0; i < 40 && !trial.report().done; i += 1) {
    const next = trial.report().next ?? '';
    done.push(next);
    if (next.includes('trial.refund()')) trial.refund();
    if (next.includes('読み込み直し')) {
      page = await t.open(t.key, LOCAL, page.storage());
      trial = await ready(page);
      await page.sdk.items();
    }
    const [, outcome] = /trial\.next\('(\w+)'\)/.exec(next) ?? [];
    const [, id = ''] = /「(all|night|potions)」/.exec(next) ?? [];
    if (outcome) {
      trial.next(outcome as 'buy');
      await page.sdk.buy(id).catch(() => undefined);
    }
    if (next.includes('restore()')) await page.sdk.restore();
  }
  expect(trial.report().done, done.join('\n')).toBe(true);

  // 使うと減る品は、持っていても、また買える。
  trial.reset();
  for (const count of [5, 10]) {
    trial.next('buy');
    expect(await page.sdk.buy('potions')).toBe(true);
    expect(await page.sdk.items()).toMatchObject([{ id: 'potion', consumable: true, count }]);
  }
});

test('TC-246-01: 返金を確かめる前に持ち物がなくなっていても、返金のあとで買い直しても、次にすることのとおりに進めば終わる', async () => {
  const t = await start({
    items: { night: { name: '夜' } },
    products: { night: { name: '夜', price: 300, grants: { night: 1 } } },
  });
  let page = await t.open(t.key);
  let trial = await ready(page);
  const reload = async () => {
    page = await t.open(t.key, LOCAL, page.storage());
    trial = await ready(page);
    await page.sdk.items();
  };
  const buy = async (outcome: 'buy' | 'cancel' | 'fail') => {
    trial.next(outcome);
    await page.sdk.buy('night').catch(() => undefined);
  };
  for (const outcome of ['cancel', 'fail', 'buy'] as const) await buy(outcome);
  await reload();
  // ほかを見届ける前の返金は、消えるのを見たことにしない。見るように伝えていないため。
  trial.refund();
  await reload();
  await page.sdk.restore();
  expect(trial.report()).toMatchObject({ done: false, goneAfterRefund: false });
  expect(trial.report().next).toContain("trial.next('buy')");
  await buy('buy');
  expect(trial.report().next).toContain('trial.refund()');
  trial.refund();
  await buy('buy');
  expect(trial.report().next).toContain('trial.refund()');
  await reload();
  expect(trial.report().done).toBe(false);
  trial.refund();
  await reload();
  expect(trial.report()).toMatchObject({ done: true, goneAfterRefund: true });
});

test('TC-246-03: 前の版のお試しの記録が残っていても、商品が増えても、最後まで進める', async () => {
  const night = { name: '夜', price: 300, grants: { night: 1 } };
  const t = await start({ items: { night: { name: '夜' } }, products: { night } });
  const seen = { bought: true, canceled: true, failed: true, shownAfterReload: true };
  const old = { visits: 3, products: { night: seen }, restoreCalled: true, calledOffClick: false };
  const item = { id: 'night', name: '夜', count: 1, visit: 1 };
  const name = `tameshi:${t.game.id}`;
  for (const items of [[item], []]) {
    const first = await t.open(t.key);
    const storage = first.storage();
    storage.local[name] = JSON.stringify({ ...old, items });
    let page = await t.open(t.key, LOCAL, storage);
    let trial = await ready(page);
    for (let i = 0; i < 6 && !trial.report().done; i += 1) {
      const next = trial.report().next ?? '';
      if (next.includes("trial.next('buy')")) {
        trial.next('buy');
        await page.sdk.buy('night');
      }
      if (next.includes('trial.refund()')) trial.refund();
      if (next.includes('読み込み直し')) {
        page = await t.open(t.key, LOCAL, page.storage());
        trial = await ready(page);
        await page.sdk.items();
      }
    }
    expect(trial.report()).toMatchObject({ done: true, goneAfterRefund: true });

    // 済んだあとに買い直しても、済んだまま。初めて買う商品があれば、返金のあとをもう一度見る。
    trial.next('buy');
    await page.sdk.buy('night');
    expect(trial.report().done).toBe(true);
    const after = page.storage();
    const kept = JSON.parse(after.local[name] ?? '{}') as object;
    const more = { items: [], products: { night: { ...seen, bought: false } } };
    after.local[name] = JSON.stringify({ ...kept, ...more });
    page = await t.open(t.key, LOCAL, after);
    trial = await ready(page);
    trial.next('buy');
    await page.sdk.buy('night');
    expect(trial.report().done).toBe(false);
  }
});

test('TC-239-08: サーバーが眠っていても、起きるまで待ってお試しになる。断る返事も、どのサイトからも読める', async () => {
  const t = await start();
  asleep.now = true;
  try {
    const refused = await app.request(`/ai/t/${t.key}.json`);
    expect(refused.status).toBe(503);
    expect(refused.headers.get('access-control-allow-origin')).toBe('*');
    const page = await t.open(t.key);
    await vi.waitFor(() => expect(page.requests.length).toBeGreaterThan(0));
    const bought = page.sdk.buy('stage2');
    asleep.now = false;
    await vi.waitFor(() => expect(page.sdk.trial).toBeDefined(), 5_000);
    await press(page, 'やめる');
    expect(await bought).toBe(false);
    expect(page.popups).toEqual([]);
  } finally {
    asleep.now = false;
  }
});

test('TC-239-05: 合い鍵のファイルは、どのサイトからも読め、秘密を含まない。作っていない合い鍵では、データベースを起こさない', async () => {
  const t = await start();
  const response = await app.request(`/ai/t/${t.key}.json`);
  expect(Object.fromEntries(response.headers)).toMatchObject({
    'access-control-allow-origin': '*',
    'cache-control': 'public, max-age=60, stale-if-error=0',
  });
  expect(await response.json()).toEqual({
    ...{ game: t.game.id, sites: [GAME_ORIGIN] },
    products: await h.core.listProducts(t.game.id),
    consumables: [],
    stopped: [],
  });
  asleep.now = true;
  asleep.asked = 0;
  const flipped = t.key.replace(/.$/, (last) => (last === '0' ? '1' : '0'));
  expect((await app.request(`/ai/t/${flipped}.json`)).status).toBe(404);
  expect(asleep.asked).toBe(0);
  expect((await app.request(`/ai/t/${t.key}.json`)).status).toBe(503);
  asleep.now = false;

  await h.core.setClosed(t.developer, true);
  expect((await app.request(`/ai/t/${t.key}.json`)).status).toBe(404);
});

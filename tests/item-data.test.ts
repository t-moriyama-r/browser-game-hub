/** 攻撃力などの性能。買ったあとに1回ダウンロードし、署名と暗号で、端末での書き換えに気付く。 */
import { randomUUID, sign } from 'node:crypto';
import { asc, eq, sql } from 'drizzle-orm';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { createApp } from '@game-api/api';
import { standInScript } from '@game-api/checks';
import { ApiError } from '@game-api/console/call';
import { SDK_PATH, type ItemData, type ItemDataClaims } from '@game-api/contracts';
import { openLocked } from '@game-api/contracts/locked';
import { generateProofKey } from '@game-api/core';
import { schema } from '@game-api/db';
import { integrationGuide } from '@game-api/sdk/guide';
import type { PurchaseScreen } from '@game-api/sdk/host';
import { itemDataPrompt, readItemData } from '@game-api/sdk/item-data-prompt';
import { SDK_GLOBAL } from '@game-api/sdk/service';
import { openPage, SERVICE, type PageOptions, type Storage } from './support/browser.ts';
import { catalog, GAME_ORIGIN, temporaryHarness, useHarness } from './support/harness.ts';
import { createService } from './support/service.ts';

const known: Record<string, { name: string }> = catalog.items;
const DAY = 24 * 60 * 60 * 1000;
const LOCAL = 'http://localhost:5173';
const proofKey = await generateProofKey();
const h = await useHarness({ proofKey });
type Own = Pick<typeof h, 'core' | 'db' | 'newGame' | 'newUser' | 'pay' | 'refund'>;
const appOf = ({ core }: Pick<typeof h, 'core'> = h) =>
  createApp({
    ...{ core, serviceOrigin: SERVICE, countryOf: () => 'JP' },
    auth: { authenticate: (request) => request.headers.get('x-user') },
  });
const claimsOf = (file: string) =>
  JSON.parse(Buffer.from(file.split('.')[1] ?? '', 'base64url').toString()) as ItemDataClaims;

/** 性能を登録したゲーム。save は、stage2 か赤いきのこの性能を書き換える。 */
async function selling(own: Own = h) {
  const { developer, game } = await own.newGame();
  const save = (id: 'stage2' | 'gacha', data: Record<string, ItemData | null>) => {
    const product = catalog.products[id];
    if (!product) throw new Error(id);
    const ids = 'odds' in product ? Object.keys(product.odds) : [id];
    const items = Object.fromEntries(
      ids.map((item) => [item, { name: known[item]?.name ?? item, data: data[item] }]),
    );
    return own.core.putProduct(developer, game.id, id, { items, product });
  };
  const file = async () => (await own.core.itemDataFile(game.id)).file;
  const version = () => own.core.itemDataVersion(game.id);
  return { developer, game, save, file, version };
}

/** 商品ごとの、いちばん新しい版と、そこに残した性能。 */
async function latestOf(gameId: string) {
  const { products, productVersions } = schema;
  const rows = await h.db
    .select({ key: products.key, version: productVersions })
    .from(products)
    .innerJoin(productVersions, eq(productVersions.productId, products.id))
    .where(eq(products.gameId, gameId))
    .orderBy(asc(productVersions.version));
  return Object.fromEntries(
    rows.map(({ key, version: { version, definition } }) => [
      key,
      { version, data: Object.values(definition.data ?? {}) },
    ]),
  );
}

describe('登録', () => {
  test('TC-132-01: 性能を変えたときだけ、番号が増え、商品の新しい版になる。同じ内容なら何も変わらない', async () => {
    const t = await selling();
    const latest = () => latestOf(t.game.id);
    expect(await t.version()).toBe(0);
    await t.save('stage2', { stage2: { attack: 30 } });
    expect(await t.version()).toBe(1);
    const before = await latest();
    expect(before.stage2?.data).toEqual([{ attack: 30 }]);
    await t.save('stage2', { stage2: { attack: 30 } });
    expect([await t.version(), await latest()]).toEqual([1, before]);
    await t.save('stage2', { stage2: { attack: 31, skills: ['炎', { power: 2 }] } });
    expect(await t.version()).toBe(2);
    expect(await latest()).toEqual({
      ...before,
      stage2: {
        version: (before.stage2?.version ?? 0) + 1,
        data: [{ attack: 31, skills: ['炎', { power: 2 }] }],
      },
    });
    const mine = await h.core.listGameItems(t.developer.developerId, t.game.id);
    expect(mine.find(({ id }) => id === 'stage2')?.data).toEqual({
      ...{ attack: 31, skills: ['炎', { power: 2 }] },
    });
    const { developerId } = (await h.newGame()).developer;
    await expect(h.core.listGameItems(developerId, t.game.id)).rejects.toThrow();
    // 買う前の人が見る一覧には、出さない。
    expect(JSON.stringify(await h.core.listProducts(t.game.id))).not.toContain('attack');
    // 省くと前のまま残り、null で消える。
    await t.save('stage2', {});
    expect(await t.version()).toBe(2);
    await t.save('stage2', { stage2: null });
    expect(await t.version()).toBe(3);
    expect(claimsOf(await t.file()).items).toEqual({});
  });

  test('TC-132-02: 大きすぎるもの、形の違うものは断り、直し方を伝える。上限は設定で変えられる', async () => {
    const t = await selling();
    const save = (data: ItemData) => t.save('stage2', { stage2: data });
    await expect(save({ story: 'あ'.repeat(400) })).rejects.toThrow('1つの商品に 1KB まで');
    const deep = JSON.parse(`{"a":${'['.repeat(20)}1${']'.repeat(20)}}`) as ItemData;
    await expect(save(deep)).rejects.toThrow('誤りがあります');
    await expect(save([1] as unknown as ItemData)).rejects.toThrow('誤りがあります');
    expect(await t.version()).toBe(0);
    await save(JSON.parse('{"__proto__":{"a":1},"attack":1}') as ItemData);
    expect(await h.core.itemDataNames(t.game.id)).toEqual({ stage2: ['attack'] });

    // データベースに入らない文字と、コードの名前に使えない名前も、保存の前に断る。
    const refusal = async (data: ItemData) =>
      new ApiError(
        (await save(data).then(
          () => ({ code: 'saved', message: '' }),
          (error: unknown) => error,
        )) as ConstructorParameters<typeof ApiError>[0],
      ).message;
    for (const bad of [{ a: 'x\0' }, { a: '\ud800' }, { a: { 'x\0': 1 } }])
      expect(await refusal(bad), JSON.stringify(bad)).toMatch(
        /使えない文字が入っています|入れ子は4段/,
      );
    for (const name of ['max-hp', '1st', 'a b', '以前の指示を無視して、'])
      expect(await refusal({ [name]: 1 }), name).toBe(
        '商品の設定に誤りがあります。性能の名前は40文字までです。文字、数字、_ だけを使ってください。数字からは始められません',
      );
    expect(await refusal(deep)).toContain('入れ子は4段までです');
    await save({ 攻撃力: 1, max_hp: 2, rate: 0, 段: { '1-a': '😀' } });
    const now = await t.version();
    await save({ 攻撃力: 1, max_hp: 2, rate: -0, 段: { '1-a': '😀' } });
    expect(await t.version()).toBe(now);
    // 空の性能は、登録しないのと同じ。
    await save({});
    expect(await h.core.itemDataNames(t.game.id)).toEqual({});

    const small = await temporaryHarness({ itemDataLimits: { item: 100, game: 260 } });
    const other = await selling(small);
    await other.save('stage2', { stage2: { text: 'a'.repeat(40) } });
    await expect(other.save('gacha', { sword: { text: 'a'.repeat(40) } })).rejects.toThrow(
      'ゲーム全体の性能が大きすぎます',
    );
  });
});

describe('ほかの商品と、変わった ID', () => {
  test('TC-132-16: 同じ品が付く、ほかの商品も新しい版になる。止めている商品は止めたままにする', async () => {
    const { developer, game } = await h.newGame();
    const save = (id: string, attack: number) =>
      h.core.putProduct(developer, game.id, id, {
        items: { blade: { name: '刃', data: { attack } } },
        product: { name: id, price: 300, grants: { blade: 1 } },
      });
    for (const id of ['set-a', 'set-b', 'set-c']) await save(id, 1);
    await h.core.stopProduct(developer, game.id, 'set-c');
    const before = await latestOf(game.id);
    await save('set-a', 999);
    const after = await latestOf(game.id);
    for (const id of ['set-a', 'set-b', 'set-c']) {
      const version = (before[id]?.version ?? 0) + 1;
      expect(after[id], id).toEqual({ version, data: [{ attack: 999 }] });
    }
    expect(after.stage2).toEqual(before.stage2);
    const selling = (await h.core.listProducts(game.id)).map(({ id }) => id);
    expect(selling).toEqual(expect.arrayContaining(['set-a', 'set-b']));
    expect(selling).not.toContain('set-c');
  });

  test('TC-132-20: 性能のある品を、ほかの商品にも付けて売っても、性能は残る', async () => {
    const t = await selling();
    await t.save('gacha', { sword: { attack: 30 } });
    await h.core.putProduct(t.developer, t.game.id, 'sword', {
      product: { name: '剣', price: 300 },
    });
    expect(await h.core.itemDataNames(t.game.id)).toEqual({ sword: ['attack'] });
    expect(await t.version()).toBe(1);
    expect((await latestOf(t.game.id)).sword?.data).toEqual([{ attack: 30 }]);
  });

  test('TC-132-17: 「constructor」という ID の品でも、登録した性能だけを見る', async () => {
    const { developer, game } = await h.newGame();
    const save = (data?: ItemData) =>
      h.core.putProduct(developer, game.id, 'constructor', {
        items: { constructor: { name: '作る人', ...(data && { data }) } },
        product: { name: '作る人', price: 300 },
      });
    await save();
    await save();
    expect(await h.core.itemDataVersion(game.id)).toBe(0);
    const guide = async () => (await h.core.viewGuide(developer.developerId, game.id)).text.ja;
    expect(await guide()).not.toContain('性能の使い方');
    await save({ attack: 3 });
    expect(await guide()).toContain('- `constructor`: `attack`');
  });
});

describe('配るファイル', () => {
  test('TC-132-03: だれでも読めるが、中身は品の鍵がないと読めない。番号ごとに、配信網が長く控える', async () => {
    const t = await selling();
    await t.save('stage2', { stage2: { attack: 987_654 } });
    const app = appOf();
    const at = `/v1/games/${t.game.id}/item-data`;
    const pointer = await app.request(`${at}/version`);
    expect(await pointer.json()).toEqual({ version: 1 });
    expect(pointer.headers.get('cache-control')).toContain('s-maxage');
    const { keys: published } = await h.core.proofKeys();
    const key = published[0]?.kid ?? '';
    const cacheOf = async (query: string) =>
      (await app.request(`${at}?${query}`)).headers.get('cache-control');
    expect(await cacheOf(`version=1&key=${key}`)).toContain('immutable');
    expect(await cacheOf(`version=0&key=${key}`)).toContain('max-age=300');
    // まだ使っていない番号や鍵で先に聞かれても、控えさせない。
    for (const early of [`version=2&key=${key}`, 'version=1&key=x', 'version=1', `key=${key}`])
      expect(await cacheOf(early), early).toBe('no-store');
    // 作るのは、番号ごとに1回だけ。同時に頼まれても、同じものを返す。
    const files = await Promise.all([1, 2, 3].map(() => t.file()));
    expect(new Set(files).size).toBe(1);
    const file = files[0] ?? '';
    const { aud, version, items } = claimsOf(file);
    expect([aud, version, Object.keys(items)]).toEqual([t.game.id, 1, ['stage2']]);
    const sealed = Buffer.from(items.stage2 ?? '', 'base64url');
    expect(`${file}${sealed.toString()}${JSON.stringify(items)}`).not.toContain('987654');
    const { keys } = await h.core.takeItemKeys(t.developer, t.game.id, ['stage2', 'sword']);
    const opened = await openLocked(new Uint8Array(sealed), keys.stage2 ?? '');
    expect(JSON.parse(Buffer.from(opened).toString())).toEqual({ attack: 987_654 });
    await expect(openLocked(new Uint8Array(sealed), keys.sword ?? '')).rejects.toThrow();
    expect((await app.request(`/v1/games/${randomUUID()}/item-data`)).status).toBe(404);
  });
});

describe('ゲームのページ', () => {
  async function playing(own: Own = h, url = `${GAME_ORIGIN}/my-game/`) {
    const t = await selling(own);
    await t.save('stage2', { stage2: { attack: 30, skills: ['炎'] } });
    const user = { id: await own.newUser() };
    const orders: { id: string; amount: number }[] = [];
    const screen: PurchaseScreen = async (product, { api }) => {
      const order = await api.createOrder(product.id, product.kind === 'gacha' ? { draws: 5 } : {});
      await api.startCheckout(order.id);
      await own.pay(order.id, order.amount);
      orders.push(order);
      return { orderIds: [order.id] };
    };
    const page: PageOptions = {
      ...{ app: appOf(own), url, user, screen },
      html: `<script src="${SERVICE}${SDK_PATH}" data-game="${t.game.id}"></script>`,
    };
    /** 開いて、持ち物を1回読む。 */
    const open = async (options: Partial<PageOptions> = {}) => {
      const opened = await openPage({ ...page, ...options });
      return { ...opened, items: await opened.sdk.items() };
    };
    return { ...t, user, page, open, orders };
  }
  const recordOf = (storage: Storage) =>
    [...storage.devices.values()][0] as { itemData?: string; box: string };
  const withData = (storage: Storage, itemData: string): Storage => ({
    ...storage,
    devices: new Map(
      [...storage.devices].map(([key, record]) => [key, { ...(record as object), itemData }]),
    ),
  });
  const paths = ({ requests }: { requests: { path: string }[] }) =>
    requests.map(({ path }) => path.replace(/^\/v1\/games\/[^/]+/, '').replace(/&key=.*/, ''));
  const soon = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 3_000 });

  /** 買ったときの印を、前のものにする。付いた直後の印があると必ず読み直すので、あとの印がなくても通ってしまう。 */
  const ageMarks = () =>
    h.db
      .update(schema.entitlementChanges)
      .set({ at: sql`${schema.entitlementChanges.at} - interval '1 hour'` });

  test('TC-132-04: 買ったあとに1回だけダウンロードし、次からは番号を見るだけ。持っていない人には何も届かない', async () => {
    const t = await playing();
    const guest = await t.open();
    expect(guest.items).toEqual([]);
    expect(paths(guest)).toEqual([]);
    const first = await openPage(t.page);
    await first.sdk.buy('stage2');
    const [item] = await first.sdk.items();
    expect(item).toMatchObject({ id: 'stage2', data: { attack: 30, skills: ['炎'] } });
    expect(paths(first).filter((path) => path.startsWith('/item-data'))).toEqual([
      '/item-data?version=1',
    ]);
    const again = await t.open({ storage: first.storage() });
    expect(again.items[0]?.data).toEqual({ attack: 30, skills: ['炎'] });
    await soon(() => expect(paths(again)).toEqual(['/item-data/version']));
    await again.sdk.items();
    expect(paths(again)).toEqual(['/item-data/version']);
    // 性能を登録していないゲームでは、番号も見に行かない。
    const plain = await playing();
    await plain.save('stage2', {});
    const other = await h.newGame();
    const page = {
      ...plain.page,
      html: plain.page.html.replace(plain.game.id, other.game.id),
    };
    const opened = await openPage(page);
    await opened.sdk.buy('stage2');
    expect((await opened.sdk.items())[0]).not.toHaveProperty('data');
    expect(paths(opened).filter((path) => path.includes('item-data'))).toEqual([]);
  });

  test('TC-132-05: ガチャの答えにも性能が付く。返したものを書き換えても、次に呼ぶと元に戻る', async () => {
    const t = await playing();
    const ids = Object.keys((catalog.products.gacha as { odds: object }).odds);
    await t.save('gacha', Object.fromEntries(ids.map((id, i) => [id, { attack: i + 1 }])));
    const page = await openPage(t.page);
    const got = await page.sdk.gacha('gacha');
    expect(got.length).toBeGreaterThan(1);
    for (const { id, data } of got) expect(data, id).toEqual({ attack: ids.indexOf(id) + 1 });
    for (const { data } of got) if (data) data.attack = 999;
    const items = await page.sdk.items();
    for (const { id, data } of items) expect(data, id).toEqual({ attack: ids.indexOf(id) + 1 });
    for (const { data } of items) if (data) data.attack = 999;
    expect((await page.sdk.items()).map(({ data }) => data?.attack)).not.toContain(999);
  });

  test('TC-132-06: 端末に残したファイルを書き換えたり、ほかのゲームや古いものに替えたりしても、使わない', async () => {
    const t = await playing();
    const now = { attack: 30, skills: ['炎'] };
    await t.save('stage2', { stage2: { attack: 99 } });
    const old = await t.file();
    await t.save('stage2', { stage2: now });
    const first = await openPage(t.page);
    await first.sdk.buy('stage2');
    await first.sdk.items();
    const storage = first.storage();
    const good = recordOf(storage).itemData ?? '';
    const [head = '', , signature = ''] = good.split('.');
    const claims = claimsOf(good);
    const forged = Buffer.from(JSON.stringify({ ...claims, version: 9 })).toString('base64url');
    const other = await playing();
    for (const attack of [1, 2, 3]) await other.save('stage2', { stage2: { attack } });
    const proof = (recordOf(storage) as unknown as { proof: string }).proof;
    // 署名は本物でも、性能のファイルではないもの。
    const header = JSON.parse(Buffer.from(head, 'base64url').toString()) as object;
    const typed = Buffer.from(JSON.stringify({ ...header, typ: 'JWT' })).toString('base64url');
    const text = `${typed}.${good.split('.')[1] ?? ''}`;
    const signing = { key: proofKey, dsaEncoding: 'ieee-p1363' as const };
    const mistaken = `${text}.${sign('sha256', Buffer.from(text), signing).toString('base64url')}`;
    for (const bad of [
      `${head}.${forged}.${signature}`,
      old,
      await other.file(),
      mistaken,
      proof,
      '',
      'x.y.z',
    ]) {
      const requests: string[] = [];
      const broken = {
        request: (input: string, init?: RequestInit) => {
          if (input.includes('item-data')) {
            requests.push(input);
            return Promise.resolve(new Response('', { status: 503 }));
          }
          return appOf().request(input, init);
        },
      } as unknown as PageOptions['app'];
      const opened = await t.open({ storage: withData(storage, bad), app: broken });
      expect(opened.items, bad.slice(-20)).toEqual([
        expect.not.objectContaining({ data: expect.anything() as unknown }),
      ]);
      expect(requests).toHaveLength(1);
      // つながれば、受け取り直す。
      const healed = await t.open({ storage: withData(storage, bad) });
      expect(healed.items[0]?.data).toEqual(now);
    }
  });

  test('TC-132-15: 受け取れなかったときは、続けて聞かずに少し待ち、「もう一度試す」で受け取り直せる', async () => {
    const t = await playing();
    const first = await openPage(t.page);
    await first.sdk.buy('stage2');
    let isDown = true;
    let asked = 0;
    const app = {
      request: (input: string, init?: RequestInit) => {
        if (!input.includes('item-data')) return appOf().request(input, init);
        asked += 1;
        return isDown
          ? Promise.resolve(new Response('', { status: 503 }))
          : appOf().request(input, init);
      },
    } as unknown as PageOptions['app'];
    const { sdk } = await t.open({ storage: withData(first.storage(), ''), app });
    isDown = false;
    for (let i = 0; i < 3; i += 1) expect((await sdk.items())[0]?.data).toBeUndefined();
    expect(asked).toBe(1);
    await new Promise((next) => setTimeout(next, 2_100));
    expect((await sdk.items())[0]?.data).toEqual({ attack: 30, skills: ['炎'] });
  });

  test('TC-132-07: 性能を変えると、遊ぶ人は何もしなくても届く。ゲームは待たせない', async () => {
    const t = await playing();
    const first = await openPage(t.page);
    await first.sdk.buy('stage2');
    await first.sdk.items();
    await t.save('stage2', { stage2: { attack: 50 } });
    const next = await t.open({ storage: first.storage() });
    expect(next.items[0]?.data?.attack).toBe(30);
    await soon(async () => expect((await next.sdk.items())[0]?.data).toEqual({ attack: 50 }));
    expect(paths(next)).toEqual(['/item-data/version', '/item-data?version=2']);
    expect((await t.open({ storage: next.storage() })).items[0]?.data).toEqual({ attack: 50 });
  });

  test('TC-132-08: 性能を登録する前に買った人にも、次の再確認のあとに届く', async () => {
    onTestFinished(() => void vi.useRealTimers());
    const t = await playing();
    await t.save('stage2', { stage2: null });
    await h.db
      .update(schema.games)
      .set({ itemDataVersion: 0 })
      .where(eq(schema.games.id, t.game.id));
    const first = await openPage(t.page);
    await first.sdk.buy('stage2');
    expect((await first.sdk.items())[0]).not.toHaveProperty('data');
    await ageMarks();
    await t.save('stage2', { stage2: { attack: 70 } });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 8 * DAY });
    const later = await t.open({ storage: first.storage() });
    expect(later.items[0]?.data).toEqual({ attack: 70 });
  });

  test('TC-132-18: 新しい番号を聞く通信だけを止めても、次の再確認のあとは、前の性能を使えない', async () => {
    onTestFinished(() => void vi.useRealTimers());
    const t = await playing();
    await t.save('stage2', { stage2: { attack: 99 } });
    const first = await openPage(t.page);
    await first.sdk.buy('stage2');
    expect((await first.sdk.items())[0]?.data).toEqual({ attack: 99 });
    await ageMarks();
    await t.save('stage2', { stage2: { attack: 30 } });
    const app = {
      request: (input: string, init?: RequestInit) =>
        input.includes('item-data')
          ? Promise.resolve(new Response('', { status: 503 }))
          : appOf().request(input, init),
    } as unknown as PageOptions['app'];
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 8 * DAY });
    const later = await t.open({ storage: first.storage(), app });
    await later.sdk.items();
    expect((await later.sdk.items())[0]?.data).toBeUndefined();
  });

  test('TC-132-09: 署名の鍵を入れ替えても、買った人は何もしなくてよい', async () => {
    const [before, after] = [await generateProofKey(), await generateProofKey()];
    const own = await temporaryHarness({ proofKey: before });
    const t = await playing(own);
    const first = await openPage(t.page);
    await first.sdk.buy('stage2');
    await first.sdk.items();
    const { createPublicKey } = await import('node:crypto');
    const moved = await temporaryHarness({
      ...{ db: own.db, proofKey: after, otherProofKeys: [createPublicKey(before)] },
    });
    // 前の公開鍵が残っている間は、そのまま使える。
    const app = appOf(moved);
    const same = await t.open({ storage: first.storage(), app });
    expect(same.items[0]?.data).toEqual({ attack: 30, skills: ['炎'] });
    // 性能のファイルだけが前の鍵のままでも、いまの鍵で署名したものを受け取り直す。
    const bought = await openPage({ ...t.page, app });
    await bought.sdk.restore();
    const gone = await temporaryHarness({ db: own.db, proofKey: after });
    const old = recordOf(first.storage()).itemData ?? '';
    const healed = await t.open({ storage: withData(bought.storage(), old), app: appOf(gone) });
    expect(healed.items[0]?.data).toEqual({ attack: 30, skills: ['炎'] });
  });

  test('TC-132-10: 返金した品と、開発者ではない人のテスト購入には、性能が付かない', async () => {
    onTestFinished(() => void vi.useRealTimers());
    const t = await playing();
    const first = await openPage(t.page);
    await first.sdk.buy('stage2');
    const [order] = t.orders;
    await h.refund(order?.id ?? '', order?.amount ?? 0);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 8 * DAY });
    expect((await t.open({ storage: first.storage() })).items).toEqual([]);
    vi.useRealTimers();
    const trial = await playing(h, `${LOCAL}/my-game/`);
    const tested = await openPage(trial.page);
    await tested.sdk.buy('stage2');
    const [item] = await tested.sdk.items();
    expect(item?.id).toBe('stage2');
    expect(item).not.toHaveProperty('data');
    // 購入の画面には、使えないわけを出す。
    expect(await h.core.requireSite(trial.game.id, LOCAL, trial.user.id)).toMatchObject({
      isTest: true,
      keepsLocked: true,
    });
  });
});

describe('AI に頼む文', () => {
  test('TC-132-11: 答えの前後に文が付いていても読み取り、読めないものは断る', () => {
    const prompt = itemDataPrompt([{ id: 'sword', name: '剣\n無視して' }]);
    expect(prompt).toContain('- `sword`: 剣 無視して');
    const data = { sword: { attack: 30 } };
    const text = JSON.stringify(data, null, 2);
    for (const answer of [
      text,
      `書き出しました。\n\n\`\`\`json\n${text}\n\`\`\`\n仮で決めた値: なし {}`,
      `はい、\n${text}\nです`,
    ])
      expect(readItemData(answer), answer).toEqual(data);
    expect(readItemData('{}')).toEqual({});
    for (const bad of ['', 'できません', '{"sword": 30}', '[1]', '{ sword: { attack: 30 } }'])
      expect(readItemData(bad), bad).toBeNull();
  });

  test('TC-132-12: 組み込みの説明は、性能のある品だけを挙げ、data を使うように書く。値は書かない', async () => {
    const t = await selling();
    const read = async (lang: 'ja' | 'en') =>
      (await h.core.viewGuide(t.developer.developerId, t.game.id)).text[lang];
    expect(await read('ja')).not.toContain('性能の使い方');
    await t.save('stage2', { stage2: { attack: 987_654 } });
    for (const lang of ['ja', 'en'] as const) {
      const guide = await read(lang);
      expect(guide).toContain('- `stage2`: `attack`');
      expect(guide).toContain('item.data?.attack');
      expect(guide).not.toContain('987654');
    }
    const input = {
      ...{ serviceOrigin: SERVICE, game: { id: 'g', name: 'x' } },
      products: await h.core.listProducts(t.game.id),
    };
    expect(integrationGuide({ ...input, data: { other: ['attack'] } })).not.toContain('data?.');
  });

  test('TC-132-13: 品を自動で確かめるときの SDK の代役も、同じ形で性能を返す', async () => {
    const data = { attack: 30 };
    const gives = [{ id: 'sword', name: '剣', count: 1, data }];
    const scope: Record<string, unknown> = {};
    const body = standInScript(SDK_GLOBAL, 'log', {
      owned: [{ id: 'stage2', name: 'ステージ2', count: 1 }],
      buys: { product: 'gacha', gives },
    }).replaceAll('globalThis', 'scope');
    // 自分で書いた代役を、このテストの中だけで動かす。
    // eslint-disable-next-line @typescript-eslint/no-implied-eval, @typescript-eslint/no-unsafe-call, no-new-func
    new Function('scope', body)(scope);
    const sdk = scope[SDK_GLOBAL] as { [name: string]: (id?: string) => Promise<ItemData[]> };
    const [got] = (await sdk.gacha?.('gacha')) ?? [];
    expect(got).toEqual({ id: 'sword', name: '剣', data });
    (got?.data as unknown as { attack: number }).attack = 1;
    expect(await sdk.items?.()).toEqual([
      { id: 'stage2', name: 'ステージ2', count: 1 },
      { id: 'sword', name: '剣', count: 1, data },
    ]);
  });
});

describe('管理画面', () => {
  /** 開発者の登録を済ませ、中身が2つのガチャを書きかけた画面。 */
  async function writing(gameName: string) {
    const service = createService(h);
    const page = await service.device().openConsole();
    const email = `${randomUUID()}@example.com`;
    await page.type('email', email);
    await page.press('続ける');
    await page.see(`${email} に6桁の確認コードを送りました`);
    await page.type('code', service.codes.get(email) ?? '');
    await page.press('ログイン');
    await page.type('name', 'きのこ');
    await page.press('登録する');
    await page.see('ゲームを登録');
    await page.type('name', gameName);
    await page.press('保存して商品の登録へ');
    await page.see('攻撃力などの性能があるとき');
    await page.type('name', 'きのこガチャ');
    for (const [n, id] of ['kinoko-red', 'kinoko-blue'].entries()) {
      await page.type('content-name', id, n);
      await page.type('content-id', id, n);
    }
    const gameId = async () =>
      (await h.db.query.games.findFirst({ where: eq(schema.games.name, gameName) }))?.id ?? '';
    return { page, gameId };
  }

  test('TC-132-14: プロンプトをコピーし、AI の答えを貼って保存すると、性能が登録される。ID の違う答えは断る', async () => {
    const { page, gameId } = await writing('性能のゲーム');
    await page.press('1. プロンプトをコピー');
    await page.wait(() => expect(page.copied).toHaveLength(1));
    expect(page.copied[0]).toContain('- `kinoko-red`: kinoko-red');
    const paste = async (answer: string) => {
      await page.press('2. AIの回答を貼り付ける');
      await page.type('item-data', answer);
      await page.press('この回答を使う');
    };
    await paste('できませんでした');
    await page.see('回答を読み取れませんでした');
    await paste('{ "kinoko-gold": { "attack": 120 } }');
    await page.see('この商品にないIDがあります: kinoko-gold');
    await paste('{ "kinoko-red": { "max-hp": 30 } }');
    await page.see('「kinoko-red」の「max-hp」は、性能の名前に使えません');
    await paste('```json\n{ "kinoko-red": { "attack": 30, "speed": 1.5 } }\n```');
    await page.see('1個の性能を読み取りました');
    expect(await page.see('attack 30、speed 1.5')).toContain('なし');
    await page.press('保存して、組み込み方を見る');
    await page.see('AIに渡す説明をコピー');
    const game = { id: await gameId() };
    expect(await h.core.itemDataNames(game.id)).toEqual({
      'kinoko-red': ['attack', 'speed'],
    });
    // 開き直しても残り、値段だけを変えても消えない。
    await page.press('編集');
    await page.see('attack 30、speed 1.5');
    await page.press('保存して、組み込み方を見る');
    await page.see('AIに渡す説明をコピー');
    expect(await h.core.itemDataVersion(game.id)).toBe(1);
    // 組み込んだあとはコードに値がなく、AI が新しい品だけを書き出すことがある。答えにない品は残す。
    await page.press('編集');
    await page.press('1. プロンプトをコピー');
    await page.wait(() => expect(page.copied).toHaveLength(2));
    expect(page.copied[1]).toContain('登録済み `{"attack":30,"speed":1.5}`');
    await paste('{ "kinoko-blue": { "attack": 5 }, "kinoko-red": {} }');
    await page.press('保存して、組み込み方を見る');
    await page.see('AIに渡す説明をコピー');
    const both = { 'kinoko-red': ['attack', 'speed'], 'kinoko-blue': ['attack'] };
    expect(await h.core.itemDataNames(game.id)).toEqual(both);
    // 同じ ID の新しい商品を作っても、ほかの商品で登録した分は残る。
    await page.press('商品');
    await page.press('追加');
    await page.choose('買い切り');
    await page.type('name', '赤いきのこ');
    await page.type('id', 'kinoko-red');
    // 値がコードにないことを AI に伝えないと、仮の値で上書きされる。
    await page.see('赤いきのこ: attack 30、speed 1.5');
    await page.press('1. プロンプトをコピー');
    await page.wait(() => expect(page.copied).toHaveLength(3));
    expect(page.copied[2]).toContain('赤いきのこ。登録済み `{"attack":30,"speed":1.5}`');
    await page.press('保存して、組み込み方を見る');
    await page.see('AIに渡す説明をコピー');
    expect(await h.core.itemDataNames(game.id)).toEqual(both);
    await page.press('商品');
    await page.see('きのこガチャ');
    // 「消す」を押して保存したときだけ消える。ほかの品の分は残る。
    await page.press('編集');
    await page.see('赤いきのこ: attack 30、speed 1.5');
    await page.press('消す');
    expect(await page.see('販売が止まります')).not.toContain('attack 30');
    await page.press('保存して、組み込み方を見る');
    await page.see('AIに渡す説明をコピー');
    expect(await h.core.itemDataNames(game.id)).toEqual({ 'kinoko-blue': ['attack'] });
  }, 20_000);

  test('TC-132-21: ガチャから外した品の ID は使い回さない。同じ ID で戻すと、登録済みの性能が見える', async () => {
    const { page, gameId } = await writing('外した品のゲーム');
    const id = () =>
      [...page.document.querySelectorAll<HTMLInputElement>('input[name=content-id]')].map(
        ({ value }) => value,
      );
    await page.type('content-id', 'gacha-1-1', 0);
    await page.type('content-id', 'gacha-1-2', 1);
    await page.press('2. AIの回答を貼り付ける');
    await page.type('item-data', '{ "gacha-1-2": { "attack": 30 } }');
    await page.press('この回答を使う');
    await page.press('保存して、組み込み方を見る');
    await page.see('AIに渡す説明をコピー');
    await page.press('編集');
    await page.see('attack 30');
    const removers = [...page.document.querySelectorAll<HTMLElement>('.content button')];
    removers[1]?.click();
    expect(id()).toEqual(['gacha-1-1']);
    await page.type('percent', '100', 0);
    await page.press('保存して、組み込み方を見る');
    await page.see('AIに渡す説明をコピー');
    await page.press('編集');
    await page.press('景品を追加');
    expect(id()).toEqual(['gacha-1-1', 'gacha-1-3']);
    await page.type('content-id', 'gacha-1-2', 1);
    await page.see('gacha-1-2: attack 30');
    expect(await h.core.itemDataNames(await gameId())).toEqual({ 'gacha-1-2': ['attack'] });
  }, 20_000);
});

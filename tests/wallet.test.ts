/** 購入の証明を端末に残し、遊ぶときは端末の中だけで確かめる。 */
import { createPublicKey } from 'node:crypto';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { createApp } from '@game-api/api';
import { SDK_PATH } from '@game-api/contracts';
import { generateProofKey } from '@game-api/core';
import { recheckUrl, type PurchaseScreen } from '@game-api/sdk/host';
import { toFragment } from '@game-api/sdk/protocol';
import { SDK_GLOBAL } from '@game-api/sdk/service';
import {
  newStorage,
  openPage,
  SERVICE,
  type PageOptions,
  type Storage,
} from './support/browser.ts';
import { claimsOf, signAs } from './support/device.ts';
import { full } from './support/indexed-db.ts';
import { by, GAME_ORIGIN, temporaryHarness, useHarness } from './support/harness.ts';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = DAY / 24;
const h = await useHarness({ proofKey: await generateProofKey() });
type Harness = typeof h;
const appOf = (own: Harness, isAwake = () => Promise.resolve(true)) =>
  createApp({
    ...{ core: own.core, serviceOrigin: SERVICE, countryOf: () => 'JP', isAwake },
    auth: { authenticate: (request) => request.headers.get('x-user') },
  });

/** stage2 を買い終えた人の端末。 */
async function bought(own: Harness = h, options: Partial<PageOptions> = {}) {
  const { developer, game } = await own.newGame();
  const user = { id: await own.newUser() };
  const orders: { id: string; amount: number }[] = [];
  const screen = vi.fn<PurchaseScreen>(async (product, { api }) => {
    const order = await api.createOrder(product.id, product.kind === 'gacha' ? { draws: 5 } : {});
    await api.startCheckout(order.id);
    await own.pay(order.id, order.amount);
    orders.push(order);
    return { orderIds: [order.id] };
  });
  const page: PageOptions = {
    ...{ app: appOf(own), url: `${GAME_ORIGIN}/my-game/`, user, screen },
    html: `<script src="${SERVICE}${SDK_PATH}" data-game="${game.id}"></script>`,
    ...options,
  };
  const first = await openPage(page);
  expect(await first.sdk.buy('stage2')).toBe(true);
  let storage = first.storage();
  /** 開き直して、持ち物を見る。端末に残るものは、次に開くときに引き継ぐ。 */
  const reopen = async (more: Partial<PageOptions> = {}) => {
    const opened = await openPage({ ...page, storage, ...more });
    const items = await opened.sdk.items();
    if (!more.storage) storage = opened.storage();
    const asked = opened.requests.map(({ path }) => path);
    return { ...opened, items: items.map(({ id }) => id), asked };
  };
  return { developer, game, user, orders, page, first, reopen, storage: () => storage, screen };
}
const travel = (ms: number) =>
  void vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms }) as unknown;
const backToNow = () => onTestFinished(() => void vi.useRealTimers());
const recordOf = (storage: Storage) =>
  [...storage.devices.values()][0] as {
    proof: string;
    keys: CryptoKeyPair;
    receivedAt: number;
    token: string;
  };
const withRecord = (storage: Storage, changes: object): Storage => ({
  ...storage,
  devices: new Map(
    [...storage.devices].map(([id, record]) => [id, { ...(record as object), ...changes }]),
  ),
});
const RENEW = '/v1/me/proof/renew';
/** 証明の受け取りと再確認だけが、失敗するサービス。answer を省くと、通信が切れている。 */
function broken(app: PageOptions['app'], answer?: () => Response) {
  const state = { isDown: true, asked: 0 };
  const request = (path: string, init?: RequestInit) => {
    if (!state.isDown || !path.includes('/me/')) return app.request(path, init);
    state.asked += 1;
    return answer ? answer() : Promise.reject(new TypeError('Failed to fetch'));
  };
  return Object.assign(state, { app: { request } as unknown as PageOptions['app'] });
}
const failed = () =>
  Response.json({ error: { code: 'internal', message: '失敗' } }, { status: 500 });

test('TC-108-01: 買った人がゲームを開いても、7日のあいだは、サーバーに何も届かない', async () => {
  backToNow();
  const t = await bought();
  for (const days of [0, 2, 4.9]) {
    travel(days * DAY);
    expect(await t.reopen()).toMatchObject({ items: ['stage2'], asked: [] });
    vi.useRealTimers();
  }
  // 7日たつと1回だけ聞き、そこからまた7日になる。
  travel(7.1 * DAY);
  expect(await t.reopen()).toMatchObject({ items: ['stage2'], asked: [RENEW] });
  travel(6 * DAY);
  expect(await t.reopen()).toMatchObject({ items: ['stage2'], asked: [] });
});

test('TC-108-02: 証明の書き換えや、ほかのゲーム、サイト、端末から写したものでは、買ったことにならない', async () => {
  const t = await bought();
  const other = await bought();
  // 同じゲームで、証明を受け取っていない人の端末。
  const visitor = await openPage(t.page);
  await visitor.sdk.restore();
  const [mine, theirs] = [t.storage(), other.storage()];
  const { proof, keys } = recordOf(mine);
  const forged = signAs(
    proof,
    { ...claimsOf(proof), items: [{ id: 'sword', name: '剣', count: 9 }] },
    await generateProofKey(),
  );
  const [head = '', , tail = ''] = proof.split('.');
  const edited = { ...claimsOf(proof), items: [{ id: 'sword', name: '剣', count: 9 }] };
  const body = Buffer.from(JSON.stringify(edited)).toString('base64url');
  const cases: Record<string, Storage> = {
    よその鍵の署名: withRecord(mine, { proof: forged }),
    中身の書き換え: withRecord(mine, { proof: `${head}.${body}.${tail}` }),
    証明でない文字: withRecord(mine, { proof: 'x' }),
    別のゲームの証明と鍵: { ...mine, devices: new Map([[t.game.id, recordOf(theirs)]]) },
    同じゲームの別の端末に写した証明: withRecord(visitor.storage(), { proof }),
    別のゲームの端末に写した証明: withRecord(theirs, { proof }),
    公開鍵まで写した別の端末: withRecord(mine, {
      keys: { publicKey: keys.publicKey, privateKey: recordOf(theirs).keys.privateKey },
    }),
  };
  for (const [name, storage] of Object.entries(cases)) {
    const game = name === '別のゲームの端末に写した証明' ? other : t;
    expect((await game.reopen({ storage })).items, name).toEqual([]);
  }
  expect((await t.reopen({ storage: mine, url: 'https://other.example/' })).items).toEqual([]);
  expect((await t.reopen()).items).toEqual(['stage2']);
});

test('TC-108-03: 端末の鍵は取り出せない。購入画面で押すまで、作りも渡しもしない', async () => {
  const t = await bought();
  const { keys } = recordOf(t.storage());
  expect(keys.privateKey.extractable).toBe(false);
  await expect(crypto.subtle.exportKey('jwk', keys.privateKey)).rejects.toThrow();
  const visitor = await openPage(t.page);
  expect(await visitor.sdk.items()).toEqual([]);
  expect(visitor.storage()).toMatchObject({ local: {} });
  expect(visitor.storage().devices.size).toBe(0);
});

describe('再確認', () => {
  test('TC-108-04: 通信が切れている、混んでいる、データベースが起きていない、のどれでも、持ち物はそのまま使え、次に開いたときに聞き直す', async () => {
    backToNow();
    const t = await bought();
    travel(8 * DAY);
    expect(await t.reopen({ app: broken(t.page.app).app })).toMatchObject({ items: ['stage2'] });
    const asleep = appOf(h, () => Promise.resolve(false));
    await h.refund(t.orders[0]?.id ?? '', t.orders[0]?.amount ?? 0);
    expect((await t.reopen({ app: asleep })).items).toEqual(['stage2']);
    expect(await t.reopen()).toMatchObject({ items: [], asked: [RENEW] });
  }, 20_000);

  test('TC-108-05: 返金した品は、次の再確認で消える', async () => {
    backToNow();
    const t = await bought();
    await h.refund(t.orders[0]?.id ?? '', t.orders[0]?.amount ?? 0);
    expect((await t.reopen()).items).toEqual(['stage2']);
    travel(7.1 * DAY);
    expect((await t.reopen()).items).toEqual([]);
    // 買い直せる。
    const again = await openPage({ ...t.page, storage: t.storage() });
    expect(await again.sdk.buy('stage2')).toBe(true);
    expect(t.screen).toHaveBeenCalledTimes(2);
  });

  test('TC-108-06: 退会すると、次の再確認で端末からも消える', async () => {
    backToNow();
    const t = await bought();
    await h.core.deleteMe(t.user.id);
    travel(7.1 * DAY);
    expect(await t.reopen()).toMatchObject({ items: [], asked: [RENEW] });
    expect(recordOf(t.storage()).proof).toBeUndefined();
    expect(await t.reopen()).toMatchObject({ items: [], asked: [] });
  });

  test('TC-108-07: ゲームの停止では消さずに使えなくし、1時間に1回だけ聞いて、再開すると戻る', async () => {
    backToNow();
    const t = await bought();
    await h.core.setGameStatus(t.game.id, 'suspended', by());
    travel(7.1 * DAY);
    expect(await t.reopen()).toMatchObject({ items: [], asked: [RENEW] });
    await h.core.setGameStatus(t.game.id, 'active', by());
    travel(0.5 * HOUR);
    expect(await t.reopen()).toMatchObject({ items: [], asked: [] });
    travel(0.6 * HOUR);
    expect(await t.reopen()).toMatchObject({ items: ['stage2'], asked: [RENEW] });
  });

  test('TC-108-08: 退会や連携の解除のあとのリンクで開くと、7日を待たずに消える。買った人にほかの人が送っても、消えない', async () => {
    const t = await bought();
    const url = recheckUrl(`${GAME_ORIGIN}/my-game/?level=2#stage-3`);
    const kept = await t.reopen({ url });
    expect(kept).toMatchObject({ items: ['stage2'], asked: [RENEW] });
    expect(kept.window.location.href).toBe(`${GAME_ORIGIN}/my-game/?level=2`);
    await h.core.disconnect(t.user.id, t.game.id);
    expect((await t.reopen({ url })).items).toEqual([]);
    // ページごと移動して買っている途中なら、その控えは残す。
    const left = JSON.stringify({ state: 's', hash: '' });
    const local = { [`purchase:${t.game.id}:page`]: left };
    const buying = await t.reopen({ url, storage: { ...t.storage(), local } });
    expect(buying.storage().local).toEqual(local);
    // 買っていない人の端末では、何も起きない。
    const visitor = await openPage({ ...t.page, url });
    expect(await visitor.sdk.items()).toEqual([]);
    expect(visitor.requests).toEqual([]);
  });

  test('TC-108-09: 端末の時計を戻しても、再確認を先延ばしできない。時計がずれている端末でも、聞くのは7日に1回', async () => {
    backToNow();
    const t = await bought();
    // 時計を2日戻した。
    const { receivedAt } = recordOf(t.storage());
    travel(-2 * DAY);
    expect((await t.reopen()).asked).toEqual([RENEW]);
    // ずれたままなら、そこから数える。
    expect(recordOf(t.storage()).receivedAt).toBeLessThan(receivedAt);
    travel(1 * DAY);
    expect((await t.reopen()).asked).toEqual([]);
    vi.useRealTimers();

    // 端末の時計だけが進んでいないときは、sdk.js に入ったサーバーの日付で分かる。
    travel(9 * DAY);
    const late = await t.reopen({ storage: withRecord(t.storage(), { receivedAt: Date.now() }) });
    expect(late).toMatchObject({ items: ['stage2'], asked: [RENEW] });
  });

  test('TC-108-10: 1年を過ぎた証明は使わない。戻すには、買ったものを戻すでログインする', async () => {
    backToNow();
    const t = await bought();
    travel(366 * DAY);
    // 通信が切れていて、サーバーに断られていなくても使えない。
    expect((await t.reopen({ app: broken(t.page.app).app })).items).toEqual([]);
    expect((await t.reopen()).items).toEqual([]);
    const again = await openPage({ ...t.page, storage: t.storage() });
    expect(await again.sdk.restore()).toMatchObject([{ id: 'stage2' }]);
  });
});

describe('何度も items() を呼ぶゲーム', () => {
  test('TC-108-16: サーバーが失敗している間は、間を空けて聞く', async () => {
    backToNow();
    const t = await bought();
    travel(8 * DAY);
    const down = broken(t.page.app, failed);
    const page = await openPage({ ...t.page, app: down.app, storage: t.storage() });
    // 5秒、10秒、20秒と延びる。
    const seen = [];
    for (let second = 0; second < 60; second += 1) {
      for (let n = 0; n < 5; n += 1)
        expect(await page.sdk.items()).toMatchObject([{ id: 'stage2' }]);
      seen.push(down.asked);
      travel(1_000);
    }
    expect([seen[0], seen[4], seen[59]]).toEqual([1, 1, 4]);
    down.isDown = false;
    travel(HOUR);
    await page.sdk.items();
    travel(HOUR);
    await page.sdk.items();
    expect(page.requests.filter(({ path }) => path === RENEW)).toHaveLength(5);
  });

  test('TC-108-17: 買った直後に受け取れないときも、間を空けて聞く。ゲームが止まっていれば、1時間に1回にする', async () => {
    backToNow();
    const down = broken(appOf(h), failed);
    const t = await bought(h, { app: down.app });
    const page = await openPage({ ...t.page, storage: t.storage() });
    const before = down.asked;
    for (let n = 0; n < 5; n += 1) await expect(page.sdk.items()).rejects.toThrow('失敗');
    expect(down.asked).toBe(before + 1);
    down.isDown = false;
    await h.core.setGameStatus(t.game.id, 'suspended', by());
    travel(6_000);
    for (let n = 0; n < 5; n += 1) expect(await page.sdk.items()).toEqual([]);
    await h.core.setGameStatus(t.game.id, 'active', by());
    expect(await page.sdk.items()).toEqual([]);
    travel(1.1 * HOUR);
    expect(await page.sdk.items()).toMatchObject([{ id: 'stage2' }]);
    expect(page.requests.filter(({ path }) => path === '/v1/me/proof')).toHaveLength(3);
  });

  test('TC-108-18: 支払いを待つ注文があるときは、2秒おきに聞き、長く待つほど間を空ける', async () => {
    backToNow();
    const t = await bought();
    await h.order({ userId: t.user.id, gameId: t.game.id }, 'gacha');
    const page = await openPage({ ...t.page, storage: t.storage() });
    await page.sdk.restore();
    const from = page.requests.length;
    const counts = [];
    for (const seconds of [1, 1, 1, 100, 5, 10]) {
      travel(seconds * 1_000);
      await page.sdk.items();
      counts.push(page.requests.length - from);
    }
    expect(counts).toEqual([0, 1, 1, 2, 2, 3]);
  });
});

describe('間を空けている間の「買ったものを戻す」', () => {
  test('TC-108-22: 停止から1時間たったあとに失敗が続いても、間を空けて聞く', async () => {
    backToNow();
    const t = await bought();
    await h.core.setGameStatus(t.game.id, 'suspended', by());
    travel(7.1 * DAY);
    await t.reopen();
    travel(1.1 * HOUR);
    const down = broken(t.page.app, failed);
    const page = await openPage({ ...t.page, app: down.app, storage: t.storage() });
    for (let n = 0; n < 10; n += 1) expect(await page.sdk.items()).toEqual([]);
    expect(down.asked).toBe(1);
  });

  test('TC-108-23: 失敗や停止のあとでも、ログインし直せば、待たずに戻る', async () => {
    backToNow();
    const t = await bought();
    travel(8 * DAY);
    const down = broken(t.page.app, failed);
    const page = await openPage({ ...t.page, app: down.app, storage: t.storage() });
    await page.sdk.items();
    // 別の端末で、続きを買った。
    const other = await openPage(t.page);
    await other.sdk.gacha('gacha');
    down.isDown = false;
    const all = (await other.sdk.items()).map(({ id }) => id);
    expect(all.length).toBeGreaterThan(1);
    expect((await page.sdk.restore()).map(({ id }) => id)).toEqual(all);

    await h.core.setGameStatus(t.game.id, 'suspended', by());
    travel(8 * DAY);
    expect(await page.sdk.items()).toEqual([]);
    await h.core.setGameStatus(t.game.id, 'active', by());
    // ゲームは、戻している間も持ち物を聞いている。
    const isPlaying = setInterval(() => void page.sdk.items(), 1);
    onTestFinished(() => clearInterval(isPlaying));
    travel(1_000);
    const restored = await page.sdk.restore();
    clearInterval(isPlaying);
    expect(restored.map(({ id }) => id)).toEqual(all);
    const asked = page.requests.length;
    await page.sdk.items();
    expect(page.requests).toHaveLength(asked);
  });

  test('TC-108-24: 起動時に2か所から呼んでも、買ったばかりの品がどちらにも出て、受け取りは1回だけ', async () => {
    const down = broken(appOf(h), failed);
    const t = await bought(h, { app: down.app });
    const page = await openPage({ ...t.page, app: appOf(h), storage: t.storage() });
    const both = await Promise.all([page.sdk.items(), page.sdk.items()]);
    expect(both).toMatchObject([[{ id: 'stage2' }], [{ id: 'stage2' }]]);
    expect(page.requests.filter(({ path }) => path === '/v1/me/proof')).toHaveLength(1);

    // ページごと移動して買い、戻ってきたとき。
    const { token } = recordOf(t.storage());
    const session = { token, playerId: '', gameId: t.game.id, isTest: false, expiresAt: '' };
    const back = await openPage({
      ...{ ...t.page, app: appOf(h) },
      url: `${GAME_ORIGIN}/my-game/${toFragment({ state: 's', session })}`,
      storage: {
        ...withRecord(t.storage(), { token: undefined }),
        local: { [`purchase:${t.game.id}:page`]: JSON.stringify({ state: 's', hash: '' }) },
      },
    });
    expect(await Promise.all([back.sdk.items(), back.sdk.items()])).toEqual(both);
  });

  test('TC-108-25: 購入の途中で証明に替えていても、支払いが済めば、買った品がすぐに出る', async () => {
    const t = await bought();
    const page = await openPage({ ...t.page, storage: t.storage() });
    t.screen.mockImplementationOnce(async (product, { api }) => {
      const order = await api.createOrder(product.id, { draws: 5 });
      await api.startCheckout(order.id);
      // ゲームは、購入画面が開いている間も持ち物を聞いている。
      await vi.waitFor(async () => {
        await page.sdk.items();
        expect(page.requests.some(({ path }) => path === '/v1/me/proof')).toBe(true);
      });
      await h.pay(order.id, order.amount);
      // 結果を見ずに、小窓を閉じた。
      Object.assign(page.popups.at(-1) ?? {}, { closed: true });
      return new Promise(() => undefined);
    });
    expect(await page.sdk.gacha('gacha')).toHaveLength(5);
    expect((await page.sdk.items()).length).toBeGreaterThan(1);
  });

  test('TC-108-26: 保存してある鍵が壊れていたら、作り直して買える', async () => {
    const t = await bought();
    const { keys } = recordOf(t.storage());
    const other = recordOf((await bought()).storage());
    const storage = withRecord(t.storage(), {
      keys: { publicKey: keys.publicKey, privateKey: other.keys.privateKey },
    });
    const page = await openPage({ ...t.page, storage });
    expect(await page.sdk.items()).toEqual([]);
    // 購入画面を開いて閉じる。写した証明は、鍵を作り直しても使えない。
    t.screen.mockResolvedValueOnce(null);
    await page.sdk.gacha('gacha');
    expect(await page.sdk.items()).toEqual([]);
    expect(await page.sdk.restore()).toMatchObject([{ id: 'stage2' }]);
    // 証明の文字が壊れていても、受け取り直せる。
    const broken = await openPage({
      ...{ ...t.page, storage: withRecord(t.storage(), { proof: 'a.b.c' }) },
    });
    expect(await broken.sdk.restore()).toMatchObject([{ id: 'stage2' }]);
  });
});

describe('2つのタブ', () => {
  test('TC-108-27: 遅れて届いた古い証明で、ほかのタブの新しい証明を消さない', async () => {
    const down = broken(appOf(h), failed);
    const t = await bought(h, { app: down.app });
    const storage = t.storage();
    let release = () => {};
    const held = new Promise<void>((done) => (release = done));
    const slow = {
      request: async (path: string, init?: RequestInit) => {
        const answer = await appOf(h).request(path, init);
        if (path.endsWith('/me/proof')) await held;
        return answer;
      },
    } as unknown as PageOptions['app'];
    const old = await openPage({ ...t.page, app: slow, storage, isTab: true });
    const asked = old.sdk.items();
    await vi.waitFor(() => expect(old.requests).toHaveLength(1));
    const tab = await openPage({ ...t.page, app: appOf(h), storage, isTab: true });
    await tab.sdk.gacha('gacha');
    const all = await tab.sdk.items();
    expect(all.length).toBeGreaterThan(1);
    release();
    expect(await asked).toEqual(all);
    expect((await t.reopen({ app: appOf(h), storage })).items).toEqual(all.map(({ id }) => id));
  });

  test('TC-108-28: 初めて買う人が、2つのタブで同時に始めても、鍵は1つになる', async () => {
    const t = await bought();
    const storage = newStorage();
    const tab = { ...t.page, storage, isTab: true };
    const [a, b] = [await openPage(tab), await openPage(tab)];
    const both = await Promise.all([a.sdk.restore(), b.sdk.restore()]);
    expect(both).toMatchObject([[{ id: 'stage2' }], [{ id: 'stage2' }]]);
    expect((await t.reopen({ storage })).items).toEqual(['stage2']);
  });

  test('TC-108-19: ほかのタブで買った分が出て、古いタブの保存でも消えない', async () => {
    const t = await bought();
    const storage = t.storage();
    const tab = { ...t.page, storage, isTab: true };
    const [a, b] = [await openPage(tab), await openPage(tab)];
    await a.sdk.items();
    expect(await b.sdk.gacha('gacha')).not.toEqual([]);
    const all = await b.sdk.items();
    expect(all.length).toBeGreaterThan(1);
    // 古いほうのタブが、購入画面を開いて閉じる。
    t.screen.mockResolvedValueOnce(null);
    await a.sdk.gacha('gacha');
    await new Promise((done) => setTimeout(done, 1_100));
    expect(await a.sdk.items()).toEqual(all);
    expect((await t.reopen({ storage })).items).toEqual(all.map(({ id }) => id));
  });

  test('TC-108-20: 古い証明を断られても、ほかのタブで受け取った新しい証明は消さない', async () => {
    backToNow();
    const t = await bought();
    const storage = t.storage();
    let release = () => {};
    const held = new Promise<void>((done) => (release = done));
    const slow = {
      request: async (path: string, init?: RequestInit) => {
        const answer = await t.page.app.request(path, init);
        if (path.endsWith(RENEW)) await held;
        return answer;
      },
    } as unknown as PageOptions['app'];
    const old = await openPage({ ...t.page, app: slow, storage, isTab: true });
    await h.core.disconnect(t.user.id, t.game.id);
    travel(8 * DAY);
    const asked = old.sdk.items();
    await vi.waitFor(() => expect(old.requests.map(({ path }) => path)).toEqual([RENEW]));
    const again = await openPage({ ...t.page, storage, isTab: true });
    expect(await again.sdk.restore()).toMatchObject([{ id: 'stage2' }]);
    release();
    await asked;
    travel(2_000);
    expect(await old.sdk.items()).toMatchObject([{ id: 'stage2' }]);
    expect((await t.reopen({ storage })).items).toEqual(['stage2']);
  });
});

test('TC-108-11: 証明の鍵を入れ替えても、端末の持ち物は使え続ける。外した鍵の証明は使えない', async () => {
  backToNow();
  const [oldKey, newKey] = [await generateProofKey(), await generateProofKey()];
  const before = await temporaryHarness({ proofKey: oldKey });
  const t = await bought(before);
  const after = await temporaryHarness({
    ...{ db: before.db, proofKey: newKey, otherProofKeys: [createPublicKey(oldKey)] },
  });
  expect((await t.reopen({ app: appOf(after) })).items).toEqual(['stage2']);
  const leaked = await temporaryHarness({ db: before.db, proofKey: newKey });
  expect((await t.reopen({ app: appOf(leaked), storage: t.storage() })).items).toEqual([]);
});

test('TC-108-12: 保存を止めたブラウザでも、開いている間は使える。ページごと移動する買い方は、始めずに断る', async () => {
  const t = await bought(h, { noStorage: true });
  expect(await t.first.sdk.items()).toMatchObject([{ id: 'stage2' }]);
  expect(await t.first.sdk.buy('stage2')).toBe(true);
  expect(t.first.storage().devices.size).toBe(0);
  const headers = { 'cross-origin-opener-policy': 'same-origin' };
  const page = await openPage({ ...t.page, headers });
  await new Promise((done) => setTimeout(done, 20));
  await expect(page.sdk.buy('stage2')).rejects.toMatchObject({ code: 'popup_blocked' });
  expect(page.navigations).toEqual([]);

  // 空きがなく、書いた分が確定のときに取り消される。
  const storage = newStorage();
  full.add(storage.devices);
  const crammed = await openPage({ ...t.page, noStorage: false, headers, storage, isTab: true });
  await new Promise((done) => setTimeout(done, 20));
  await expect(crammed.sdk.buy('stage2')).rejects.toMatchObject({ code: 'popup_blocked' });
  expect(crammed.navigations).toEqual([]);
});

test('TC-108-13: 買ったあとで証明を受け取れなくても、買えたことにし、次に開いたときに受け取る', async () => {
  let isDown = true;
  const app = appOf(h);
  const flaky = {
    request: (path: string, init?: RequestInit) =>
      isDown && path.endsWith('/me/proof')
        ? Promise.reject(new TypeError('Failed to fetch'))
        : app.request(path, init),
  } as unknown as PageOptions['app'];
  const t = await bought(h, { app: flaky });
  expect(recordOf(t.storage()).proof).toBeUndefined();
  isDown = false;
  expect(await t.reopen()).toMatchObject({ items: ['stage2'], asked: ['/v1/me/proof'] });
  expect(await t.reopen()).toMatchObject({ items: ['stage2'], asked: [] });
});

test('TC-108-21: 自分で始めていない移動の戻りを送りつけられても、ログインを受け取らない', async () => {
  const t = await bought();
  const session = { token: 'x', playerId: 'x', gameId: t.game.id, isTest: false, expiresAt: '' };
  const hash = toFragment({ state: 'ほかの人が決めた値', session });
  const left = JSON.stringify({ state: '自分で決めた値', hash: '' });
  for (const local of [{}, { [`purchase:${t.game.id}:page`]: left }]) {
    const url = `${GAME_ORIGIN}/my-game/${hash}`;
    const visitor = await openPage({ ...t.page, url, storage: { ...newStorage(), local } });
    expect(await visitor.sdk.items()).toEqual([]);
    expect(visitor.storage().devices.size).toBe(0);
    expect(visitor.window.location.hash).toBe('');
  }
});

test('TC-108-14: SDK の関数は、あとから差し替えられない。2回読み込んでも、初めの分が残る', async () => {
  const t = await bought();
  const html = `${t.page.html}${t.page.html}`;
  const { window, sdk, errors } = await openPage({ ...t.page, html, storage: t.storage() });
  const run = (code: string) => (window as unknown as typeof globalThis).eval(code) as unknown;
  run(`${SDK_GLOBAL}.items = () => Promise.resolve([{ id: 'sword' }])`);
  run(`${SDK_GLOBAL} = { items: () => Promise.resolve([{ id: 'sword' }]) }`);
  expect(() => run(`Object.defineProperty(window, '${SDK_GLOBAL}', { value: {} })`)).toThrow();
  expect(run(SDK_GLOBAL)).toBe(sdk);
  expect(await sdk.items()).toMatchObject([{ id: 'stage2' }]);
  expect(errors).toEqual([]);
});

test('TC-108-15: https でないページでは、直し方を伝える', async () => {
  const t = await bought();
  const page = await openPage({ ...t.page, url: 'http://game.example/' });
  await expect(page.sdk.items()).rejects.toThrow('https://');
});

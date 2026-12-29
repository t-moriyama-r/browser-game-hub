import { afterEach, describe, expect, test, vi } from 'vitest';
import { createApp } from '@game-api/api';
import { SDK_PATH, type CatalogInput } from '@game-api/contracts';
import {
  createScreenApi,
  SdkError,
  servePage,
  servePopup,
  type HostOptions,
  type PurchaseScreen,
} from '@game-api/sdk/host';
import { SDK_GLOBAL } from '@game-api/sdk/service';
import { SERVICE, openPage, type PageOptions } from './support/browser.ts';
import { by, GAME_ORIGIN, sdkTag, useHarness } from './support/harness.ts';

const h = await useHarness();
const app = createApp({
  countryOf: () => 'JP',
  ...{ core: h.core, serviceOrigin: SERVICE },
  auth: { authenticate: (request) => request.headers.get('x-user') },
});

/** 確認画面の代わり。ガチャは5回を選び、そのまま支払う。 */
const buyNow: PurchaseScreen = async (product, { api }) => {
  const draws = product.kind === 'gacha' ? { draws: 5 } : {};
  const order = await api.createOrder(product.id, draws);
  await api.startCheckout(order.id);
  await h.pay(order.id, order.amount);
  return { orderIds: [order.id] };
};

type Options = Partial<PageOptions> & {
  place?: 'site' | 'listed';
  catalog?: CatalogInput;
  dataGame?: string;
};

/** ゲームのページを開く。何も指定しなければ、開発者のサイトに置いたゲームを直接開く。 */
async function play(
  { place = 'site', catalog: input, dataGame, ...options }: Options = {},
  { openerPolicy }: { openerPolicy?: string } = {},
) {
  const { developer, game } = await h.newGame(input);
  if (openerPolicy) {
    h.setPages(() => Promise.resolve({ html: sdkTag(game.id), openerPolicy }));
    await h.core.putSites(developer, game.id, { sites: [`${GAME_ORIGIN}/`] });
    options.headers = { 'cross-origin-opener-policy': openerPolicy };
  }
  const user = options.user ?? { id: await h.newUser() };
  const screen = vi.fn(options.screen ?? buyNow);
  const page: PageOptions = {
    ...{ app, url: `${GAME_ORIGIN}/my-game/`, user },
    html: `<script src="${SERVICE}${SDK_PATH}" data-game="${dataGame ?? game.id}"></script>`,
    ...(place === 'listed' ? { listed: { gameId: game.id, origin: GAME_ORIGIN } } : {}),
    ...options,
    screen,
  };
  return { ...(await openPage(page)), page, developer, game, user, screen };
}

/** サイトを住所に入れて聞く。入れないと、前に置いた配信網が控えられない。 */
const modePath = (gameId: string) =>
  `/v1/games/${gameId}/checkout-mode?origin=${encodeURIComponent(GAME_ORIGIN)}`;
afterEach(() => void vi.useRealTimers());

describe.each([
  ['開発者のサイトで直接', 'site'],
  ['一覧に載せて', 'listed'],
] as const)('SDK を%s使う', (_name, place) => {
  test('TC-SDK-01: gacha で、選んだ回数ぶんの結果が返り、持ち物に入る', async () => {
    const { sdk, screen, popups } = await play({ place });
    const got = await sdk.gacha('gacha');
    expect(got).toHaveLength(5);
    for (const item of got) {
      expect([
        { id: 'sword', name: '剣' },
        { id: 'shield', name: '盾' },
      ]).toContainEqual(item);
    }
    const items = await sdk.items();
    expect(items.reduce((total, item) => total + item.count, 0)).toBe(5);
    // 確認画面には、回数ごとの価格と提供割合、どのサイトのゲームかが渡る。
    expect(screen.mock.calls[0]).toMatchObject([
      { options: [{ draws: 1, price: 10 }, {}, {}], odds: [{ percent: 90 }, { percent: 10 }] },
      { showResult: true, origin: GAME_ORIGIN },
    ]);
    // 載せていれば小窓は使わず、使ったときは閉じている。
    expect(popups.map((p) => p.closed)).toEqual(place === 'site' ? [true] : []);
  });

  test('TC-SDK-02: buy は買うと true になり、持っていれば確認を出さずに true を返す', async () => {
    const { sdk, screen } = await play({ place });
    expect(await sdk.buy('stage2')).toBe(true);
    expect(await sdk.items()).toMatchObject([{ id: 'stage2', count: 1 }]);
    expect(await sdk.buy('stage2')).toBe(true);
    expect(screen).toHaveBeenCalledTimes(1);
  });

  test('TC-SDK-03: 確認画面でやめると、false と空の配列が返る', async () => {
    const { sdk } = await play({ place, screen: () => Promise.resolve(null) });
    expect(await sdk.buy('stage2')).toBe(false);
    expect(await sdk.gacha('gacha')).toEqual([]);
    expect(await sdk.items()).toEqual([]);
  });

  test('TC-SDK-04: 支払いが未確定なら渡さず、確定すると持ち物に入る', async () => {
    let paid = () => Promise.resolve();
    const { sdk } = await play({
      place,
      screen: async (product, { api }) => {
        const order = await api.createOrder(product.id);
        await api.startCheckout(order.id);
        paid = async () => void (await h.pay(order.id, order.amount));
        return { orderIds: [order.id] };
      },
    });
    expect(await sdk.buy('stage2')).toBe(false);
    await paid();
    expect(await sdk.items()).toMatchObject([{ id: 'stage2' }]);
  });

  test('TC-SDK-05: ID の間違いと関数の取り違えは、直し方の分かる例外になる', async () => {
    const { sdk, screen } = await play({ place });
    await expect(sdk.buy('dragon')).rejects.toMatchObject({
      message: '商品の ID「dragon」がありません。登録済みの ID は gacha、potions、stage2 です',
    });
    await expect(sdk.buy('gacha')).rejects.toMatchObject({
      message: `gacha は ${SDK_GLOBAL}.gacha('gacha') で呼んでください`,
    });
    await expect(sdk.gacha('stage2')).rejects.toMatchObject({ code: 'invalid_request' });
    expect(screen).not.toHaveBeenCalled();
  });

  test('TC-SDK-06: 登録していないサイトでは、確認画面を出さずに断る', async () => {
    const { sdk, page, developer, game, screen } = await play({ place });
    await h.core.putSites(developer, game.id, { sites: ['https://moved.example'] });
    await expect(sdk.buy('stage2')).rejects.toMatchObject({ code: 'origin_not_allowed' });
    expect(screen).not.toHaveBeenCalled();
    // 登録し直したサイトに置けば、同じコードのまま動く。
    const origin = 'https://moved.example';
    const listed = place === 'listed' ? { listed: { gameId: game.id, origin } } : {};
    const moved = await openPage({ ...page, url: `${origin}/`, ...listed });
    expect(await moved.sdk.buy('stage2')).toBe(true);
  });

  test('TC-SDK-07: 確認の途中に次の購入を重ねられず、閉じればまた呼べる', async () => {
    let close = () => undefined as void;
    const { sdk, screen } = await play({
      place,
      screen: () => new Promise((resolve) => (close = () => resolve(null))),
    });
    const first = sdk.gacha('gacha');
    await vi.waitFor(() => expect(screen).toHaveBeenCalledOnce());
    await expect(sdk.buy('stage2')).rejects.toMatchObject({ code: 'conflict' });
    close();
    expect(await first).toEqual([]);
    const second = sdk.gacha('gacha', { showResult: false });
    await vi.waitFor(() => expect(screen).toHaveBeenCalledTimes(2));
    expect(screen.mock.calls[1]?.[1]).toMatchObject({ showResult: false });
    close();
    await second;
  });

  test('TC-SDK-08: ログインしていなければログインしてから続ける', async () => {
    const user = { id: null as string | null };
    const signIn = vi.fn(async () => {
      user.id = await h.newUser();
      return true;
    });
    const { sdk } = await play({ place, user, signIn });
    expect(await sdk.buy('stage2')).toBe(true);
    expect(signIn).toHaveBeenCalledOnce();
  });

  test('TC-SDK-10: 確認画面の API に応答が届かなくても、注文は1件', async () => {
    const ids: string[] = [];
    const { sdk } = await play({
      place,
      screen: async (product, { api }) => {
        const order = await api.createOrder(product.id);
        ids.push(order.id);
        await api.startCheckout(order.id);
        await h.pay(order.id, order.amount);
        return { orderIds: [order.id] };
      },
      wrapScreenFetch: (fetch) => {
        let dropped = false;
        return async (input, init) => {
          const response = await fetch(input, init);
          if (input !== '/app/orders' || dropped) return response;
          dropped = true;
          ids.push(((await response.json()) as { id: string }).id);
          throw new TypeError('network error');
        };
      },
    });
    expect(await sdk.buy('potions')).toBe(true);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
  });
});

describe('開発者のサイトに置いたゲーム', () => {
  test('TC-WEB-01: 読み込み直しても、前に買ったものが戻る', async () => {
    const first = await play();
    expect(await first.sdk.items()).toEqual([]);
    // 買ったことのない人では、サービスと通信しない。
    expect(first.requests).toEqual([]);
    await first.sdk.buy('stage2');
    const again = await openPage({ ...first.page, storage: first.storage() });
    expect(await again.sdk.items()).toMatchObject([{ id: 'stage2' }]);
    expect(again.popups).toEqual([]);
  });

  test('TC-WEB-02: 遊び続ければトークンは延び、30日あくと持ち物は次の購入で戻る', async () => {
    const day = 24 * 60 * 60 * 1000;
    const later = (days: number) =>
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + days * day });
    const { sdk, page, storage } = await play();
    await sdk.buy('stage2');
    later(16);
    const renewed = await openPage({ ...page, storage: storage() });
    expect(await renewed.sdk.items()).toHaveLength(1);
    expect(renewed.requests.map((r) => r.path)).toEqual([...['/v1/me/session', '/v1/me/items']]);
    later(29);
    const kept = await openPage({ ...page, storage: renewed.storage() });
    expect(await kept.sdk.items()).toHaveLength(1);
    later(31);
    const expired = await openPage({ ...page, storage: kept.storage() });
    expect(await expired.sdk.items()).toEqual([]);
    expect(await expired.sdk.buy('stage2')).toBe(true);
    expect(await expired.sdk.items()).toHaveLength(1);
  });

  test('TC-92-12: 混んでいる間は、空くまで持ち物を聞き直す。トークンを延ばすのは待たない', async () => {
    const crowd = { purchases: 100, reads: 100 };
    const crowded = createApp({
      ...{ core: h.core, serviceOrigin: SERVICE, countryOf: () => 'JP', crowd },
      auth: { authenticate: (request) => request.headers.get('x-user') },
    });
    const first = await play({ app: crowded });
    await first.sdk.buy('stage2');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 16 * 24 * 60 * 60 * 1000 });
    crowd.reads = 0;
    const again = await openPage({ ...first.page, storage: first.storage() });
    const items = again.sdk.items();
    const asked = (path: string) => again.requests.filter((r) => r.path === path).length;
    await vi.waitFor(() => expect(asked('/v1/me/items')).toBeGreaterThan(1), { timeout: 5_000 });
    crowd.reads = 100;
    expect(await items).toMatchObject([{ id: 'stage2' }]);
    expect(asked('/v1/me/session')).toBe(1);
  });

  test('TC-92-13: 買ったあとで待つのをやめても、買わなかったことにはしない', async () => {
    const { sdk } = await play({
      screen: () => Promise.resolve({ orderIds: [crypto.randomUUID()] }),
      wrapScreenFetch: (fetch) => (input, init) =>
        input.endsWith('/connections')
          ? Promise.reject(new SdkError('stopped', '混み合っています'))
          : fetch(input, init),
    });
    await expect(sdk.buy('stage2')).rejects.toMatchObject({ code: 'busy' });
  });

  test('TC-WEB-09: 販売を止めたゲームでも、前に買ったものは使える', async () => {
    const { sdk, page, game, storage } = await play();
    await sdk.buy('stage2');
    await h.core.setGameStatus(game.id, 'suspended', by());
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 16 * 24 * 60 * 60 * 1000 });
    const reopened = await openPage({ ...page, storage: storage() });
    expect(await reopened.sdk.items()).toMatchObject([{ id: 'stage2' }]);
    await expect(reopened.sdk.buy('stage2')).rejects.toMatchObject({ code: 'game_suspended' });
  });

  test('TC-WEB-03: 保存したトークンが壊れていたら、捨てて買っていない人として扱う', async () => {
    const { sdk, page, game, storage } = await play();
    await sdk.buy('stage2');
    const key = `purchase:${game.id}`;
    const saved = JSON.parse(storage()[key] ?? '') as { token: string };
    for (const broken of [JSON.stringify({ ...saved, token: 'x.y.z' }), '{', 'null']) {
      const reopened = await openPage({ ...page, storage: { [key]: broken } });
      expect(await reopened.sdk.items()).toEqual([]);
    }
  });

  test('TC-WEB-04: 小窓を途中で閉じると false になり、また買える', async () => {
    let calls = 0;
    const { sdk, popups, screen } = await play({
      screen: (...args) => {
        calls += 1;
        return calls === 1 ? new Promise(() => {}) : buyNow(...args);
      },
    });
    const first = sdk.buy('stage2');
    await vi.waitFor(() => expect(screen).toHaveBeenCalledOnce());
    popups[0]?.close();
    expect(await first).toBe(false);
    expect(await sdk.buy('stage2')).toBe(true);
  });

  test('TC-WEB-12: 支払ったあと結果を見ずに小窓を閉じても、買えたものとして返り、次に開いても残る', async () => {
    let isPaid = false;
    const { sdk, page, popups, storage } = await play({
      screen: async (...args) => {
        await buyNow(...args);
        isPaid = true;
        return new Promise(() => {});
      },
    });
    const result = sdk.gacha('gacha');
    await vi.waitFor(() => expect(isPaid).toBe(true));
    popups[0]?.close();
    expect(await result).toHaveLength(5);
    const again = await openPage({ ...page, storage: storage() });
    expect((await again.sdk.items()).length).toBeGreaterThan(0);
  });

  test('TC-WEB-13: カードの入力が済んで閉じたら、支払いの通知が届くまで待って返す', async () => {
    let settle: (() => Promise<unknown>) | undefined;
    const { sdk, popups } = await play({
      screen: async (product, { api }) => {
        const order = await api.createOrder(product.id);
        await api.startCheckout(order.id);
        await api.markSubmitted(order.id);
        settle = () => h.pay(order.id, order.amount);
        return new Promise(() => {});
      },
    });
    const result = sdk.buy('stage2');
    await vi.waitFor(() => expect(settle).toBeDefined());
    popups[0]?.close();
    // 入力の前に閉じたときに待つ長さより、長くかかった。
    await new Promise((resolve) => setTimeout(resolve, 4_500));
    await settle?.();
    expect(await result).toBe(true);
  }, 15_000);

  test('TC-WEB-14: 支払わずに閉じたら、長く待たせずに false を返す', async () => {
    let isOpen = false;
    const { sdk, popups } = await play({
      screen: async (product, { api }) => {
        await api.createOrder(product.id);
        isOpen = true;
        return new Promise(() => {});
      },
    });
    const result = sdk.buy('stage2');
    await vi.waitFor(() => expect(isOpen).toBe(true));
    const from = Date.now();
    popups[0]?.close();
    expect(await result).toBe(false);
    expect(Date.now() - from).toBeLessThan(5_000);
  }, 10_000);

  test('TC-WEB-05: 小窓が決済会社の画面から戻って読み込み直されても、結果が返る', async () => {
    let visits = 0;
    let orderIds: string[] = [];
    const { sdk, screen, reloadPopup } = await play({
      screen: async (product, context) => {
        visits += 1;
        if (visits > 1) return { orderIds };
        const bought = await buyNow(product, context);
        if (bought && bought !== 'switch') ({ orderIds } = bought);
        return new Promise(() => {});
      },
    });
    const result = sdk.gacha('gacha');
    await vi.waitFor(() => expect(orderIds).toHaveLength(1));
    reloadPopup();
    expect(await result).toHaveLength(5);
    expect(screen).toHaveBeenCalledTimes(2);
  });

  test('TC-WEB-06: 小窓を止められたら、もう一度押すボタンを出して続ける', async () => {
    const { sdk, document } = await play({ blockPopups: 1 });
    const result = sdk.buy('stage2');
    const button = document.querySelector('button');
    expect(button?.textContent).toBe('支払い画面を開く');
    button?.click();
    expect(await result).toBe(true);
    expect(document.querySelector('button')).toBeNull();
  });

  test('TC-WEB-10: 押しても開けなければ、ページごと移動して買い、戻ると持ち物に入っている', async () => {
    const page = await play({ blockPopups: 2, url: `${GAME_ORIGIN}/my-game/?level=2#stage-3` });
    const { sdk, document, screen, navigations } = page;
    void sdk.gacha('gacha', { showResult: false });
    document.querySelector('button')?.click();
    await vi.waitFor(() => expect(navigations).toHaveLength(1));
    expect(navigations[0]).toMatch(new RegExp(`^${SERVICE}/pay#`));
    const back = await page.finishPage();
    // 演出を続けられないので、結果は購入画面が見せる。
    expect(screen.mock.calls[0]?.[1]).toMatchObject({ showResult: true, origin: GAME_ORIGIN });
    const again = await openPage({ ...page.page, url: back, storage: page.storage() });
    expect(again.window.location.href).toBe(`${GAME_ORIGIN}/my-game/?level=2#stage-3`);
    const items = await again.sdk.items();
    expect(items.reduce((total, item) => total + item.count, 0)).toBe(5);
    expect(again.errors).toEqual([]);
  });

  test('TC-PAG-01: 小窓との通信が切れるサイトでは、初めからページごと移動する', async () => {
    const page = await play({}, { openerPolicy: 'same-origin' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    void page.sdk.buy('stage2');
    expect(page.navigations).toHaveLength(1);
    expect(page.popups).toEqual([]);
    const back = await page.finishPage();
    const again = await openPage({ ...page.page, url: back, storage: page.storage() });
    expect(await again.sdk.items()).toMatchObject([{ id: 'stage2' }]);
    // もう持っている物は、移動した先で確認を出さずに戻る。
    await new Promise((resolve) => setTimeout(resolve, 20));
    void again.sdk.buy('stage2');
    await again.finishPage();
    expect(page.screen).toHaveBeenCalledOnce();
  });

  test.each([
    ['通信ごと止められる', null],
    ['HEAD を断る', 405],
  ])(
    'TC-96-01: ページのヘッダーを自分で読めないサイト(%s)では、登録のときに確かめた答えに従う',
    async (_name, unreadable) => {
      const page = await play({ unreadable }, { openerPolicy: 'same-origin' });
      await vi.waitFor(() =>
        expect(page.requests.map((r) => r.path)).toEqual([modePath(page.game.id)]),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      void page.sdk.buy('stage2');
      expect(page.navigations).toHaveLength(1);
      expect(page.popups).toEqual([]);

      const usual = await play({ unreadable }, { openerPolicy: 'unsafe-none' });
      await vi.waitFor(() => expect(usual.requests).toHaveLength(1));
      expect(await usual.sdk.buy('stage2')).toBe(true);
      expect(usual.popups).toHaveLength(1);
    },
  );

  test('TC-96-02: ゲームを開いただけでは、サービスに何も聞かない', async () => {
    for (const openerPolicy of [undefined, 'same-origin', 'same-origin-allow-popups']) {
      const page = await play({}, openerPolicy === undefined ? {} : { openerPolicy });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(page.requests).toEqual([]);
    }
  });

  test('TC-PAG-06: ブラウザの「戻る」で前の画面がそのまま出てきたら、やめたことにして、また買える', async () => {
    const page = await play({}, { openerPolicy: 'same-origin' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const window = page.window as unknown as typeof globalThis;
    const show = (persisted: boolean) =>
      window.dispatchEvent(Object.assign(new window.Event('pageshow'), { persisted }));
    const results: boolean[] = [];
    void page.sdk.buy('stage2').then((bought) => results.push(bought));
    expect(page.navigations).toHaveLength(1);
    // 新しく読み込まれただけなら、続きは戻ってきた画面が受け取る。
    show(false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(results).toEqual([]);
    show(true);
    await vi.waitFor(() => expect(results).toEqual([false]));
    void page.sdk.buy('stage2');
    await vi.waitFor(() => expect(page.navigations).toHaveLength(2));
    const back = await page.finishPage();
    const again = await openPage({ ...page.page, url: back, storage: page.storage() });
    expect(await again.sdk.items()).toMatchObject([{ id: 'stage2' }]);
  });

  test('TC-PAG-05: 手元のサーバーが小窓との通信を切る設定でも、ページごと移動して試せる', async () => {
    const headers = { 'cross-origin-opener-policy': 'same-origin' };
    const page = await play({ url: 'http://localhost:3000/', headers });
    await new Promise((resolve) => setTimeout(resolve, 20));
    void page.sdk.buy('stage2');
    expect(page.navigations).toHaveLength(1);
    const back = await page.finishPage();
    const again = await openPage({ ...page.page, url: back, storage: page.storage() });
    expect(await again.sdk.items()).toMatchObject([{ id: 'stage2' }]);

    const usual = await play({ url: 'http://localhost:3000/' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await usual.sdk.buy('stage2')).toBe(true);
    expect(usual.popups).toHaveLength(1);
  });

  test('TC-PAG-02: やめて戻っても、商品の ID を間違えても、ゲームは続けられる', async () => {
    const refused = await play({ blockPopups: 2, screen: () => Promise.resolve(null) });
    void refused.sdk.buy('stage2');
    refused.document.querySelector('button')?.click();
    await vi.waitFor(() => expect(refused.navigations).toHaveLength(1));
    const back = await refused.finishPage();
    const again = await openPage({ ...refused.page, url: back, storage: refused.storage() });
    expect(await again.sdk.items()).toEqual([]);
    expect(again.storage()).toEqual({});

    const wrong = await play({ blockPopups: 2 });
    void wrong.sdk.buy('dragon');
    wrong.document.querySelector('button')?.click();
    await vi.waitFor(() => expect(wrong.navigations).toHaveLength(1));
    const url = await wrong.finishPage();
    const shown = await openPage({ ...wrong.page, url, storage: wrong.storage() });
    expect(String(shown.errors[0])).toContain('登録済みの ID は');
  });

  test('TC-PAG-03: 自分が始めていない戻りでは、ほかの人としてログインさせられない', async () => {
    const attacker = await play({ blockPopups: 2 });
    void attacker.sdk.restore();
    attacker.document.querySelector('button')?.click();
    await vi.waitFor(() => expect(attacker.navigations).toHaveLength(1));
    const back = await attacker.finishPage();
    const victim = await openPage({ ...attacker.page, url: back });
    expect(await victim.sdk.items()).toEqual([]);
    expect(victim.window.location.href).not.toContain('token');
    expect(victim.storage()).toEqual({});
  });

  test('TC-PAG-04: 登録していないサイトへは、何も渡さず、移動もしない', async () => {
    const { game, user } = await play();
    for (const back of ['https://evil.example/', 'javascript:alert(1)//', 'data:text/html,x']) {
      const request = { gameId: game.id, back, state: 's', request: { type: 'session' } };
      const replace = vi.fn();
      const hash = `#purchase=${encodeURIComponent(JSON.stringify(request))}`;
      const window = { location: { hash, replace } } as unknown as Window;
      Object.assign(window, { top: window, self: window });
      const refused = vi.fn(() => Promise.resolve(false));
      await expect(
        servePage({
          ...{ window, purchase: vi.fn(), signIn: refused, restore: refused },
          createApi: (gameId, origin) =>
            createScreenApi(gameId, origin, ((input: string, init?: RequestInit) =>
              app.request(input, {
                ...init,
                headers: { origin: SERVICE, 'x-user': user.id ?? '' },
              })) as typeof fetch),
        }),
      ).rejects.toMatchObject({ code: 'origin_not_allowed' });
      expect(replace).not.toHaveBeenCalled();
      expect(refused).not.toHaveBeenCalled();
    }
  });

  test('TC-WEB-11: 保存のない別の端末でも、restore で買ったものが戻る', async () => {
    const { sdk, page, screen } = await play();
    await sdk.buy('stage2');
    const elsewhere = await openPage(page);
    expect(await elsewhere.sdk.items()).toEqual([]);
    expect(await elsewhere.sdk.restore()).toMatchObject([{ id: 'stage2' }]);
    expect(await elsewhere.sdk.items()).toMatchObject([{ id: 'stage2' }]);
    expect(screen).toHaveBeenCalledTimes(1);
  });

  test('TC-WEB-07: 小窓は、クリックの処理の中ですぐに開く', async () => {
    const { sdk, popups } = await play();
    const result = sdk.buy('stage2');
    // ここまで一度も await していない。後から開くと、ブラウザに止められる。
    expect(popups).toHaveLength(1);
    await result;
  });

  test.each([
    ['data-game がない', { dataGame: '' }, 'data-game'],
    ['ファイルを直接開いた', { url: 'file:///home/me/index.html' }, 'http://localhost'],
  ])('TC-WEB-08: %sとき、直し方を伝える', async (_name, options, message) => {
    const { sdk } = await play(options);
    await expect(sdk.buy('stage2')).rejects.toThrow(message);
    await expect(sdk.items()).rejects.toThrow(message);
  });
});

describe('一覧に載せたゲーム', () => {
  test('TC-LST-01: 違うオリジンから届いた接続には応じない', async () => {
    const { sdk, screen, popups } = await play({ place: 'listed', url: 'https://evil.example/' });
    // 外側のページからの返事がないので単独のページとして扱われ、小窓の側で登録外のサイトとして断られる。
    await expect(sdk.buy('stage2')).rejects.toMatchObject({ code: 'origin_not_allowed' });
    expect(screen).not.toHaveBeenCalled();
    expect(popups).toHaveLength(1);
  });

  test('TC-LST-02: 別のゲームの ID を名乗ると、直し方を伝えて断る', async () => {
    const { game: other } = await h.newGame();
    const { sdk, game } = await play({ place: 'listed', dataGame: other.id });
    await expect(sdk.buy('stage2')).rejects.toThrow(`data-game を "${game.id}" に`);
  });

  test('TC-LST-03: 前に別の人が使ったトークンではなく、いまログインしている人の持ち物を出す', async () => {
    const direct = await play();
    await direct.sdk.buy('stage2');
    const listed = { gameId: direct.game.id, origin: GAME_ORIGIN };
    const other = await openPage({
      ...{ ...direct.page, listed, storage: direct.storage() },
      user: { id: await h.newUser() },
    });
    expect(await other.sdk.items()).toEqual([]);
  });
});

describe.each([
  ['開発者のサイトで', 'site'],
  ['一覧に載せて', 'listed'],
] as const)('ログインと、ゲームとの連携(%s)', (_name, place) => {
  test('TC-LOG-01: 買うのに同意だけの画面は挟まず、戻すときは何が戻るかを見せる', async () => {
    const restore = vi.fn<HostOptions['restore']>(() => Promise.resolve(true));
    const { sdk, game, user, screen } = await play({ place, restore });
    expect(await sdk.items()).toEqual([]);
    await sdk.buy('stage2');
    expect(restore).not.toHaveBeenCalled();
    expect(screen.mock.calls[0]?.[1]).toMatchObject({
      game: { id: game.id, name: game.name, isTest: false },
      me: { email: (await h.core.getMe(user.id ?? '')).email },
    });
    expect(await sdk.restore()).toMatchObject([{ id: 'stage2' }]);
    expect(restore.mock.calls[0]?.[0]).toMatchObject({
      game: { name: game.name },
      items: [{ id: 'stage2', name: 'ステージ2' }],
    });
  });

  test('TC-LOG-02: ログインか購入か復元をやめると、ゲームには何も渡らない', async () => {
    const refused = await play({
      ...{ place, screen: () => Promise.resolve(null) },
      restore: () => Promise.resolve(false),
    });
    expect(await refused.sdk.buy('stage2')).toBe(false);
    expect(await refused.sdk.gacha('gacha')).toEqual([]);
    expect(await refused.sdk.restore()).toEqual([]);
    expect(refused.storage()).toEqual({});
    expect(await h.core.listConnections(refused.user.id ?? '')).toEqual([]);

    const closed = await play({
      ...{ place, user: { id: null } },
      signIn: () => Promise.resolve(false),
    });
    expect(await closed.sdk.restore()).toEqual([]);
    expect(await closed.sdk.buy('stage2')).toBe(false);
    expect(closed.screen).not.toHaveBeenCalled();
  });

  test('TC-LOG-04: 別のアカウントに替えると、その人として買い、前の人は何もつながらない', async () => {
    const user = { id: await h.newUser() };
    const [first, second] = [user.id, await h.newUser()];
    let asked = 0;
    const { sdk, game } = await play({
      ...{ place, user },
      signIn: () => {
        user.id = second;
        return Promise.resolve(true);
      },
      screen: (...call) => ((asked += 1) === 1 ? Promise.resolve('switch') : buyNow(...call)),
    });
    expect(await sdk.buy('stage2')).toBe(true);
    expect(await h.core.listConnections(first)).toEqual([]);
    expect(await h.core.listOwnItems(second, game.id, GAME_ORIGIN)).toHaveLength(1);
  });

  test('TC-LOG-03: マイページで連携を外すと呼び出しは止まり、つなぎ直すと持ち物が戻る', async () => {
    const { sdk, user, game } = await play({ place });
    await sdk.buy('stage2');
    await h.core.disconnect(user.id ?? '', game.id);
    expect(await sdk.items()).toEqual([]);
    expect(await sdk.restore()).toMatchObject([{ id: 'stage2' }]);
  });
});

test('TC-POP-01: 購入の小窓は、ほかのサイトに埋め込まれた状態では動かない', () => {
  const window = Object.assign(new EventTarget(), { opener: {} }) as unknown as Window;
  Object.assign(window, { self: window, top: {} });
  const options = {
    purchase: buyNow,
    signIn: () => Promise.resolve(true),
    restore: () => Promise.resolve(true),
  };
  expect(() => servePopup({ window, ...options })).toThrow(SdkError);
});

describe('支払いの通知を待つ', () => {
  afterEach(() => vi.useRealTimers());
  const api = (statuses: string[]) => {
    const fetch = vi.fn(() =>
      Promise.resolve(
        Response.json({ status: statuses.length > 1 ? statuses.shift() : statuses[0] }),
      ),
    );
    return { fetch, screen: createScreenApi('g1', GAME_ORIGIN, fetch) };
  };

  test('TC-WAI-01: 遅れて届いた通知を待って true、取り消されたら false を返す', async () => {
    vi.useFakeTimers();
    const late = api(['created', 'created', 'paid']);
    const paid = late.screen.waitForPayment('o1');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await paid).toBe(true);
    expect(late.fetch).toHaveBeenCalledTimes(3);
    expect(await api(['canceled']).screen.waitForPayment('o1')).toBe(false);
  });

  test('TC-WAI-02: 届かなければ、決めた時間であきらめる', async () => {
    vi.useFakeTimers();
    const never = api(['created']);
    const result = never.screen.waitForPayment('o1', { seconds: 5 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await result).toBe(false);
    expect(never.fetch).toHaveBeenCalledTimes(6);
  });
});

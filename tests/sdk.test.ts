import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { createApp } from '@hub/api';
import type { ProductView } from '@hub/contracts';
import { createHub } from '@hub/sdk';
import { attachGame, createHubApi, type HubApi } from '@hub/sdk/host';
import { useHarness } from './support/harness.ts';

const HUB = 'https://hub.test';
const GAME = 'https://g1.example';
const h = await useHarness();

type Purchase = (
  product: ProductView,
  api: HubApi,
  options: { showResult: boolean },
) => Promise<{ orderId: string } | null>;

/** 確認画面の代わり。ガチャは5回を選び、そのまま支払う。 */
const buyNow: Purchase = async (product, api) => {
  const order = await api.createOrder(product.id, product.kind === 'gacha' ? 5 : undefined);
  await api.startCheckout(order.id);
  await h.pay(order.id, order.amount);
  return { orderId: order.id };
};

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** ハブの画面と iframe の中のゲームを、本物の API と本物のメッセージの通信路でつなぐ。 */
async function embed(
  options: { purchase?: Purchase; origin?: string; wrapHubFetch?: (fetch: Fetch) => Fetch } = {},
) {
  const { game } = await h.newGame();
  const user = `user-${crypto.randomUUID()}`;
  const app = createApp({
    ...{ core: h.core, hubOrigin: HUB },
    authenticateHubUser: (request) => request.headers.get('x-user'),
  });
  const gameFetch = vi.fn<Fetch>(async (input, init) => app.request(input, init));
  const loggedIn: Fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('origin', HUB);
    headers.set('x-user', user);
    return app.request(input, { ...init, headers });
  };
  const hubFetch = options.wrapHubFetch?.(loggedIn) ?? loggedIn;
  const api = createHubApi(game.id, hubFetch as typeof fetch);

  const hubWindow = new EventTarget() as Window;
  const frame = new EventTarget() as Window;
  const purchase = vi.fn((product: ProductView, shown: { showResult: boolean }) =>
    (options.purchase ?? buyNow)(product, api, shown),
  );
  const detach = attachGame({ window: hubWindow, frame, gameOrigin: GAME, api, purchase });

  const ports: MessagePort[] = [];
  const parent = {
    postMessage: (data: unknown, target: string, transfer: MessagePort[]) => {
      if (target !== HUB) return;
      ports.push(...transfer);
      const event = Object.assign(new Event('message'), {
        ...{ data, origin: options.origin ?? GAME, source: frame, ports: transfer },
      });
      hubWindow.dispatchEvent(event);
    },
  } as unknown as Window;
  onTestFinished(() => {
    detach();
    for (const port of ports) port.close();
  });
  const hub = createHub({ hubOrigin: HUB, parent, fetch: gameFetch as typeof fetch });
  return { hub, purchase, gameFetch };
}

describe('ゲーム用の SDK', () => {
  test('TC-SDK-01: gacha で、選んだ回数ぶんの結果が返り、持ち物に入る', async () => {
    const { hub, purchase } = await embed();
    const got = await hub.gacha('gacha');
    expect(got).toHaveLength(5);
    for (const item of got) {
      expect([
        { id: 'sword', name: '剣' },
        { id: 'shield', name: '盾' },
      ]).toContainEqual(item);
    }
    const items = await hub.items();
    expect(items.reduce((total, item) => total + item.count, 0)).toBe(5);
    // 確認画面には、回数ごとの価格と提供割合が渡る。
    expect(purchase.mock.calls[0]).toMatchObject([
      { options: [{ draws: 1, price: 10 }, {}, {}], odds: [{ percent: 90 }, { percent: 10 }] },
      { showResult: true },
    ]);
  });

  test('TC-SDK-02: buy は買うと true になり、持っていれば画面を出さずに true を返す', async () => {
    const { hub, purchase } = await embed();
    expect(await hub.buy('stage2')).toBe(true);
    expect(await hub.items()).toMatchObject([{ id: 'stage2', count: 1 }]);
    expect(await hub.buy('stage2')).toBe(true);
    expect(purchase).toHaveBeenCalledTimes(1);
  });

  test('TC-SDK-03: 確認画面でやめると、false と空の配列が返る', async () => {
    const { hub } = await embed({ purchase: () => Promise.resolve(null) });
    expect(await hub.buy('stage2')).toBe(false);
    expect(await hub.gacha('gacha')).toEqual([]);
    expect(await hub.items()).toEqual([]);
  });

  test('TC-SDK-04: ハブの画面が閉じても、支払いが未確定なら渡さず、後から戻る', async () => {
    let paid = () => Promise.resolve();
    const { hub } = await embed({
      purchase: async (product, api) => {
        const order = await api.createOrder(product.id);
        await api.startCheckout(order.id);
        paid = async () => void (await h.pay(order.id, order.amount));
        return { orderId: order.id };
      },
    });
    expect(await hub.buy('stage2')).toBe(false);
    await paid();
    expect(await hub.items()).toMatchObject([{ id: 'stage2' }]);
  });

  test('TC-SDK-05: ID の間違いと、buy と gacha の取り違えは、理由の分かる例外になる', async () => {
    const { hub, purchase } = await embed();
    await expect(hub.buy('dragon')).rejects.toMatchObject({ code: 'not_found' });
    await expect(hub.buy('gacha')).rejects.toMatchObject({
      message: 'gacha は hub.gacha で呼んでください',
    });
    await expect(hub.gacha('stage2')).rejects.toMatchObject({ code: 'invalid_request' });
    expect(purchase).not.toHaveBeenCalled();
  });

  test('TC-SDK-06: 注文の応答が届く前に通信が切れても、注文は1件', async () => {
    const ids: string[] = [];
    const { hub } = await embed({
      wrapHubFetch: (fetch) => async (input, init) => {
        const response = await fetch(input, init);
        if (input !== '/hub/orders') return response;
        ids.push(((await response.clone().json()) as { id: string }).id);
        if (ids.length === 1) throw new TypeError('network error');
        return response;
      },
    });
    expect(await hub.gacha('gacha')).toHaveLength(5);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
  });

  test('TC-SDK-07: トークンは使い回し、期限が近づくと取り直す', async () => {
    const { hub, gameFetch } = await embed();
    const tokens = () =>
      gameFetch.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'));
    await hub.items();
    await hub.items();
    expect(new Set(tokens()).size).toBe(1);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 59 * 60 * 1000 + 1000 });
    try {
      await hub.items();
      expect(new Set(tokens()).size).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test('TC-SDK-08: 違うオリジンからの接続には応じない', async () => {
    const { hub, gameFetch, purchase } = await embed({ origin: 'https://evil.example' });
    const outcome = await Promise.race([
      hub.items().then(() => 'answered'),
      new Promise((resolve) => setTimeout(resolve, 200, 'no answer')),
    ]);
    expect(outcome).toBe('no answer');
    expect(gameFetch).not.toHaveBeenCalled();
    expect(purchase).not.toHaveBeenCalled();
  });

  test('TC-SDK-09: 確認の途中に次の購入を重ねられず、閉じればまた呼べる', async () => {
    let close = () => undefined as void;
    const { hub, purchase } = await embed({
      purchase: () => new Promise((resolve) => (close = () => resolve(null))),
    });
    const first = hub.gacha('gacha');
    await vi.waitFor(() => expect(purchase).toHaveBeenCalledOnce());
    await expect(hub.buy('stage2')).rejects.toMatchObject({ code: 'conflict' });
    close();
    expect(await first).toEqual([]);
    const second = hub.gacha('gacha', { showResult: false });
    await vi.waitFor(() => expect(purchase).toHaveBeenCalledTimes(2));
    expect(purchase.mock.calls[1]?.[1]).toEqual({ showResult: false });
    close();
    await second;
  });
});

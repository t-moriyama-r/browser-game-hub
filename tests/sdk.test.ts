import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { createApp } from '@hub/api';
import type { OrderView } from '@hub/contracts';
import { createHub } from '@hub/sdk';
import { attachGame } from '@hub/sdk/host';
import { useHarness } from './support/harness.ts';

const HUB = 'https://hub.test';
const GAME = 'https://g1.example';
const h = await useHarness();

/** ハブの画面と iframe の中のゲームを、本物の API と本物のメッセージの通信路でつなぐ。 */
async function embed(
  options: {
    checkout?: (order: OrderView, user: string) => Promise<void>;
    gameId?: string;
    origin?: string;
    fetch?: typeof fetch;
  } = {},
) {
  const gameId = options.gameId ?? (await h.newGame()).game.id;
  const user = `user-${crypto.randomUUID()}`;
  const app = createApp({
    ...{ core: h.core, hubOrigin: HUB },
    authenticateHubUser: (request) => request.headers.get('x-user'),
  });
  const gameFetch = vi.fn<typeof fetch>(
    options.fetch ?? (async (input, init) => app.request(input, init)),
  );
  const hubFetch: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('origin', HUB);
    headers.set('x-user', user);
    return app.request(input, { ...init, headers });
  };

  const hubWindow = new EventTarget() as Window;
  const frame = new EventTarget() as Window;
  const defaultCheckout = async (order: OrderView) => {
    await h.core.startCheckout(user, order.id);
    await h.pay(order.id, order.amount);
  };
  const checkout = vi.fn((order: OrderView) => (options.checkout ?? defaultCheckout)(order, user));
  const detach = attachGame({
    ...{ window: hubWindow, frame, gameOrigin: GAME, gameId, checkout, fetch: hubFetch },
  });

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
  const hub = createHub({ hubOrigin: HUB, parent, fetch: gameFetch });
  /** SDK を通さず、悪意のあるゲームのようにハブへ直接頼む。 */
  const askHost = (request: unknown) => {
    const { port1, port2 } = new MessageChannel();
    parent.postMessage({ type: 'hub:connect' }, HUB, [port2]);
    ports.push(port1);
    return new Promise((resolve) => {
      port1.onmessage = ({ data }: MessageEvent) => resolve(data);
      port1.postMessage({ id: 1, request });
    });
  };
  return { hub, checkout, gameFetch, gameId, user, askHost };
}

describe('ゲーム用の SDK', () => {
  test('TC-SDK-01: buy だけで、引いたアイテムが返る', async () => {
    const { hub, checkout } = await embed();
    const { status, items } = await hub.buy('gacha');
    expect(status).toBe('paid');
    expect(items).toHaveLength(1);
    expect(['sword', 'shield']).toContain(items[0]?.item);
    expect(await hub.has(items[0]?.item ?? '')).toBe(true);
    // 確認画面には、価格と確率の入った注文が渡る。
    expect(checkout.mock.calls[0]?.[0]).toMatchObject({ amount: 10, product: { kind: 'gacha' } });
  });

  test('TC-SDK-02: 確認画面でやめると、何も手に入らない', async () => {
    const { hub } = await embed({
      checkout: async (order, user) => void (await h.core.cancelOrder(user, order.id)),
    });
    expect(await hub.buy('stage2')).toEqual({ status: 'canceled', items: [] });
    expect(await hub.has('stage2')).toBe(false);
  });

  test('TC-SDK-03: 画面を閉じた時点で支払いが未確定なら、支払い待ちと分かる', async () => {
    const { hub } = await embed({ checkout: () => Promise.resolve() });
    expect(await hub.buy('stage2')).toEqual({ status: 'created', items: [] });
  });

  test('TC-SDK-04: API の失敗は、理由の分かる例外になる', async () => {
    const { hub, checkout } = await embed();
    await expect(hub.buy('dragon')).rejects.toMatchObject({ code: 'not_found' });
    await hub.buy('stage2');
    await expect(hub.buy('stage2')).rejects.toMatchObject({ code: 'already_owned' });
    expect(checkout).toHaveBeenCalledTimes(1);
  });

  test('TC-SDK-05: 使うと残りの数が返り、一覧には価格と確率がある', async () => {
    const { hub } = await embed();
    await hub.buy('potions');
    expect(await hub.use('potion', 2)).toBe(3);
    expect(await hub.use('potion')).toBe(2);
    expect((await hub.products()).map((p) => p.price).sort((a, b) => a - b)).toEqual([
      10, 100, 300, 300,
    ]);
  });

  test('TC-SDK-06: 注文の応答が届く前に通信が切れても、注文は1件', async () => {
    const app = createApp({
      ...{ core: h.core, hubOrigin: HUB, authenticateHubUser: () => null },
    });
    let dropped = false;
    const { hub, checkout } = await embed({
      fetch: async (input, init) => {
        const response = await app.request(input, init);
        if (init?.method === 'POST' && !dropped) {
          dropped = true;
          throw new TypeError('network error');
        }
        return response;
      },
    });
    await hub.buy('potions');
    expect(dropped).toBe(true);
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(await hub.items()).toMatchObject([{ item: 'potion', quantity: 5 }]);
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
    const { hub, gameFetch, checkout } = await embed({ origin: 'https://evil.example' });
    const outcome = await Promise.race([
      hub.items().then(() => 'answered'),
      new Promise((resolve) => setTimeout(resolve, 200, 'no answer')),
    ]);
    expect(outcome).toBe('no answer');
    expect(gameFetch).not.toHaveBeenCalled();
    expect(checkout).not.toHaveBeenCalled();
  });

  test('TC-SDK-09: 確認の途中に次の購入を重ねられない', async () => {
    let finish = () => undefined as void;
    const { hub, checkout } = await embed({
      checkout: () => new Promise<void>((resolve) => (finish = resolve)),
    });
    const first = hub.buy('gacha');
    await vi.waitFor(() => expect(checkout).toHaveBeenCalledOnce());
    await expect(hub.buy('gacha')).rejects.toMatchObject({ code: 'conflict' });
    finish();
    await expect(first).resolves.toMatchObject({ status: 'created' });
  });

  test('TC-SDK-10: ゲームは、同じ人が別のゲームで作った注文の支払いを求められない', async () => {
    const other = await h.newGame();
    const { user, checkout, askHost } = await embed();
    const session = await h.core.createSession(user, other.game.id);
    const order = await h.order(session.playerId, 'gacha');
    expect(await askHost({ type: 'checkout', orderId: order.id })).toMatchObject({
      ok: false,
      code: 'not_found',
    });
    expect(checkout).not.toHaveBeenCalled();
  });
});

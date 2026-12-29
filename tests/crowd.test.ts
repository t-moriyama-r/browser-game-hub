/** 混みすぎたとき、これから始まる購入だけを待たせ、ゲームと、始まった購入は止めない。 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import { createApp, defaultCrowd, type CrowdLimits } from '@game-api/api';
import { schema } from '@game-api/db';
import { SdkError, sendWhenFree } from '@game-api/sdk/host';
import { SDK_GLOBAL } from '@game-api/sdk/service';
import {
  GAME_ORIGIN,
  sdkTag,
  SERVICE_URL,
  temporaryHarness,
  useHarness,
} from './support/harness.ts';
import { CardPayments, createService } from './support/service.ts';

const h = await useHarness();
/** 1件も受けられないほど混んでいる。 */
const FULL = { purchases: 0, reads: 0 };

function serviceWith(crowd: CrowdLimits) {
  const app = createApp({
    ...{ core: h.core, serviceOrigin: SERVICE_URL, countryOf: () => 'JP', crowd },
    auth: {
      authenticate: (request) => request.headers.get('x-user'),
      handle: () => Promise.resolve(Response.json({})),
    },
  });
  const call = (
    method: string,
    path: string,
    { user, token, body }: { user?: string; token?: string; body?: unknown } = {},
    key = randomUUID(),
  ) =>
    app.request(path, {
      method,
      headers: {
        ...{ origin: token ? GAME_ORIGIN : SERVICE_URL, 'idempotency-key': key },
        ...(user ? { 'x-user': user } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { app, call };
}
const codeOf = async (response: Response) =>
  ((await response.json()) as { error?: { code: string } }).error?.code;

describe('サーバー', () => {
  test('TC-92-01: 混みすぎると注文を断り、何も残さない。同じ依頼を送り直しても、注文は1つ', async () => {
    const { game } = await h.newGame();
    const { userId } = await h.newPlayer(game.id);
    const crowd = { ...FULL };
    const { call } = serviceWith(crowd);
    const order = { gameId: game.id, origin: GAME_ORIGIN, product: 'stage2' };
    const key = randomUUID();
    const send = () => call('POST', '/app/orders', { user: userId, body: order }, key);
    const count = () => h.db.$count(schema.orders, eq(schema.orders.userId, userId));

    const refused = await send();
    expect(refused.status).toBe(503);
    expect(refused.headers.get('retry-after')).toBe('5');
    expect(refused.headers.get('cache-control')).toBe('no-store');
    expect(await codeOf(refused)).toBe('busy');
    expect(await count()).toBe(0);

    Object.assign(crowd, defaultCrowd);
    const ids = [];
    for (const response of [await send(), await send()]) {
      expect(response.status).toBe(201);
      ids.push(((await response.json()) as { id: string }).id);
    }
    expect(new Set(ids).size).toBe(1);
    expect(await count()).toBe(1);
  });

  test('TC-92-02: どんなに混んでも、断るのは、始まる前の入口だけ', async () => {
    const { app, call } = serviceWith(FULL);
    const refused = [];
    for (const { method, path } of app.routes) {
      if (method === 'ALL' || path.includes('*')) continue;
      const url = path.replaceAll(/:\w+/g, () => randomUUID());
      const response = await call(method, url);
      if (response.status === 503) refused.push(`${method} ${path}`);
    }
    expect([...new Set(refused)].sort()).toEqual([
      'GET /app/games/:gameId',
      'GET /v1/me/items',
      'POST /app/orders',
      'POST /auth/email-otp/send-verification-otp',
      'POST /auth/sign-in/social',
      'POST /v1/me/session',
    ]);
    // 届いた番号を入れるのは、期限があるので通す。
    expect((await call('POST', '/auth/sign-in/email-otp')).status).toBe(200);
  });

  test('TC-92-03: どんなに混んでも、始まった購入は、支払いの通知から受け取りまで進む', async () => {
    const { game } = await h.newGame();
    const { userId: user, token, id } = await h.newPlayer(game.id);
    const { id: orderId, amount } = await h.order({ userId: user, gameId: game.id }, 'stage2');
    const other = await h.order({ userId: user, gameId: game.id }, 'gacha');
    const { app, call } = serviceWith(FULL);
    expect((await call('POST', `/app/orders/${orderId}/checkout`, { user })).status).toBe(200);
    expect((await call('POST', `/app/orders/${orderId}/submitted`, { user })).status).toBe(204);
    for (const event of [
      h.provider.signedAuthorization({ orderId, amount, cardCountry: 'JP' }),
      h.provider.signedEvent({ type: 'payment.succeeded', orderId, amount }),
    ]) {
      const { headers, body } = event;
      const paid = await app.request('/webhooks/payments/fake', { method: 'POST', headers, body });
      expect(paid.status).toBe(200);
    }
    const shown = await call('GET', `/app/orders/${orderId}`, { user });
    expect(await shown.json()).toMatchObject({ status: 'paid' });
    expect((await call('GET', `/v1/orders/${orderId}`, { token })).status).toBe(200);
    expect(await h.quantities(id)).toEqual({ stage2: 1 });
    expect((await call('POST', `/app/orders/${other.id}/cancel`, { user })).status).toBe(200);
  });

  test('TC-92-04: 抱えている数で決まり、購入が先に待つ。答え終われば、失敗した分も数から外れる', async () => {
    const { game } = await h.newGame();
    const { userId: user, token } = await h.newPlayer(game.id);
    const { call } = serviceWith({ purchases: 2, reads: 4 });
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(h.core, 'handleWebhook').mockImplementation(async () => {
      await held;
      throw new Error('通知の処理に失敗');
    });
    const statuses = async () => {
      const game_ = `/app/games/${game.id}?origin=${GAME_ORIGIN}`;
      return [
        (await call('GET', game_, { user })).status,
        (await call('GET', '/v1/me/items', { token })).status,
      ];
    };
    const slow: Promise<Response>[] = [];
    const hold = (count: number) => {
      for (let n = 0; n < count; n += 1)
        slow.push(Promise.resolve(call('POST', '/webhooks/payments/fake')));
    };
    hold(1);
    expect(await statuses()).toEqual([200, 200]);
    hold(1);
    expect(await statuses()).toEqual([503, 200]);
    hold(2);
    const full = await call('GET', '/v1/me/items', { token });
    expect(full.status).toBe(503);
    // ゲームのサイトからも、断られた理由を読める。
    expect(full.headers.get('access-control-allow-origin')).toBe('*');
    release();
    const ended = await Promise.all(slow);
    expect(ended.map(({ status }) => status)).toEqual([500, 500, 500, 500]);
    expect(await statuses()).toEqual([200, 200]);
    vi.restoreAllMocks();
  });
});

describe('待って送り直す', () => {
  const busy = () => Response.json({ error: { code: 'busy', message: '' } }, { status: 503 });
  const run = async (answers: (() => Response)[], forMs = 120_000, stopAt = Infinity) => {
    const waits: number[] = [];
    let sent = 0;
    const answer = await sendWhenFree(
      () => Promise.resolve((answers[sent++] ?? answers.at(-1) ?? busy)()),
      {
        ...{ forMs, lang: 'ja' },
        pause: (ms) => {
          waits.push(ms);
          vi.setSystemTime(Date.now() + ms);
          return Promise.resolve(waits.length < stopAt);
        },
      },
    ).catch((error: unknown) => error);
    return { answer, waits, sent };
  };

  test('TC-92-05: 間を少しずつ空けて送り直す。空かなければ、理由の分かる答えで終わる', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const ok = () => new Response('ok');
      const recovered = await run([busy, busy, ok]);
      expect(recovered.sent).toBe(3);
      expect(await (recovered.answer as Response).text()).toBe('ok');

      // 配信網が断ったときは、このサービスの形をしていない。
      const outside = await run([() => new Response('<html>', { status: 503 })], 60_000);
      expect(outside.waits.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(60_000);
      outside.waits.forEach((ms, n) => {
        const longest = Math.min(15_000, 1_000 * 2 ** n);
        expect(ms).toBeGreaterThanOrEqual(longest / 2);
        expect(ms).toBeLessThanOrEqual(longest);
      });
      expect(outside.answer).toBeInstanceOf(SdkError);
      expect(outside.answer).toMatchObject({
        ...{ code: 'busy', message: '混み合っています。少し待ってから、もう一度試してください' },
      });

      expect((await run([busy], 120_000, 2)).sent).toBe(2);

      // ほかの理由の 503 と、ほかの誤りは、送り直さない。番号のメールが2通になる。
      for (const other of [
        () => Response.json({ code: 'CODE_NOT_SENT' }, { status: 503 }),
        () => new Response('', { status: 500 }),
        () => new Response('', { status: 502 }),
      ]) {
        const { sent, answer } = await run([other]);
        expect(sent).toBe(1);
        expect((answer as Response).status).toBe(other().status);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

/** 買った結果と、買えなかった理由を、画面に出すゲーム。 */
const gameOf = (id: string) => `${sdkTag(id)}<button id="stage2"></button><p id="log"></p><script>
  stage2.onclick = () => ${SDK_GLOBAL}.buy('stage2').then(
    (bought) => { log.textContent = String(bought); },
    (error) => { log.textContent = error.code; },
  );
</script>`;

describe('画面', { timeout: 30_000 }, () => {
  async function open(crowd: CrowdLimits) {
    const h = await temporaryHarness({
      providers: [new CardPayments({ secret: 'test-secret' })],
    });
    const service = createService(h, { crowd });
    const { game } = await h.newGame();
    const device = service.device();
    const page = await device.openGame(gameOf(game.id), `${GAME_ORIGIN}/my-game/`);
    const notice = () => page.popup()?.querySelector<HTMLElement>('.crowd') ?? null;
    const isTold = () =>
      page.wait(() => expect(notice()?.textContent).toContain('混み合っています'));
    const log = () => page.document.querySelector('#log')?.textContent;
    return { h, service, device, page, notice, isTold, log };
  }

  test('TC-92-06: 混んでいる間は知らせを出して待ち、空いたら、押し直さなくても続く。買えるのは1つ', async () => {
    const crowd = { ...FULL, reads: 1_000 };
    const { h, service, device, page, notice, isTold, log } = await open(crowd);
    const email = `${randomUUID()}@example.com`;
    page.click('#stage2');
    await isTold();
    Object.assign(crowd, defaultCrowd);
    await page.type('email', email);
    expect(notice()).toBeNull();
    await page.press('続ける');
    await page.see(`${email} に送りました`);
    await page.type('code', service.codes.get(email) ?? '');
    await page.press('ログイン');
    await page.see('300円で買う');

    // 確認の画面を見ている間に、また混んだ。
    crowd.purchases = 0;
    await page.press('300円で買う');
    await isTold();
    const orders = async () => {
      const member = await h.db.query.users.findFirst({ where: eq(schema.users.email, email) });
      return h.db.$count(schema.orders, eq(schema.orders.userId, member?.id ?? ''));
    };
    expect(await orders()).toBe(0);
    Object.assign(crowd, defaultCrowd);
    await page.type('birthDate', '1990-01-01');
    await page.press('続ける');
    await page.press('カードで支払う');
    await page.press('ゲームに戻る');
    await page.wait(() => expect(log()).toBe('true'));
    expect(notice()).toBeNull();
    expect(await orders()).toBe(1);
    expect(device.errors).toEqual([]);
  });

  test('TC-92-07: 待つのをやめると、小窓が閉じ、買わずにゲームへ戻る', async () => {
    const { page, notice, isTold, log } = await open(FULL);
    page.click('#stage2');
    await isTold();
    notice()?.querySelector('button')?.click();
    await page.closed();
    await page.wait(() => expect(log()).toBe('busy'));
  });
});

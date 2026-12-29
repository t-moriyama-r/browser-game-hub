/** サービスの住所を替えたあとも、前の住所の1行を入れたゲームが動き続ける。 */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { createMemberAuth } from '@game-api/auth';
import { decide, PracticeReviewer } from '@game-api/checks';
import { PracticeRunner } from '@game-api/checks/practice';
import { SDK_PATH } from '@game-api/contracts';
import { generateSigningKey } from '@game-api/core';
import { toCurrentOrigin } from '@game-api/server';
import { Hono } from 'hono';
import { checkedGame } from './support/checked-game.ts';
import { createHarness, GAME_ORIGIN, SDK_URL, sdkTag, SERVICE_URL } from './support/harness.ts';
import { RIGHT } from './support/sample-games.ts';
import { CardPayments, createService } from './support/service.ts';

const FORMER = 'https://old.pay.test';
const formerOrigins = [FORMER];

const harness = async (options: Parameters<typeof createHarness>[0] = {}) => {
  const h = await createHarness(options);
  onTestFinished(h.close);
  return h;
};
afterEach(() => void vi.useRealTimers());

describe('住所を替えたあとの、組み込み済みのゲーム', () => {
  const game = (gameId: string) => `<!doctype html><body>
    <button id="buy">買う</button>${sdkTag(gameId, `${FORMER}${SDK_PATH}`)}
    <script>
      document.querySelector('#buy').onclick = () =>
        tsuketasu.buy('stage2').then((bought) => { document.title = String(bought); });
      tsuketasu.items().then((items) => { document.body.dataset.items = items.map((i) => i.id).join(); });
    </script></body>`;

  test('TC-81-01: 前の住所の窓で、ログインして買え、次に開いても持ち物が出る', async () => {
    const cards = new CardPayments({ secret: 'test-secret' });
    const h = await harness({ formerOrigins, providers: [cards] });
    const { game: own } = await h.newGame();
    const s = createService(h, { at: FORMER, formerOrigins });
    const phone = s.device();
    const page = await phone.openGame(game(own.id), `${GAME_ORIGIN}/`);
    const email = `${randomUUID()}@example.com`;
    page.click('#buy');
    await page.see('ログインか会員登録');
    await page.type('email', email);
    await page.press('続ける');
    await page.see(`${email} に送りました`);
    await page.type('code', s.codes.get(email) ?? '');
    await page.press('ログイン');
    await page.press('300円で買う');
    await page.type('birthDate', '1990-01-01');
    await page.press('続ける');
    await page.press('カードで支払う');
    await page.press('ゲームに戻る');
    await page.wait(() => expect(page.document.title).toBe('true'));
    page.leave();
    const again = await phone.openGame(game(own.id), `${GAME_ORIGIN}/`);
    await again.wait(() => expect(again.document.body.dataset.items).toBe('stage2'));
    expect(phone.errors).toEqual([]);
  });

  test('TC-81-02: 替える前にもらった印で、持ち物を見られ、延ばすと新しい住所のものになる', async () => {
    const signingKey = await generateSigningKey();
    const fetchPage = async () => {
      const games = await before.db.query.games.findMany({ columns: { id: true } });
      const html = games.map(({ id }) => sdkTag(id, `${FORMER}${SDK_PATH}`)).join('');
      return { html, openerPolicy: null };
    };
    const before = await harness({ issuer: FORMER, signingKey, fetchPage });
    const { game: own } = await before.newGame();
    const player = await before.newPlayer(own.id);
    const { token } = await before.core.createSession(player.userId, own.id, player.origin);
    // 同じデータベースで、住所だけを替えて起動し直す。
    const after = (formerOnes: string[]) =>
      createHarness({ db: before.db, signingKey, formerOrigins: formerOnes });
    const moved = await after(formerOrigins);
    const session = await moved.core.verifySession(token, player.origin);
    expect(session).toMatchObject({ gameId: own.id });
    const renewed = await moved.core.renewSession(session);
    const claims = JSON.parse(
      Buffer.from(renewed.token.split('.')[1] ?? '', 'base64url').toString(),
    ) as { iss: string };
    expect(claims.iss).toBe(SERVICE_URL);

    const forgotten = await after([]);
    await expect(forgotten.core.verifySession(token, player.origin)).rejects.toMatchObject({
      code: 'unauthorized',
    });
  });

  test('TC-81-03: 前の1行のページも、本人のサイトと確かめられる。知らない住所の1行では確かめられない', async () => {
    const h = await harness({ formerOrigins });
    const { game: own, developer } = await h.newGame();
    const actor = developer;
    const url = `https://${randomUUID()}.example.com/`;
    const verify = async (origin: string) => {
      h.setPages(() => Promise.resolve(sdkTag(own.id, `${origin}${SDK_PATH}`)));
      const { sites, problems } = await h.core.putSites(actor, own.id, { sites: [url] });
      return { verified: sites[0]?.verified, message: problems[0]?.message };
    };
    const refused = await verify('https://other.test');
    expect(refused.verified).toBe(false);
    // 案内するのは、いまの住所だけ。
    expect(refused.message).toContain(`${SERVICE_URL}${SDK_PATH}`);
    expect(refused.message).not.toContain(FORMER);
    expect((await verify(FORMER)).verified).toBe(true);
  });

  test('TC-81-04: 品の確かめでは、前の住所の SDK も代役に差し替える', () => {
    const own = {
      url: 'https://game.example.com/',
      sdkUrls: [SERVICE_URL, FORMER].map((origin) => origin + SDK_PATH),
    };
    const asked = (origin: string) => decide({ method: 'GET', url: origin + SDK_PATH }, own);
    expect([SERVICE_URL, FORMER, 'https://other.test'].map(asked)).toEqual([
      ...['sdk', 'sdk', 'refuse'],
    ]);
  });

  test('TC-81-10: 前の1行のゲームも、品の確かめを終わりまで通る。前の住所を並べなければ通らない', async () => {
    const [sample = ''] = Object.values(RIGHT);
    const page = sample.replaceAll(SDK_URL, `${FORMER}${SDK_PATH}`);
    expect(page).not.toBe(sample);
    const check = async (options: { formerOrigins?: string[] }) => {
      const t = await checkedGame(
        {
          reviewer: new PracticeReviewer(),
          runner: new PracticeRunner({ globalName: 'tsuketasu' }),
          fetchFile: () =>
            Promise.resolve({ body: new TextEncoder().encode(page), contentType: 'text/html' }),
        },
        options,
      );
      await t.tryOut('stage2');
      await t.core.runChecks();
      return (await t.stateOf())?.state;
    };
    expect(await check({ formerOrigins })).toBe('passed');
    expect(await check({})).not.toBe('passed');
  });
});

describe('前の住所で受けるもの、受けないもの', () => {
  test('TC-81-05: 操作を受けるのは、開いた住所と同じ住所の画面からだけ。前の住所から、いまの住所は操作できない', async () => {
    const h = await harness({ formerOrigins });
    const ask = async (at: string, origin: string, options = { formerOrigins }) => {
      const { app } = createService(h, options);
      const statuses = ['/app/connections', '/auth/sign-out'].map(async (path) => {
        const response = await app.request(`${at}${path}`, {
          ...{ method: 'POST', headers: { origin, 'content-type': 'application/json' } },
          body: '{}',
        });
        return response.status;
      });
      return Promise.all(statuses);
    };
    // 401 は、住所では断られず、ログインを求められたところ。
    expect(await ask(SERVICE_URL, SERVICE_URL)).toEqual([401, 200]);
    expect(await ask(FORMER, FORMER)).toEqual([401, 200]);
    const refused = [403, 403];
    expect(await ask(SERVICE_URL, FORMER)).toEqual(refused);
    expect(await ask(FORMER, SERVICE_URL)).toEqual(refused);
    expect(await ask(SERVICE_URL, 'https://other.test')).toEqual(refused);
    expect(await ask(FORMER, 'https://other.test')).toEqual(refused);
    expect(await ask(FORMER, FORMER, { formerOrigins: [] })).toEqual(refused);
    // プロキシの内側では、「:443」が付いた形で届くことがある。
    const inside = FORMER.replace('https:', 'http:') + ':443';
    expect(await ask(inside, FORMER)).toEqual([401, 200]);
  });

  test('TC-81-06: Google でログインすると、開いていた住所へ戻る。知らない住所なら、いまの住所へ', async () => {
    const h = await harness();
    const auth = createMemberAuth({
      ...{ db: h.db, serviceOrigin: SERVICE_URL, formerOrigins },
      ...{ secret: 'test-only-secret-test-only-secret', sendCode: () => Promise.resolve() },
      termsVersion: 'x',
      google: { clientId: 'google-client', clientSecret: 'google-secret' },
    });
    const returnTo = async (host: string, origin = host) => {
      const response = await auth.handle(
        new Request(`${host}/auth/sign-in/social`, {
          ...{ method: 'POST', headers: { origin, 'content-type': 'application/json' } },
          body: JSON.stringify({ provider: 'google', callbackURL: '/pay/signed-in' }),
        }),
      );
      const { url } = (await response.json()) as { url: string };
      return new URL(url).searchParams.get('redirect_uri');
    };
    expect(await returnTo(FORMER)).toBe(`${FORMER}/auth/callback/google`);
    expect(await returnTo(SERVICE_URL)).toBe(`${SERVICE_URL}/auth/callback/google`);
    expect(await returnTo('https://other.test', SERVICE_URL)).toBe(
      `${SERVICE_URL}/auth/callback/google`,
    );
  });

  test('TC-81-07: 人が開くページだけ、いまの住所へ移す。組み込んだものは、そのまま答える', async () => {
    const app = new Hono();
    app.use(toCurrentOrigin(SERVICE_URL, formerOrigins));
    app.all('*', (c) => c.text('ok'));
    const go = async (url: string, method = 'GET') => {
      const response = await app.request(url, { method });
      return response.headers.get('location') ?? response.status;
    };
    expect(await go(`${FORMER}/console?a=1`)).toBe(`${SERVICE_URL}/console?a=1`);
    expect(await go(`${FORMER}/account`)).toBe(`${SERVICE_URL}/account`);
    expect(await go(`${FORMER}/ops`)).toBe(`${SERVICE_URL}/ops`);
    for (const path of [SDK_PATH, '/pay', '/app/me', '/v1/me/items', '/webhooks/payments/stripe']) {
      expect(await go(`${FORMER}${path}`)).toBe(200);
    }
    expect(await go(`${FORMER}/console`, 'POST')).toBe(200);
    expect(await go(`${SERVICE_URL}/console`)).toBe(200);
    expect(await go('https://other.test/console')).toBe(200);
  });
});

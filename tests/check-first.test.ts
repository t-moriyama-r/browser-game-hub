/** 停止しているデータベースを起動させる前に、サーバーだけで断れるものを断る。 */
import { randomBytes } from 'node:crypto';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createApp } from '@game-api/api';
import { createMemberAuth } from '@game-api/auth';
import { connect } from '@game-api/db';
import { GAME_ORIGIN, SERVICE_URL, temporaryHarness, useHarness } from './support/harness.ts';

const h = await useHarness();
const secret = 'test-only-secret-test-only-secret';
/** 使ってしまうと、すぐに失敗するデータベース。 */
const dead = () => {
  const { db, close } = connect('postgres://nobody@127.0.0.1:1/none');
  onTestFinished(close);
  return db;
};

/** データベースが停止しているサービス。asked は、起動させようとしたか。 */
function asleep(core = h.core) {
  const isAwake = vi.fn(() => Promise.resolve(false));
  const auth = createMemberAuth({
    onLeave: undefined,
    onNewDevice: () => Promise.resolve(),
    onLinked: () => Promise.resolve(),
    ...{ db: dead(), serviceOrigin: SERVICE_URL, secret, termsVersion: '2027-01-31' },
    sendCode: () => Promise.resolve(),
  });
  const app = createApp({
    ...{ core, auth, isAwake, serviceOrigin: SERVICE_URL, countryOf: () => 'JP' },
  });
  const ask = async (method: string, path: string, headers: Record<string, string> = {}) => {
    isAwake.mockClear();
    const response = await app.request(`${SERVICE_URL}${path}`, { method, headers });
    if (method === 'HEAD') return { code: '', asked: isAwake.mock.calls.length > 0 };
    const { error } = (await response.json()) as { error: { code: string } };
    return { code: error.code, asked: isAwake.mock.calls.length > 0 };
  };
  return { ask };
}
const refused = (code: string) => ({ code, asked: false });
const waits = { code: 'busy', asked: true };

test('TC-126-01: 署名、期限、サイトの違うトークンは、データベースを起動させずに断る', async () => {
  const { game } = await h.newGame();
  const { token } = await h.newPlayer(game.id);
  const { ask } = asleep();
  const elsewhere = await temporaryHarness({ db: dead() });
  for (const [method, path] of [
    ['POST', '/v1/me/proof'],
    ['GET', `/v1/orders/${game.id}`],
  ] as const) {
    const by = (authorization?: string, origin = GAME_ORIGIN) =>
      ask(method, path, { origin, ...(authorization ? { authorization } : {}) });
    expect(await by(`Bearer ${token}`), path).toEqual(waits);
    expect(await by(), path).toEqual(refused('unauthorized'));
    expect(await by('Bearer x'), path).toEqual(refused('unauthorized'));
    expect(await by(`Bearer ${token.slice(0, -8)}AAAAAAAA`), path).toEqual(refused('unauthorized'));
    expect(await by(`Bearer ${token}`, 'https://other.example'), path).toEqual(
      refused('origin_not_allowed'),
    );
    // 別の鍵で署名したトークン。
    const { ask: askElsewhere } = asleep(elsewhere.core);
    const headers = { origin: GAME_ORIGIN, authorization: `Bearer ${token}` };
    expect(await askElsewhere(method, path, headers), path).toEqual(refused('unauthorized'));
  }
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31 * 24 * 60 * 60 * 1000 });
  onTestFinished(() => void vi.useRealTimers());
  const headers = { origin: GAME_ORIGIN, authorization: `Bearer ${token}` };
  expect(await ask('POST', '/v1/me/proof', headers)).toEqual(refused('unauthorized'));
});

test('TC-126-02: 秘密鍵は、こちらで作った形のものだけをデータベースで探す', async () => {
  const { developer, game } = await h.newGame();
  const { ask } = asleep();
  const path = `/v1/orders/${game.id}`;
  const shaped = `Bearer ${(await h.core.createSecretKey(developer, game.id)).secretKey}`;
  const invented = `Bearer game_sk_${randomBytes(32).toString('base64url')}`;
  for (const wrong of ['Bearer game_sk_', 'Bearer game_sk_unknown', `${shaped}x`, invented]) {
    expect(await ask('GET', path, { authorization: wrong })).toEqual(refused('unauthorized'));
    // ゲームに書いてしまった鍵は、直し方を返す。
    expect(await ask('GET', path, { authorization: wrong, origin: GAME_ORIGIN })).toEqual(
      refused('secret_key_exposed'),
    );
  }
  // 開発者のサーバーだけが呼ぶ入口。
  for (const [method, only] of [
    ['PUT', `/v1/games/${game.id}/catalog`],
    ['PUT', `/v1/games/${game.id}/sites`],
    ['GET', `/v1/players/${game.id}/items`],
  ] as const) {
    expect(await ask(method, only), only).toEqual(refused('unauthorized'));
    for (const wrong of ['Bearer x', 'Bearer game_sk_x'])
      expect(await ask(method, only, { authorization: wrong }), only).toEqual(
        refused('unauthorized'),
      );
    expect(await ask(method, only, { authorization: shaped }), only).toEqual(waits);
  }
  // 起動を待たない入口や、ない住所でも、形の違う鍵では起動させない。
  const exposed = { authorization: 'Bearer game_sk_x', origin: GAME_ORIGIN };
  for (const [method, other] of [
    ['POST', '/v1/me/proof/renew'],
    ['GET', '/v1/nothing'],
  ] as const)
    expect(await ask(method, other, exposed), other).toEqual(refused('secret_key_exposed'));
  const { core } = await temporaryHarness({ db: dead() });
  await expect(core.authenticateSecretKey('game_sk_x')).rejects.toMatchObject({
    code: 'unauthorized',
  });
  expect(await ask('GET', path, { authorization: shaped })).toEqual(waits);
  expect(await ask('GET', path, { authorization: shaped, origin: GAME_ORIGIN })).toEqual(waits);
});

test('TC-126-04: だれでも読める入口では、何が付いていても、いままでどおりに答える', async () => {
  const { game } = await h.newGame();
  const app = createApp({
    ...{ core: h.core, serviceOrigin: SERVICE_URL, countryOf: () => 'JP' },
    auth: { authenticate: () => null },
  });
  for (const path of ['products', 'guide.md', 'name', `checkout-mode?origin=${GAME_ORIGIN}`]) {
    for (const authorization of ['Basic abc', 'Bearer x', 'Bearer game_sk_x']) {
      const response = await app.request(`/v1/games/${game.id}/${path}`, {
        headers: { authorization },
      });
      expect(response.status, `${path} ${authorization}`).toBe(200);
    }
  }
});

test('TC-126-03: ログインの Cookie に署名がなければ、データベースを起動させずに断る', async () => {
  let code = '';
  const auth = createMemberAuth({
    onLeave: undefined,
    onNewDevice: () => Promise.resolve(),
    onLinked: () => Promise.resolve(),
    ...{ db: h.db, serviceOrigin: SERVICE_URL, secret, termsVersion: '2027-01-31' },
    sendCode: (mail) => Promise.resolve(void (code = mail.code)),
  });
  const app = createApp({
    ...{ core: h.core, auth, serviceOrigin: SERVICE_URL, countryOf: () => 'JP' },
  });
  const email = `${randomBytes(8).toString('hex')}@example.com`;
  const post = (path: string, body: object, started = '') =>
    app.request(`${SERVICE_URL}${path}`, {
      ...{ method: 'POST', body: JSON.stringify(body) },
      headers: { origin: SERVICE_URL, 'content-type': 'application/json', cookie: started },
    });
  const asked = await post('/auth/email-otp/send-verification-otp', { email, type: 'sign-in' });
  const started = asked.headers.get('set-cookie')?.split(';')[0];
  const signedIn = await post('/auth/sign-in/email-otp', { email, otp: code }, started);
  const [cookie = ''] = signedIn.headers
    .getSetCookie()
    .map((line) => line.split(';')[0] ?? '')
    .filter((pair) => pair.includes('session_token='));
  expect(cookie).not.toBe('');

  const { ask } = asleep();
  const headers = { origin: SERVICE_URL };
  for (const [method, path] of [
    ['GET', '/app/me'],
    ['POST', '/app/orders'],
    ['GET', '/app/developer/games'],
  ] as const) {
    expect(await ask(method, path, headers), path).toEqual(refused('unauthorized'));
    const [name = '', value = ''] = cookie.split(/=(.*)/s);
    for (const real of [cookie, `x=%; ${cookie}`, `${name}="${value}"`])
      expect(await ask(method, path, { ...headers, cookie: real }), real).toEqual(waits);
    for (const forged of [`x${value}`, value.slice(0, 20), '%', '.', ''])
      expect(await ask(method, path, { ...headers, cookie: `${name}=${forged}` }), forged).toEqual(
        refused('unauthorized'),
      );
  }
  // ログインする前の人が開く画面では、起動を待ってもらう。
  const { game } = await h.newGame();
  expect(await ask('GET', `/app/games/${game.id}`, headers)).toEqual(waits);
  expect((await ask('HEAD', `/app/games/${game.id}`, headers)).asked).toBe(true);
});

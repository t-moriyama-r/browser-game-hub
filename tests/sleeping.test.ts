/** だれも使わない間は眠るデータベースで動かす。起きるまでは待ってもらい、使わない人のためには起こさない。 */
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createConnection, createServer, type AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { eq, sql } from 'drizzle-orm';
import { expect, inject, onTestFinished, test, vi } from 'vitest';
import type { SignInProvider } from '@game-api/contracts';
import { createApp } from '@game-api/api';
import { newGameId } from '@game-api/core';
import { connect, schema } from '@game-api/db';
import { stamp } from '../packages/core/src/ids.ts';
import { sendWhenFree, type SdkError } from '@game-api/sdk/host';
import { SDK_GLOBAL } from '@game-api/sdk/service';
import { emptyDatabase, testDatabase } from './support/database.ts';
import { tlsPostgres } from './support/tls-postgres.ts';
import { GAME_ORIGIN, sdkTag, SERVICE_URL, temporaryHarness } from './support/harness.ts';
import { CardPayments, createService } from './support/service.ts';

const database = () => testDatabase(inject('postgres'));

/** 起こすまで眠っている。asked は、起きているかを聞かれた回数。 */
function sleeper() {
  const state = { awake: false, asked: 0 };
  const isAwake = () => {
    state.asked += 1;
    return Promise.resolve(state.awake);
  };
  return { state, isAwake };
}

test('TC-111-01: 使い終わった接続は切り、起きているかは、同時に何人来ても1つの接続で聞く', async () => {
  const url = new URL(await database());
  const name = `sleeping-${randomUUID().slice(0, 8)}`;
  url.searchParams.set('application_name', name);
  const tested = connect(url.href, { idleSeconds: 1 });
  const watcher = connect(await database());
  onTestFinished(async () => {
    await tested.close();
    await watcher.close();
  });
  const open = async () => {
    const { rows } = await watcher.db.execute<{ count: string }>(
      sql`SELECT count(*) FROM pg_stat_activity WHERE application_name = ${name}`,
    );
    return Number(rows[0]?.count);
  };
  const answers = await Promise.all(Array.from({ length: 20 }, () => tested.isAwake(5_000)));
  expect(new Set(answers)).toEqual(new Set([true]));
  expect(await open()).toBe(1);
  // 空きがないだけなら、眠っていることにはしない。
  const busy = Array.from({ length: 10 }, () => tested.db.execute(sql`SELECT pg_sleep(0.5)`));
  const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 120_000);
  expect(await tested.isAwake(0)).toBe(true);
  clock.mockRestore();
  await Promise.all(busy);
  await vi.waitFor(async () => expect(await open()).toBe(0), { timeout: 5_000, interval: 200 });
  // 答えたばかりなら、聞き直さない。
  expect(await tested.isAwake(5_000)).toBe(true);
  expect(await open()).toBe(0);
});

test('TC-111-02: 起きるのが間に合わなければ false を返し、つながらないわけに、住所や合言葉を出さない', async () => {
  const logged = vi.spyOn(console, 'error');
  onTestFinished(() => logged.mockRestore());
  const away = connect('postgres://someone:top-secret@127.0.0.1:1/none');
  onTestFinished(away.close);
  expect(await away.isAwake(5_000)).toBe(false);
  expect(JSON.stringify(logged.mock.calls)).not.toMatch(/top-secret|someone/);

  // 起きるまで、つなぎに来た人を待たせておくデータベース。
  let wake = () => {};
  const awake = new Promise<void>((resolve) => (wake = resolve));
  const real = new URL(await database());
  const [port, host] = [Number(real.port), real.hostname];
  let came = 0;
  const door = createServer((visitor) => {
    came += 1;
    const inside = createConnection(port, host);
    for (const side of [visitor, inside]) side.on('error', () => undefined);
    inside.pipe(visitor);
    void awake.then(() => visitor.pipe(inside));
  }).listen(0, '127.0.0.1');
  await once(door, 'listening');
  onTestFinished(() => void door.close());
  real.host = `127.0.0.1:${(door.address() as AddressInfo).port}`;
  const slow = connect(real.href);
  onTestFinished(slow.close);
  expect(await slow.isAwake(100)).toBe(false);
  // 待つのをやめても、起こすのは続いている。もう一度聞いても、つなぎ直さない。
  const again = slow.isAwake(5_000);
  wake();
  expect(await again).toBe(true);
  expect(came).toBe(1);
});

test('TC-111-09: 返事をしない相手は、決めた長さであきらめる', async () => {
  const silent = createServer(() => undefined).listen(0, '127.0.0.1');
  await once(silent, 'listening');
  onTestFinished(() => void silent.close());
  const { port } = silent.address() as AddressInfo;
  const away = connect(`postgres://someone@127.0.0.1:${port}/none`, { waitSeconds: 1 });
  onTestFinished(away.close);
  const from = performance.now();
  await expect(away.db.execute(sql`SELECT 1`)).rejects.toThrow();
  const took = performance.now() - from;
  expect(took).toBeGreaterThan(900);
  expect(took).toBeLessThan(3_000);
});

test('TC-111-03: 眠っている間は、何も始めずに断り、決済会社の通知は通す。同じ注文は1つになる', async () => {
  const h = await temporaryHarness({});
  const { state, isAwake } = sleeper();
  const app = createApp({
    ...{ core: h.core, serviceOrigin: SERVICE_URL, countryOf: () => 'JP', isAwake },
    auth: {
      authenticate: (request) => request.headers.get('x-user'),
      handle: () => Promise.resolve(Response.json({})),
      entries: ['POST /auth/sign-out'],
    },
  });
  const { developer, game } = await h.newGame();
  const { secretKey } = await h.core.createSecretKey(developer, game.id);
  const { userId, token } = await h.newPlayer(game.id);
  const headers = {
    ...{ origin: SERVICE_URL, 'x-user': userId, 'idempotency-key': randomUUID() },
    'content-type': 'application/json',
  };
  const body = JSON.stringify({ gameId: game.id, origin: GAME_ORIGIN, product: 'stage2' });
  const order = () => app.request('/app/orders', { method: 'POST', headers, body });

  const refused = await order();
  expect(refused.status).toBe(503);
  expect(refused.headers.get('retry-after')).toBe('5');
  expect(refused.headers.get('cache-control')).toBe('no-store');
  expect(await refused.json()).toMatchObject({
    error: { code: 'busy', details: { waking: true } },
  });
  const open = [];
  const guide =
    (await h.core.viewGuide(developer.developerId, game.id)).url.split('/').at(-1) ?? '';
  for (const { method, path } of app.routes) {
    if (method === 'ALL' || path.includes('*')) continue;
    const url = path
      .replace(':gameId', game.id)
      .replace('/ai/t/:file', `/ai/t/${guide.replace('.txt', '.json')}`)
      .replace(':file', guide)
      .replaceAll(/:\w+/g, () => randomUUID());
    const needsToken = /^\/v1\/(me|orders)\//.test(path);
    const needsKey = /^(PUT \/v1\/games|GET \/v1\/players)\//.test(`${method} ${path}`);
    const from: Record<string, string> = needsToken
      ? { origin: GAME_ORIGIN, authorization: `Bearer ${token}` }
      : needsKey
        ? { authorization: `Bearer ${secretKey}` }
        : { origin: SERVICE_URL };
    const { status } = await app.request(url, { method, headers: from });
    if (status !== 503) open.push(`${method} ${path}`);
  }
  expect([...new Set(open)].sort()).toEqual([
    'GET /.well-known/jwks.json',
    'GET /.well-known/purchase-proof-keys.json',
    'GET /games/:gameId/odds',
    'GET /up',
    // データベースに聞くと決まってから、自分で待つ(TC-107-10)。
    'POST /v1/me/proof/renew',
    'POST /webhooks/payments/:provider',
    'POST /webhooks/payouts/:provider',
  ]);

  // ない住所を見て回る機械のためには、起こさない。
  const before = state.asked;
  for (const path of ['/v1/nothing', '/app/.env', '/auth/nothing', '/auth/sign-out'])
    expect((await app.request(path, { headers })).status).toBe(404);
  expect(state.asked).toBe(before);

  state.awake = true;
  const made = await Promise.all([order(), order()]);
  expect(made.map(({ status }) => status)).toEqual([201, 201]);
  expect(await h.db.$count(schema.orders, eq(schema.orders.userId, userId))).toBe(1);
});

test('TC-111-15: 作っていない番号や鍵には、データベースを起こさずに答える', async () => {
  const h = await temporaryHarness({});
  const { state, isAwake } = sleeper();
  const app = createApp({
    ...{ core: h.core, serviceOrigin: SERVICE_URL, countryOf: () => 'JP', isAwake },
    auth: {
      authenticate: () => null,
      handle: () => Promise.resolve(Response.json({})),
      entries: ['POST /auth/sign-out'],
    },
  });
  const { developer, game } = await h.newGame();
  const { secretKey } = await h.core.createSecretKey(developer, game.id);
  const paths = (id: string) => [
    ...['products', 'name', 'checkout-mode', 'item-data', 'item-data/version'].map(
      (part) => `/v1/games/${id}/${part}`,
    ),
    `/app/games/${id}`,
  ];
  const flipped = game.id.replace(/.$/, (last) => (last === '0' ? '1' : '0'));
  const reads = vi.spyOn(h.db.query.games, 'findFirst');
  for (const id of [randomUUID(), flipped, 'none', '%00'])
    for (const path of [...paths(id), `/games/${id}/odds`])
      expect((await app.request(path)).status, path).toBe(404);
  expect(reads).not.toHaveBeenCalled();
  const wrong = [`game_sk_${randomBytes(32).toString('base64url')}`, `${secretKey.slice(0, -2)}AA`];
  for (const key of wrong) {
    const headers = { authorization: `Bearer ${key}` };
    const player = `/v1/players/${randomUUID()}/items`;
    expect((await app.request(player, { headers })).status).toBe(401);
  }
  expect(state.asked).toBe(0);

  // 作ったものなら、起こして答える。大文字で書いても同じ。
  for (const path of [...paths(game.id), ...paths(game.id.toUpperCase())])
    expect((await app.request(path)).status, path).toBe(503);
  state.awake = true;
  expect((await app.request(`/v1/games/${game.id.toUpperCase()}/name`)).status).toBe(200);
  const headers = { authorization: `Bearer ${secretKey}` };
  expect((await app.request(`/v1/players/${randomUUID()}/items`, { headers })).status).toBe(404);

  // 値を替えても、前の値があれば、前に作ったものを使える。なければ、始める前に気づく。
  const changed = { db: h.db, itemSecret: 'another' };
  const lost = await temporaryHarness(changed);
  expect(lost.core.isGameId(game.id)).toBe(false);
  expect(await lost.core.checkItemSecret()).toBe(false);
  const { core } = await temporaryHarness({ ...changed, formerItemSecrets: ['item-secret'] });
  expect([core.isGameId(game.id), core.isSecretKey(secretKey)]).toEqual([true, true]);
  // 前の値で作ったゲームが、新しいゲームに埋もれていても気づく。
  const own = await emptyDatabase(inject('postgres'));
  const { db, close } = connect(own.server);
  onTestFinished(close);
  const at = (itemSecret: string) => ({ id: newGameId({ itemSecret }), developerId, name: 'x' });
  const [user] = await db.insert(schema.users).values({ email: 'a@example.com' }).returning();
  const made = await temporaryHarness({ db });
  const { id: developerId } = await made.core.registerDeveloper(user?.id ?? '', 'x');
  for (const secret of ['item-secret', 'former', 'item-secret'])
    await db.insert(schema.games).values(Array.from({ length: 101 }, () => at(secret)));
  expect(await made.core.checkItemSecret()).toBe(false);
  // 番号の印を、秘密鍵の印には使えない。
  const bytes = randomBytes(32);
  const key = (kind: 'game' | 'secret-key') =>
    `game_sk_${stamp({ itemSecret: 'item-secret' }, kind, bytes).toString('base64url')}`;
  expect([made.core.isSecretKey(key('secret-key')), made.core.isSecretKey(key('game'))]).toEqual([
    true,
    false,
  ]);
});

test('TC-111-04: 起きるのを待っているのか、混んでいるのかを、待つ側に伝える', async () => {
  const waking = () => {
    const error = { code: 'busy', message: 'x', details: { waking: true } };
    return Response.json({ error }, { status: 503 });
  };
  const crowded = () => Response.json({ error: { code: 'busy' } }, { status: 503 });
  const answers = [waking, crowded, () => new Response('ok')];
  const reasons: string[] = [];
  const pause = (_ms: number, reason: string) => Promise.resolve(reasons.push(reason) > 0);
  const send = () => Promise.resolve((answers.shift() ?? waking)());
  const options = { forMs: 60_000, lang: () => 'ja' as const, pause };
  expect(await (await sendWhenFree(send, options)).text()).toBe('ok');
  expect(reasons).toEqual(['waking', 'crowded']);
  const gaveUp = await sendWhenFree(send, { ...options, forMs: 0 }).catch((e: unknown) => e);
  expect(gaveUp).toMatchObject({ code: 'busy' });
  expect((gaveUp as SdkError).message).toContain('準備しています');
});

const HTML = (id: string) => `${sdkTag(id)}<button id="buy"></button><p id="log"></p><script>
  buy.onclick = () => ${SDK_GLOBAL}.buy('stage2').then(
    (bought) => { log.textContent = String(bought); },
    (error) => { log.textContent = error.code; },
  );
</script>`;

async function open({ sso = [] }: { sso?: SignInProvider[] } = {}) {
  const h = await temporaryHarness({ providers: [new CardPayments({ secret: 'test-secret' })] });
  const { state, isAwake } = sleeper();
  const service = createService(h, { isAwake, sso });
  const { game } = await h.newGame();
  state.awake = true;
  const device = service.device();
  const page = await device.openGame(HTML(game.id), `${GAME_ORIGIN}/my-game/`);
  const notice = () => page.popup()?.querySelector<HTMLElement>('.crowd') ?? null;
  const log = () => page.document.querySelector('#log')?.textContent;
  return { ...{ h, state, service, device, game, page, notice, log } };
}

test('TC-111-06: 眠っていても、初めての人にはすぐにログインの画面が出て、入力を始めると起こし、最後まで買える', async () => {
  const { h, state, service, page, notice, log } = await open();
  state.awake = false;
  page.click('#buy');
  // 名前は配信網が控えるもの。まだ控えていなければ、名前なしで出す。
  expect(await page.see('メールアドレス')).toContain('ログインまたは会員登録');
  const before = state.asked;
  await sleep(300);
  expect(state.asked).toBe(before);
  expect(notice()).toBeNull();

  const email = `${randomUUID()}@example.com`;
  await page.type('email', email);
  await page.wait(() => expect(notice()?.textContent).toContain('準備しています'));
  await page.press('続ける');
  expect(service.codes.has(email)).toBe(false);
  state.awake = true;
  await page.see(`${email} に6桁の確認コードを送りました`);
  expect(notice()).toBeNull();
  await page.type('code', service.codes.get(email) ?? '');
  await page.press('ログイン');
  await page.press('300円で買う');
  await page.type('birthDate', '1990-01-01');
  await page.press('続ける');
  await page.press('カードで支払う');
  await page.press('ゲームに戻る');
  await page.wait(() => expect(log()).toBe('true'));
  const member = await h.db.query.users.findFirst({ where: eq(schema.users.email, email) });
  const count = h.db.$count(schema.orders, eq(schema.orders.userId, member?.id ?? ''));
  expect(await count).toBe(1);
}, 30_000);

test('TC-111-07: 初めての人が窓を開いて閉じるだけなら、名前のほかは、サーバーに何も聞かない', async () => {
  const { service, page } = await open();
  const asked = vi.spyOn(service.app, 'request');
  page.click('#buy');
  expect(await page.see('メールアドレス')).toContain('テストゲームで遊ぶ');
  await page.press('やめる');
  await page.closed();
  const paths = asked.mock.calls.map(([url]) => new URL(url as string).pathname);
  const data = paths.filter((path) => /^\/(v1\/games|app|auth)\//.test(path));
  expect(data).toHaveLength(1);
  expect(data[0]).toMatch(/^\/v1\/games\/[\w-]+\/name$/);
});

test('TC-111-10: ログインしている人には、ログインの画面を出さない。ログアウトすると印も消える', async () => {
  const { service, device, game } = await open();
  const email = `${randomUUID()}@example.com`;
  await device.logIn(email);
  const page = await device.openGame(HTML(game.id), `${GAME_ORIGIN}/my-game/`);
  page.click('#buy');
  expect(await page.see('300円で買う')).not.toContain('メールアドレス');
  await page.press('キャンセル');
  await page.closed();

  await device.request('/auth/sign-out', { method: 'POST' });
  const asked = vi.spyOn(service.app, 'request');
  page.click('#buy');
  await page.see('ログインまたは会員登録');
  expect(asked.mock.calls.map(([url]) => url as string).join()).not.toContain('/app/');
});

test('TC-111-13: データベースが眠っている間に押しても、起きてからログアウトする。やめれば、まだログインしていると知らせる', async () => {
  const { state, device } = await open();
  const email = `${randomUUID()}@example.com`;
  await device.logIn(email);
  const page = await device.openAccount();
  state.awake = false;
  await page.press('ログアウト');
  const stop = () => page.document.querySelector<HTMLButtonElement>('.crowd button');
  await page.wait(() => expect(stop()).not.toBeNull());
  stop()?.click();
  await page.see('ログアウトできませんでした');

  await page.press('ログアウト');
  await page.wait(() => expect(stop()).not.toBeNull());
  state.awake = true;
  await page.see('ログインまたは会員登録');
  expect((await device.request('/app/me')).status).toBe(401);
});

test('TC-111-11: マイページで Google のあとに待つのをやめても、ログインの画面に戻る', async () => {
  const { state, device } = await open({ sso: ['google'] });
  const page = await device.openAccount();
  await page.press('Googleでログイン');
  // Google でのログインは済んで、戻ってきた。
  await device.logIn(`${randomUUID()}@example.com`);
  state.awake = false;
  await device.openPay('/pay/signed-in');
  await page.wait(() => expect(page.document.querySelector('.crowd button')).not.toBeNull());
  page.document.querySelector<HTMLButtonElement>('.crowd button')?.click();
  await page.wait(() => expect(page.document.querySelector('.crowd')).toBeNull());
  await page.see('メールアドレス');
});

test('TC-111-08: 登録していないサイトから開くと、番号を送る前に断る', async () => {
  const { service, device, game } = await open();
  const page = await device.openGame(HTML(game.id), 'https://other.example/');
  page.click('#buy');
  const email = `${randomUUID()}@example.com`;
  await page.type('email', email);
  await page.press('続ける').catch(() => undefined);
  await page.closed();
  expect(page.document.querySelector('#log')?.textContent).not.toBe('true');
  expect(service.codes.has(email)).toBe(false);
}, 20_000);

test('TC-113-07: 使っていない接続は、こちらが止まっていてもデータベースの側が切る。止まっていたあとは、つなぎ直す', async () => {
  const url = new URL(await database());
  const name = `frozen-${randomUUID().slice(0, 8)}`;
  url.searchParams.set('application_name', name);
  const { db, dropIdle, isAwake, close } = connect(url.href, { idleSeconds: 30 });
  const watcher = connect(await database());
  onTestFinished(async () => {
    await close();
    await watcher.close();
  });
  const sessions = async () => {
    const { rows } = await watcher.db.execute<{ pid: number }>(
      sql`select pid from pg_stat_activity where application_name = ${name} order by pid`,
    );
    return rows.map(({ pid }) => pid);
  };
  const { rows } = await db.execute(sql`
    select current_setting('idle_session_timeout') as idle,
           current_setting('idle_in_transaction_session_timeout') as unfinished`);
  expect(rows).toEqual([{ idle: '90s', unfinished: '1h' }]);
  await Promise.all(Array.from({ length: 3 }, () => db.execute(sql`select pg_sleep(0.1)`)));
  const before = await sessions();
  expect(before).toHaveLength(3);
  // 1つでも残ると、データベースが停止できない。
  await dropIdle();
  await vi.waitFor(async () => expect(await sessions()).toEqual([]));
  // 止まっている間にデータベースも停止したかもしれないので、起きているかを、つないで聞き直す。
  expect(await isAwake(5_000)).toBe(true);
  const after = await sessions();
  expect(after).toHaveLength(1);
  expect(before).not.toContain(after[0]);
});

test('TC-113-19: 起こしている途中で止まっていたあとは、返事の来ない前の接続を待たずに、つなぎ直す', async () => {
  const real = new URL(await database());
  const [port, host] = [Number(real.port), real.hostname];
  let came = 0;
  const door = createServer((visitor) => {
    came += 1;
    visitor.on('error', () => undefined);
    // 1本目は、返事が来ないままになる。
    if (came === 1) return;
    const inside = createConnection(port, host);
    inside.on('error', () => undefined);
    visitor.pipe(inside).pipe(visitor);
  }).listen(0, '127.0.0.1');
  await once(door, 'listening');
  onTestFinished(() => void door.close());
  real.host = `127.0.0.1:${(door.address() as AddressInfo).port}`;
  const connection = connect(real.href, { waitSeconds: 3 });
  onTestFinished(connection.close);
  expect(await connection.isAwake(100)).toBe(false);
  await connection.dropIdle();
  expect(await connection.isAwake(1_500)).toBe(true);
  expect(came).toBe(2);
});

test('TC-113-08: 作った合言葉でつなぐ。つなぐたびに作り直し、相手の証明書を確かめるまでは送らない', async () => {
  const door = await tlsPostgres(await database());
  let made = 0;
  const password = () => Promise.resolve(`token-${(made += 1)}`);
  const open = (params: string) => connect(`${door.url}?${params}`, { password, waitSeconds: 5 });

  const good = open(`sslmode=verify-full&sslrootcert=${door.root}`);
  onTestFinished(good.close);
  expect((await good.db.execute(sql`select 1 as one`)).rows).toEqual([{ one: 1 }]);
  await good.dropIdle();
  await good.db.execute(sql`select 1`);
  expect(door.passwords).toEqual(['token-1', 'token-2']);

  // ほかの者が、データベースのふりをしている。
  const fake = open('sslmode=verify-full');
  onTestFinished(fake.close);
  await expect(fake.db.execute(sql`select 1`)).rejects.toThrow();
  expect(door.passwords).toHaveLength(2);
  for (const weak of ['', 'sslmode=require', 'sslmode=no-verify'])
    expect(() => open(weak), weak).toThrow('verify-full');
});

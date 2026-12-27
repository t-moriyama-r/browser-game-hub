import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createApp } from '@game-api/api';
import { schema } from '@game-api/db';
import { GAME_ORIGIN, SERVICE_URL, temporaryHarness, useHarness } from './support/harness.ts';

const h = await useHarness();
const app = createApp({
  ...{ core: h.core, serviceOrigin: SERVICE_URL },
  auth: { authenticate: (request) => request.headers.get('x-user') },
});

const as =
  (user: string | null, headers: Record<string, string> = { origin: SERVICE_URL }) =>
  async (method: string, path: string, body?: unknown) => {
    const response = await app.request(path, {
      ...{ method, headers: { ...headers, ...(user ? { 'x-user': user } : {}) } },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    const json = (text ? JSON.parse(text) : null) as Record<string, unknown> | null;
    const code = (json?.error as { code: string } | undefined)?.code;
    return { status: response.status, body: json, code };
  };
const inGame = (token: string) =>
  as(null, { origin: GAME_ORIGIN, authorization: `Bearer ${token}` });
const account = (id: string) => h.core.ledgerBalance(id);

describe('共通の会員', () => {
  test('TC-MEM-01: 1人が2つのゲームにつなぐと、番号は別で、コインは同じ', async () => {
    const [a, b] = [await h.newGame(), await h.newGame()];
    const user = await h.newUser();
    const first = await h.newPlayer(a.game.id, user);
    const second = await h.newPlayer(b.game.id, user);
    expect(first.id).not.toBe(second.id);
    await h.buyCoins(first, 300);
    expect(await h.balance(first)).toBe(300);
    expect(await h.balance(second)).toBe(300);
    await h.buy(first, 'stage2');
    expect(await h.quantities(second.id)).toEqual({});
  });

  test('TC-MEM-02: 同意するまで、トークンも注文も作れない。何度同意しても番号は同じ', async () => {
    const { game } = await h.newGame();
    const call = as(await h.newUser());
    const session = { gameId: game.id, origin: GAME_ORIGIN };
    expect((await call('POST', '/app/sessions', session)).code).toBe('consent_required');
    const order = await app.request('/app/orders', {
      method: 'POST',
      headers: {
        ...{ origin: SERVICE_URL, 'x-user': await h.newUser() },
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify({ gameId: game.id, origin: GAME_ORIGIN, product: 'stage2' }),
    });
    expect(order.status).toBe(403);
    await call('POST', '/app/connections', session);
    const { body: made } = await call('POST', '/app/sessions', session);
    await call('POST', '/app/connections', session);
    const { body: again } = await call('POST', '/app/sessions', session);
    expect(again?.playerId).toBe(made?.playerId);
    const unknown = { ...session, gameId: randomUUID() };
    expect((await call('POST', '/app/connections', unknown)).status).toBe(404);
  });

  test('TC-MEM-03: ゲームが見られるのは、専用の番号とニックネームだけ', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    expect((await inGame(player.token)('GET', '/v1/me')).body).toEqual({
      ...{ id: player.id, name: 'ゆき' },
    });
    for (const path of ['/app/me', '/app/orders', '/app/connections', '/app/coins']) {
      expect((await inGame(player.token)('GET', path)).status).toBe(401);
    }
  });

  test('TC-MEM-04: 連携を外すとトークンがすぐ止まり、つなぎ直すと同じ番号で戻る', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    await h.buy(player, 'stage2');
    const call = as(player.userId);
    expect((await call('GET', '/app/connections')).body).toMatchObject({
      connections: [{ game: { id: game.id, name: 'テストゲーム' } }],
    });
    expect((await call('DELETE', `/app/connections/${game.id}`)).status).toBe(204);
    expect((await call('DELETE', `/app/connections/${game.id}`)).status).toBe(404);
    expect((await inGame(player.token)('GET', '/v1/me/items')).status).toBe(401);
    expect((await inGame(player.token)('POST', '/v1/me/session')).status).toBe(401);
    expect((await call('GET', '/app/connections')).body).toEqual({ connections: [] });
    const back = await h.newPlayer(game.id, player.userId);
    expect(back.id).toBe(player.id);
    expect(await h.quantities(back.id)).toEqual({ stage2: 1 });
  });

  test('TC-MEM-05: 停止した会員は、ログイン中の画面もゲームのトークンも使えない', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    await h.core.setMemberStatus(player.userId, 'suspended');
    expect((await as(player.userId)('GET', '/app/me')).code).toBe('forbidden');
    expect((await inGame(player.token)('GET', '/v1/me/items')).status).toBe(401);
    await expect(h.order(player, 'stage2')).rejects.toMatchObject({ code: 'forbidden' });
    await h.core.setMemberStatus(player.userId, 'active');
    expect((await inGame(player.token)('GET', '/v1/me/items')).status).toBe(200);
  });

  test('TC-MEM-06: 退会すると個人の情報は消え、注文と台帳の合計は変わらない', async () => {
    const { game } = await h.newGame();
    const email = `${randomUUID()}@example.com`;
    const user = await h.newUser({ email });
    const player = await h.newPlayer(game.id, user);
    await h.buyCoins(player, 300);
    const bought = await h.buy(player, 'stage2');
    const open = await h.order(player, 'gacha', { draws: 5 });
    const expiresAt = new Date(Date.now() + 60_000);
    const { users, userAccounts, userSessions, verifications } = schema;
    await h.db.insert(userAccounts).values({ userId: user, provider: 'google', accountId: user });
    await h.db.insert(userSessions).values({ userId: user, token: user, expiresAt });
    const other = `sign-in-otp-x${email}x`;
    await h.db.insert(verifications).values([
      { identifier: `sign-in-otp-${email}`, value: 'x', expiresAt },
      { identifier: other, value: 'x', expiresAt },
    ]);
    const sales = `game:${game.id}:unallocated`;
    const before = await account(sales);
    expect(before).toBe(-300);

    expect((await as(user)('DELETE', '/app/me')).status).toBe(204);
    const [row] = await h.db.select().from(users).where(eq(users.id, user));
    expect(row).toMatchObject({ name: '', email: null, birthDate: null });
    expect(row?.deletedAt).not.toBeNull();
    const byUser = { userId: user };
    expect(await h.db.$count(userAccounts, eq(userAccounts.userId, byUser.userId))).toBe(0);
    expect(await h.db.$count(userSessions, eq(userSessions.userId, byUser.userId))).toBe(0);
    const codes = (address: string) =>
      h.db.$count(verifications, eq(verifications.identifier, address));
    expect([await codes(`sign-in-otp-${email}`), await codes(other)]).toEqual([0, 1]);

    expect(await account(sales)).toBe(before);
    const status = async (id: string) =>
      (await h.db.query.orders.findFirst({ where: eq(schema.orders.id, id) }))?.status;
    expect([await status(bought.id), await status(open.id)]).toEqual(['paid', 'canceled']);
    expect((await as(user)('GET', '/app/me')).status).toBe(401);
    expect((await inGame(player.token)('GET', '/v1/me')).status).toBe(401);
    // 同じアドレスで入り直すと、別の会員になる。
    expect(await h.newUser({ email })).not.toBe(user);
  });

  test('TC-MEM-07: ニックネームは変えられ、見えない文字や長すぎる名前は断る', async () => {
    const call = as(await h.newUser({ name: '' }));
    const { game } = await h.newGame();
    expect((await call('GET', '/app/me')).body).toMatchObject({ name: null });
    const connect = { gameId: game.id, origin: GAME_ORIGIN };
    expect((await call('POST', '/app/connections', connect)).code).toBe('nickname_required');
    expect((await call('PATCH', '/app/me', { name: ' はる🌸 ' })).body).toMatchObject({
      name: 'はる🌸',
    });
    for (const name of ['', '   ', 'a'.repeat(21), 'a\nb', 'a\u202eb', 'a\u200bb', 'a\u0000b']) {
      expect([name, (await call('PATCH', '/app/me', { name })).status]).toEqual([name, 400]);
    }
    expect((await call('PATCH', '/app/me', { email: 'x@example.com' })).status).toBe(400);
  });

  test('TC-MEM-08: ほかのサイトからは、会員の情報を書き換えられない', async () => {
    const user = await h.newUser();
    const fromGame = as(user, { origin: GAME_ORIGIN });
    expect((await fromGame('PATCH', '/app/me', { name: 'x' })).status).toBe(403);
    expect((await fromGame('DELETE', '/app/me')).status).toBe(403);
    expect((await fromGame('POST', '/app/connections', { gameId: user })).status).toBe(403);
    expect((await as(null)('GET', '/app/me')).status).toBe(401);
  });
});

describe('年齢の確認', () => {
  afterEach(() => vi.useRealTimers());

  test('TC-AGE-01: 生年月日を入れるまで買えず、一度入れると本人は変えられない', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id, await h.newUser({ birthDate: null }));
    const required = { code: 'birth_date_required' };
    await expect(h.order(player, 'stage2')).rejects.toMatchObject(required);
    await expect(h.buyCoins(player, 300)).rejects.toMatchObject(required);
    const call = as(player.userId);
    for (const birthDate of ['2999-01-01', '1899-12-31', '2001-02-30', '2000/01/01']) {
      expect((await call('PATCH', '/app/me', { birthDate })).status).toBe(400);
    }
    expect((await call('PATCH', '/app/me', { birthDate: '1990-05-05' })).status).toBe(200);
    expect((await call('PATCH', '/app/me', { birthDate: '1990-05-05' })).status).toBe(200);
    expect((await call('PATCH', '/app/me', { birthDate: '1980-05-05' })).code).toBe('conflict');
    await expect(h.order(player, 'stage2')).resolves.toBeDefined();
  });

  test('TC-AGE-02: 日本の日付で、18歳の誕生日の前日は買えず、当日から買える', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id, await h.newUser({ birthDate: '2010-04-10' }));
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2028-04-09T23:59:59+09:00') });
    await expect(h.order(player, 'stage2')).rejects.toMatchObject({
      ...{ code: 'purchase_not_allowed', message: '購入できるのは18歳からです' },
    });
    vi.setSystemTime(new Date('2028-04-10T00:00:00+09:00'));
    await expect(h.order(player, 'stage2')).resolves.toBeDefined();
  });

  test('TC-AGE-03: 注文を作った後に購入を止められたら、支払いも始められない', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    const order = await h.order(player, 'stage2');
    await h.core.setPurchasesBlocked(player.userId, true);
    const refused = { code: 'purchase_not_allowed' };
    await expect(h.core.startCheckout(player.userId, order.id)).rejects.toMatchObject(refused);
    await expect(h.buyCoins(player, 300)).rejects.toMatchObject(refused);
    // 遊ぶことは止めない。
    expect((await inGame(player.token)('GET', '/v1/me/items')).status).toBe(200);
    await h.core.setPurchasesBlocked(player.userId, false);
    await expect(h.core.startCheckout(player.userId, order.id)).resolves.toBeDefined();
  });

  test('TC-AGE-04: 年齢を確かめない設定にもできる', async () => {
    const open = await temporaryHarness({ minimumAge: null });
    const { game } = await open.newGame();
    const player = await open.newPlayer(game.id, await open.newUser({ birthDate: null }));
    await expect(open.order(player, 'stage2')).resolves.toBeDefined();
  });
});

describe('購入履歴', () => {
  test('TC-HIS-01: 全ゲームの購入が新しい順に並び、他人の分は出ない', async () => {
    const [a, b] = [await h.newGame(), await h.newGame()];
    const user = await h.newUser();
    const first = await h.newPlayer(a.game.id, user);
    await h.buyCoins(first, 300);
    await h.buy(first, 'gacha', { draws: 5 });
    await h.buy(await h.newPlayer(b.game.id, user), 'stage2');
    await h.buy(await h.newPlayer(b.game.id), 'stage2');
    const { body } = await as(user)('GET', '/app/orders');
    expect(body).toMatchObject({
      orders: [
        { name: 'ステージ2', game: { id: b.game.id }, amount: 300, status: 'paid' },
        { name: '武器ガチャ', game: { id: a.game.id }, draws: 5, amount: 50 },
        { name: 'コイン 300枚', game: null, kind: 'coins', coins: 300 },
      ],
      next: null,
    });
  });

  test('TC-HIS-02: 同じ時刻の注文が多くても、続きを抜けも重なりもなく読める', async () => {
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    const { orders, products, productVersions } = schema;
    const [version] = await h.db
      .select({ id: productVersions.id })
      .from(productVersions)
      .innerJoin(products, eq(products.id, productVersions.productId))
      .where(eq(products.gameId, game.id));
    const createdAt = new Date();
    await h.db.insert(orders).values(
      Array.from({ length: 120 }, (_, i) => ({
        ...{ kind: 'product' as const, userId: player.userId, playerId: player.id },
        ...{ productVersionId: version?.id, payWith: 'direct' as const, amount: 300 },
        ...{ currency: 'JPY' as const, idempotencyKey: `history-${i}`, createdAt },
      })),
    );
    const seen: string[] = [];
    let next: string | null | undefined;
    do {
      const page = await h.core.listHistory(player.userId, next ?? undefined);
      seen.push(...page.orders.map((o) => o.id));
      next = page.next;
    } while (next);
    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
  });
});

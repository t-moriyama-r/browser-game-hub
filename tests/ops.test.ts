/** 運営の画面。会員のログインでは入れず、理由のない操作は断り、どの操作も記録に残る。 */
import { randomUUID } from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test } from 'vitest';
import { createOperatorAuth } from '@game-api/auth/operators';
import { schema } from '@game-api/db';
import type { TodoView } from '@game-api/contracts';
import { createHarness, SERVICE_URL } from './support/harness.ts';
import { Passkey } from './support/passkey.ts';
import { createService } from './support/service.ts';

async function office() {
  const h = await createHarness();
  onTestFinished(h.close);
  const service = createService(h);
  const { app, operatorAuth } = service;

  /** 1台の端末からの通信。Cookie を覚える。 */
  function desk(key = new Passkey()) {
    const cookies = new Map<string, string>();
    const call = async (
      method: string,
      path: string,
      body?: unknown,
      origin: string | null = SERVICE_URL,
    ) => {
      const response = await app.request(`${SERVICE_URL}/ops/${path}`, {
        method,
        headers: {
          ...(origin === null ? {} : { origin }),
          'content-type': 'application/json',
          cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      for (const line of response.headers.getSetCookie()) {
        const [name = '', value = ''] = (line.split(';')[0] ?? '').split(/=(.*)/s);
        cookies.set(name, value);
      }
      const text = await response.text();
      return {
        status: response.status,
        body: (text ? JSON.parse(text) : null) as Record<string, unknown>,
        setCookie: response.headers.getSetCookie(),
      };
    };
    const register = async (invite: string, origin = SERVICE_URL) => {
      const { status, body } = await call('POST', 'auth/register/options', { invite });
      if (status !== 200) return { status, body };
      const answer = key.create(body.options as Parameters<Passkey['create']>[0], origin);
      return call('POST', 'auth/register', { invite, response: Passkey.toJSON(answer) });
    };
    const login = async (origin = SERVICE_URL) => {
      const { body } = await call('POST', 'auth/login/options', {});
      const answer = key.get(body.options as Parameters<Passkey['get']>[0], origin);
      return call('POST', 'auth/login', { response: Passkey.toJSON(answer) });
    };
    return { call, cookies, key, register, login };
  }

  const operator = async () => {
    const me = desk();
    expect(await me.register(await operatorAuth.invite({ name: '運営' }))).toMatchObject({
      status: 200,
    });
    return me;
  };
  return { ...h, ...service, desk, operator };
}

const REASON = { reason: '問い合わせがあった' };

describe('運営のログイン', () => {
  test('TC-OPS-01: 招待した端末だけが登録でき、招待は1回で終わり、次からはパスキーで入れる', async () => {
    const { desk, operatorAuth } = await office();
    const invite = await operatorAuth.invite({ name: '運営' });
    const first = desk();
    expect((await first.call('GET', 'api/todos')).status).toBe(401);
    const registered = await first.register(invite);
    expect(registered.status).toBe(200);
    expect(await first.call('GET', 'api/me')).toMatchObject({ body: { name: '運営' } });

    expect((await desk().register(invite)).status).toBe(403);
    expect((await desk().register('made-up')).status).toBe(403);

    // 1つの招待を2台で同時に使っても、登録できるのは1台だけ。
    const shared = await operatorAuth.invite({ name: '同時' });
    const both = await Promise.all([desk().register(shared), desk().register(shared)]);
    expect(both.map(({ status }) => status).sort()).toEqual([200, 403]);
    // 自分の招待で始めて、ほかの人の招待で終えることはできない。
    const [mine, theirs] = [
      await operatorAuth.invite({ name: '自分' }),
      await operatorAuth.invite({ name: 'ほかの人' }),
    ];
    const mixed = desk();
    const { body } = await mixed.call('POST', 'auth/register/options', { invite: mine });
    const answer = mixed.key.create(body.options as Parameters<Passkey['create']>[0], SERVICE_URL);
    const swapped = { invite: theirs, response: Passkey.toJSON(answer) };
    expect((await mixed.call('POST', 'auth/register', swapped)).status).toBe(403);

    const later = desk(first.key);
    const { status, setCookie = [] } = await later.login();
    expect(status).toBe(200);
    const session = setCookie.find((line) => line.startsWith('operator=')) ?? '';
    for (const rule of ['HttpOnly', 'SameSite=Strict', 'Secure', 'Path=/ops']) {
      expect(session).toContain(rule);
    }
    expect((await later.call('GET', 'api/todos')).status).toBe(200);
    await later.call('POST', 'auth/logout', {});
    expect((await later.call('GET', 'api/todos')).status).toBe(401);
    expect((await desk().login()).status).toBe(403);
  });

  test('TC-OPS-02: 別のサイトで作った答え、使い回した答え、本人を確かめていない答えは断る', async () => {
    const { operator, desk, operatorAuth } = await office();
    const { key } = await operator();
    const thief = desk(key);
    expect((await thief.login('https://pay.test.evil.example')).status).toBe(403);

    const { body } = await thief.call('POST', 'auth/login/options', {});
    const options = body.options as Parameters<Passkey['get']>[0];
    const response = Passkey.toJSON(key.get(options, SERVICE_URL));
    const before = new Map(thief.cookies);
    expect((await thief.call('POST', 'auth/login', { response })).status).toBe(200);
    thief.cookies.clear();
    for (const [name, value] of before) thief.cookies.set(name, value);
    expect((await thief.call('POST', 'auth/login', { response })).status).toBe(403);

    // 回数の増えないパスキーでも、同じ答えは2度使えない。
    const synced = new Passkey();
    synced.counting = false;
    const owner = desk(synced);
    await owner.register(await operatorAuth.invite({ name: '同期' }));
    const again = await owner.call('POST', 'auth/login/options', {});
    const kept = new Map(owner.cookies);
    const once = Passkey.toJSON(
      synced.get(again.body.options as Parameters<Passkey['get']>[0], SERVICE_URL),
    );
    expect((await owner.call('POST', 'auth/login', { response: once })).status).toBe(200);
    for (const [name, value] of kept) owner.cookies.set(name, value);
    expect((await owner.call('POST', 'auth/login', { response: once })).status).toBe(403);

    key.verified = false;
    expect((await thief.login()).status).toBe(403);
    key.verified = true;
    // 端末の回数が戻っているのは、パスキーが写されたしるし。
    key.counter = 0;
    expect((await thief.login()).status).toBe(403);
  });

  test('TC-OPS-03: 会員のログインでは入れず、ほかのサイトからは操作できず、外した人はすぐ入れなくなる', async () => {
    const { operator, app, device, codes, operatorAuth } = await office();
    const page = await device().openConsole();
    const email = `${randomUUID()}@example.com`;
    await page.type('email', email);
    await page.press('続ける');
    await page.see(`${email} に6桁の確認コードを送りました`);
    const signedIn = await app.request(`${SERVICE_URL}/auth/sign-in/email-otp`, {
      ...{ method: 'POST', headers: { origin: SERVICE_URL, 'content-type': 'application/json' } },
      body: JSON.stringify({ email, otp: codes.get(email) }),
    });
    const cookie = signedIn.headers
      .getSetCookie()
      .map((line) => line.split(';')[0])
      .join('; ');
    const get = (path: string) => app.request(`${SERVICE_URL}${path}`, { headers: { cookie } });
    expect((await get('/app/me')).status).toBe(200);
    expect((await get('/ops/api/todos')).status).toBe(401);

    const me = await operator();
    for (const origin of ['https://dev.example', null]) {
      const path = `api/orders/${randomUUID()}/refund`;
      expect((await me.call('POST', path, REASON, origin)).status).toBe(403);
      expect((await me.call('POST', 'auth/login/options', {}, origin)).status).toBe(403);
    }
    const { operatorId } = (await operatorAuth.authenticate(
      new Request(SERVICE_URL, {
        headers: { cookie: `operator=${me.cookies.get('operator') ?? ''}` },
      }),
    )) ?? { operatorId: '' };
    await operatorAuth.remove(operatorId, '田中');
    expect((await me.call('GET', 'api/me')).status).toBe(401);
    expect((await me.login()).status).toBe(403);
  });
});

describe('運営の操作', () => {
  test('TC-OPS-04: どの操作も、理由がなければ断られ、すると誰がなぜしたかが残る', async () => {
    const {
      operator,
      newGame,
      newPlayer,
      buy,
      authorize,
      risk,
      db,
      core,
      quantities,
      operatorAuth,
    } = await office();
    const me = await operator();
    const { developer, game } = await newGame();
    const player = await newPlayer(game.id);
    const order = await buy(player, 'stage2');
    const { developerId } = developer;
    await core.flagGame(player.userId, game.id, { reason: 'scam', comment: '' });
    await db
      .update(schema.orders)
      .set({ payoutHold: 'many_sales', payoutHeldAt: new Date() })
      .where(eq(schema.orders.id, order.id));
    const steps: [path: string, extra: Record<string, unknown>, action: string][] = [
      [
        `api/games/${game.id}/flags`,
        { answer: 'fine', until: new Date().toISOString() },
        'game.flags_settled',
      ],
      [`api/games/${game.id}/sales`, { on: false }, 'game.sales_stopped'],
      [`api/games/${game.id}/sales`, { on: true }, 'game.sales_resumed'],
      [`api/developers/${developerId}/limit`, { limit: null }, 'developer.sales_limit_changed'],
      [`api/members/${player.userId}/purchases`, { on: false }, 'member.purchases_blocked'],
      [`api/members/${player.userId}/status`, { on: false }, 'member.status_changed'],
      [`api/members/${player.userId}/email`, {}, 'member.email_viewed'],
      [`api/members/${player.userId}/status`, { on: true }, 'member.status_changed'],
      [
        `api/games/${game.id}/holds`,
        {
          ...{ answer: 'release', stoppedAt: null },
          until: new Date(Date.now() + 60_000).toISOString(),
        },
        'game.payout_released',
      ],
      [`api/orders/${order.id}/refund`, {}, 'order.refund_requested'],
    ];
    const signedIn = new Request(SERVICE_URL, {
      headers: { cookie: `operator=${me.cookies.get('operator') ?? ''}` },
    });
    const actor = `operator:${(await operatorAuth.authenticate(signedIn))?.operatorId ?? ''}`;
    const last = () =>
      db.query.auditLogs.findFirst({
        where: eq(schema.auditLogs.actor, actor),
        orderBy: desc(schema.auditLogs.createdAt),
      });
    for (const [path, extra, action] of steps) {
      for (const reason of [undefined, '', '  ']) {
        expect((await me.call('POST', path, { ...extra, reason })).status).toBe(400);
      }
      expect((await last())?.action).not.toBe(action);
      const done = await me.call('POST', path, { ...extra, ...REASON });
      expect([200, 204]).toContain(done.status);
      expect(await last()).toMatchObject({ action, detail: REASON });
    }
    await expect(core.listAuditLogs(developerId, game.id)).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ actor: 'operator' })]),
    );
    // 運営の中のやり取りは、開発者に見せない。
    const seen = JSON.stringify(await core.listAuditLogs(developerId, game.id));
    expect(seen).not.toContain(REASON.reason);

    const other = await buy(await newPlayer(game.id), 'stage2');
    await authorize(other.id, other.amount, 'JP');
    await risk('payment.disputed', other.id);
    expect(await quantities(player.id)).toEqual({ stage2: 1 });
    const allow = (body: unknown) => me.call('POST', `api/orders/${other.id}/card`, body);
    expect((await allow({ reason: ' ' })).status).toBe(400);
    expect((await allow(REASON)).status).toBe(204);
    expect(await last()).toMatchObject({ action: 'card.allowed', detail: REASON });
  });

  test('TC-OPS-05: 要対応には、人が決めるものだけが出て、片付けると消える', async () => {
    const { operator, newGame, newPlayer, buy, risk, core } = await office();
    const me = await operator();
    const { game } = await newGame({
      products: { cheap: { name: '安い品', price: 300 }, dear: { name: '高い品', price: 3_000 } },
    });
    const cheap = await buy(await newPlayer(game.id), 'cheap');
    const dear = await buy(await newPlayer(game.id), 'dear');
    const todos = async () => {
      const { body } = await me.call('GET', 'api/todos');
      return (body.todos as TodoView[]).filter(
        (todo) =>
          todo.id === game.id ||
          ('orderId' in todo && [cheap.id, dear.id].includes(todo.orderId ?? '')),
      );
    };
    expect(await todos()).toEqual([]);
    await risk('payment.disputed', cheap.id);
    await risk('payment.fraud_warning', dear.id);
    const waiting = await todos();
    expect(waiting).toMatchObject([
      { kind: 'dispute', orderId: cheap.id, amount: 300 },
      { kind: 'payment', orderId: dear.id, amount: 3_000, reason: 'fraud_warning' },
      { kind: 'sales_stopped', id: game.id },
    ]);
    const event = encodeURIComponent(waiting[1]?.id ?? '');
    const review = () => me.call('POST', `api/payments/fake/${event}/reviewed`, REASON);
    expect((await review()).status).toBe(204);
    expect((await review()).status).toBe(404);
    await risk('payment.dispute_won', cheap.id);
    await me.call('POST', `api/games/${game.id}/sales`, { on: true, ...REASON });
    expect(await todos()).toEqual([]);
    expect(await core.findGames(game.id)).toMatchObject([{ salesStoppedReason: null }]);
  });

  test('TC-33-04: 返金が要るかもしれない注文を、画面の操作で確かめたことにできる', async () => {
    const { operator, newGame, newPlayer, order, core, pay } = await office();
    const me = await operator();
    const { game } = await newGame();
    const player = await newPlayer(game.id);
    const { id } = await order(player, 'stage2');
    await core.startCheckout(player.userId, id);
    await core.cancelOrder(player.userId, id);
    await pay(id, 300);
    const todos = async () =>
      ((await me.call('GET', 'api/todos')).body.todos as TodoView[]).filter(
        (todo) => todo.id === id,
      );
    expect(await todos()).toMatchObject([{ kind: 'order', id, reason: 'paid_after_cancel' }]);
    const review = (body: unknown) => me.call('POST', `api/orders/${id}/reviewed`, body);
    expect((await review({ reason: '' })).status).toBe(400);
    expect((await review(REASON)).status).toBe(204);
    expect((await review(REASON)).status).toBe(404);
    expect(await todos()).toEqual([]);
  });

  test('TC-57-07: ほかの方法で返した記録には、返し方のほかに何も書けない', async () => {
    const { operator, newGame, newPlayer, buy, core, refund, risk, db } = await office();
    const me = await operator();
    const { game } = await newGame();
    const { id } = await buy(await newPlayer(game.id), 'stage2');
    await refund(id, 300);
    await risk('payment.refund_failed', id, { amount: 300 });
    const press = (body: unknown) => me.call('POST', `api/orders/${id}/refunded`, body);
    const reason = '普通預金 1234567';
    for (const body of [{}, REASON, { method: reason }, { method: 'other', reason }]) {
      expect((await press(body)).status).toBe(400);
    }
    expect((await core.findOrders(id))[0]).toMatchObject({ status: 'paid' });
    expect((await press({ method: 'other' })).status).toBe(204);
    const kept = await db.query.auditLogs.findMany({ where: eq(schema.auditLogs.subjectId, id) });
    expect(kept.map(({ detail }) => detail)).toEqual([{ amount: 300, method: 'other' }]);
  });

  test('TC-OPS-06: 会員は1人ずつしか探せず、アドレスは隠れ、記号を入れても全部は出ない', async () => {
    const { operator, newGame, newPlayer, buy, db } = await office();
    const me = await operator();
    const { game } = await newGame();
    const player = await newPlayer(game.id);
    const order = await buy(player, 'stage2');
    const user = await db.query.users.findFirst({ where: eq(schema.users.id, player.userId) });
    const email = user?.email ?? '';
    const find = async (place: string, q: string) =>
      (await me.call('GET', `api/${place}?q=${encodeURIComponent(q)}`)).body;
    const masked = `${email.slice(0, 1)}***@example.com`;
    expect(await find('members', email.toUpperCase())).toMatchObject({
      member: { id: player.userId, email: masked },
    });
    expect(await find('members', '@example.com')).toEqual({ member: null });
    expect(await find('members', '')).toEqual({ member: null });
    expect(await find('orders', email)).toMatchObject({ orders: [{ id: order.id }] });
    expect(await find('orders', order.id)).toMatchObject({ orders: [{ id: order.id }] });
    expect(await find('games', '%')).toEqual({ games: [] });
    const opened = await me.call('POST', `api/members/${player.userId}/email`, REASON);
    expect(opened.body).toEqual({ email });
  });
});

test('TC-116-01: 会員の停止は、何が使えなくなるかと販売中のゲームを見てから理由を書き、再開すると戻る', async () => {
  const { operator, operatorAuth, device, newGame, newPlayer, buy, db, core } = await office();
  const { game, developer } = await newGame();
  const player = await newPlayer(game.id);
  await buy(player, 'stage2');
  await db
    .update(schema.developers)
    .set({ userId: player.userId })
    .where(eq(schema.developers.id, developer.developerId));
  const visit = () => core.verifySession(player.token, player.origin);
  await visit();

  const key = new Passkey();
  const page = await device().openOps(
    key,
    `#/invite/${await operatorAuth.invite({ name: '佐藤' })}`,
  );
  await page.press('この端末を登録する');
  await page.see('運営: 佐藤');
  page.document.defaultView?.location.assign(`${SERVICE_URL}/ops#/members/${player.userId}`);
  await page.see('利用中');
  await page.press('会員を停止する');
  const warned = await page.see('買った商品が、すべてのゲームで使えなくなります');
  expect(warned).toContain('ログインできなくなり');
  expect(warned).toContain('新しい購入ができなくなります');
  expect(warned).toContain('販売と振込は止まりません');
  expect(warned).toContain(game.name);
  const send = () => page.document.querySelector<HTMLFormElement>('form.confirm')?.requestSubmit();
  // 理由がなければ、停止しない。
  send();
  await visit();
  await page.type('reason', '不正な支払いの確認');
  send();
  await page.see('停止中');
  await expect(visit()).rejects.toMatchObject({ code: 'unauthorized' });

  // 販売をやめた開発者のゲームは、もう売っていないので出さない。
  await core.setClosed(developer, true);
  expect(await core.findMember(player.userId)).toMatchObject({ sellingGames: [] });
  await core.setClosed(developer, false);

  await page.press('会員を再開する');
  expect(await page.see('元どおり使えます')).not.toContain('すべてのゲームで使えなくなります');
  await page.type('reason', '確認が済んだ');
  send();
  await page.see('利用中');
  await visit();
  const me = await operator();
  const { body } = await me.call('GET', 'api/logs');
  const logs = (body as { logs: { action: string; detail: { reason?: string } }[] }).logs;
  const reasons = logs
    .filter(({ action }) => action === 'member.status_changed')
    .slice(0, 2)
    .map(({ detail }) => detail.reason);
  expect(reasons).toEqual(['確認が済んだ', '不正な支払いの確認']);
});

test('TC-116-02: 運営の人を外すと、パスキーも招待も消え、記録に残る。招待し直せば、また入れる', async () => {
  const { operatorAuth, device, db } = await office();
  const key = new Passkey();
  const enter = async (name: string) => {
    const page = await device().openOps(key, `#/invite/${await operatorAuth.invite({ name })}`);
    await page.press('この端末を登録する');
    await page.see(`運営: ${name}`);
    return page;
  };
  const name = `鈴木${randomUUID()}`;
  const page = await enter(name);
  const [operator] = await operatorAuth.find(name);
  const operatorId = operator?.operatorId ?? '';
  const spare = await operatorAuth.invite({ operatorId });
  await operatorAuth.remove(operatorId, '田中');

  await page.press('会員');
  await page.see('運営のログイン');
  await page.press('パスキーでログイン');
  await page.see('このパスキーは登録されていません');
  for (const table of [schema.operatorPasskeys, schema.operatorTokens])
    expect(await db.$count(table, eq(table.operatorId, operatorId))).toBe(0);
  const invited = await device().openOps(new Passkey(), `#/invite/${spare}`);
  await invited.press('この端末を登録する');
  await invited.see('この招待は使えません');
  const log = await db.query.auditLogs.findFirst({
    where: eq(schema.auditLogs.subjectId, operatorId),
  });
  expect(log).toMatchObject({
    ...{ actor: 'system', action: 'operator.removed', detail: { name, by: '田中' } },
  });
  expect(await operatorAuth.find(name)).toEqual([]);
  await expect(operatorAuth.remove(operatorId, '田中')).rejects.toThrow();
  await enter(name);
});

test('TC-OPS-08: パスキーをやめると、日本語で理由が出て、もう一度押せる', async () => {
  const t = await office();
  const key = new Passkey();
  const page = await t
    .device()
    .openOps(key, `#/invite/${await t.operatorAuth.invite({ name: '佐藤' })}`);
  key.canceled = true;
  await page.press('この端末を登録する');
  await page.see('登録を中止しました。もう一度押すと、続けられます');
  key.canceled = false;
  await page.press('この端末を登録する');
  await page.see('運営: 佐藤');
  await page.press('ログアウト');
  await page.see('運営のログイン');
  key.canceled = true;
  await page.press('パスキーでログイン');
  const shown = await page.see('ログインを中止しました。登録した端末で、もう一度お試しください');
  expect(shown).not.toMatch(/timed out|not allowed/);
});

test('TC-OPS-09: 送れなかったメールは要対応に出て、送り直すか、確かめたことにできる', async () => {
  const { operator, newGame, newPlayer, buy, core, db } = await office();
  const me = await operator();
  const { game } = await newGame();
  const fail = async () => {
    const { userId } = await buyer();
    const [mail] = await db
      .update(schema.mails)
      .set({ status: 'failed', attempts: 5, finishedAt: new Date() })
      .where(eq(schema.mails.userId, userId))
      .returning();
    return { userId, id: mail?.id ?? '' };
  };
  const buyer = async () => {
    const player = await newPlayer(game.id);
    await buy(player, 'stage2');
    return player;
  };
  const [again, seen, gone] = [await fail(), await fail(), await fail()];
  await db
    .update(schema.users)
    .set({ mailBlockedAt: new Date() })
    .where(eq(schema.users.id, gone.userId));
  const ids = [again.id, seen.id, gone.id];
  const waiting = async () =>
    (await core.listTodos()).filter((todo) => todo.kind === 'mail' && ids.includes(todo.id));
  expect(await waiting()).toMatchObject([
    { letter: 'receipt', memberId: again.userId, canRetry: true },
    { canRetry: true },
    { canRetry: false },
  ]);
  const settle = (id: string, action: string) =>
    me.call('POST', `api/mails/${id}/${action}`, REASON);
  expect((await settle(again.id, 'retry')).status).toBe(204);
  expect((await settle(again.id, 'retry')).status).toBe(404);
  expect((await settle(seen.id, 'reviewed')).status).toBe(204);
  expect((await waiting()).map(({ id }) => id)).toEqual([gone.id]);
  const row = await db.query.mails.findFirst({ where: eq(schema.mails.id, again.id) });
  expect(row).toMatchObject({ status: 'waiting', attempts: 0 });
});

test('TC-OPS-10: 上限に負の数を入れると、0以上と伝える', async () => {
  const t = await office();
  const { game } = await t.newGame();
  const key = new Passkey();
  const invite = await t.operatorAuth.invite({ name: '鈴木' });
  const page = await t.device().openOps(key, `#/invite/${invite}`);
  await page.press('この端末を登録する');
  await page.press('ゲーム');
  await page.type('q', game.id);
  await page.press('探す');
  await page.press('上限を変える');
  await page.type('limit', '-1');
  await page.type('reason', '確かめる');
  page.document.querySelector<HTMLFormElement>('form.confirm')?.requestSubmit();
  await page.see('「1か月に売れる上限（円）」には0以上の数を入力してください');
});

test('TC-53-11: 保留の売上が画面に出て、理由を書いて振り込んでよいと決められる', async () => {
  const t = await office();
  const { game } = await t.newGame();
  const { id } = await t.buy(await t.newPlayer(game.id), 'stage2');
  const name = `保留 ${randomUUID()}`;
  await t.db.update(schema.games).set({ name }).where(eq(schema.games.id, game.id));
  const by = { operatorId: randomUUID(), ...REASON };
  await t.core.stopSales(game.id, by);
  await t.core.holdSales();
  const key = new Passkey();
  const invite = await t.operatorAuth.invite({ name: '鈴木' });
  const page = await t.device().openOps(key, `#/invite/${invite}`);
  await page.press('この端末を登録する');
  await page.see(`振込の保留: ${name}`);
  const row = () =>
    [...page.document.querySelectorAll('tbody tr')].find((tr) =>
      tr.textContent.includes(`振込の保留: ${name}`),
    );
  expect(row()?.textContent).toContain('販売を止めたゲームの売上: 1件');
  expect(row()?.textContent).toContain('現在は販売を止めています');
  expect(row()?.textContent).toContain('買った人は1人です');
  expect(row()?.textContent).toContain('￥300');
  [...(row()?.querySelectorAll('button') ?? [])]
    .find((b) => b.textContent === '振り込んでよい')
    ?.click();
  await page.type('reason', '売れ方を確かめた');
  page.document.querySelector<HTMLFormElement>('form.confirm')?.requestSubmit();
  await page.wait(() => expect(row()).toBeUndefined());
  const order = await t.db.query.orders.findFirst({ where: eq(schema.orders.id, id) });
  expect(order?.payoutReleasedAt).not.toBeNull();
  await page.press('操作の記録');
  await page.see('保留の売上を、振り込んでよいと決めた');
});

test('TC-48-12: 注文の一覧に、接続元の国とカードの発行国、引き落とさずにやめたわけが出る', async () => {
  const t = await office();
  const { game } = await t.newGame();
  const player = await t.newPlayer(game.id);
  const order = await t.order(player, 'stage2');
  await t.core.startCheckout(player.userId, order.id);
  await t.authorize(order.id, order.amount, 'FR');
  const invite = await t.operatorAuth.invite({ name: '高橋' });
  const page = await t.device().openOps(new Passkey(), `#/invite/${invite}`);
  await page.press('この端末を登録する');
  await page.press('注文と返金');
  await page.type('q', order.id);
  await page.press('探す');
  await page.wait(() => expect(page.document.querySelectorAll('tbody tr')).toHaveLength(1));
  const shown = await page.see('引き落としなし: 販売していない国のカードだった');
  expect(shown).toContain('接続元: JP、カード: FR');
  expect(shown).not.toContain('全額を返金する');
});

test('TC-140-12: 申し立てで止めたカードを、断られた注文の画面から、また使えるようにできる', async () => {
  const t = await office();
  const { game } = await t.newGame();
  const card = `card-${randomUUID()}`;
  const start = async () => {
    const player = await t.newPlayer(game.id);
    const { id, amount } = await t.order(player, 'stage2');
    await t.core.startCheckout(player.userId, id);
    await t.authorize(id, amount, 'JP', card);
    return id;
  };
  const disputed = await start();
  await t.pay(disputed, 300);
  await t.risk('payment.disputed', disputed, { disputeId: 'd1' });
  const refused = await start();
  const key = new Passkey();
  const invite = await t.operatorAuth.invite({ name: '佐藤' });
  const page = await t.device().openOps(key, `#/invite/${invite}`);
  await page.press('この端末を登録する');
  await page.see('運営: 佐藤');
  await page.press('注文と返金');
  await page.type('q', refused);
  await page.press('探す');
  await page.see('引き落としなし: 申し立てを受けて止めたカードだった');
  await page.press('カードの停止を解除する');
  await page.see(`申し立てのあった注文: ${disputed}`);
  await page.type('reason', '本人の家族のカードと確かめた');
  const form = page.document.querySelector<HTMLFormElement>('form.confirm');
  form?.requestSubmit();
  await page.wait(() =>
    expect(page.document.querySelector('main')?.textContent).not.toContain(
      'カードの停止を解除する',
    ),
  );
  expect(await t.core.findOrders(refused)).toMatchObject([{ cardStoppedBy: null }]);
});

test('TC-57-08: 画面で返し方を選ぶと、ほかの方法で返したと記録され、注文と操作の記録に出る', async () => {
  const t = await office();
  const { game } = await t.newGame();
  const { id } = await t.buy(await t.newPlayer(game.id), 'stage2');
  await t.refund(id, 300);
  await t.risk('payment.refund_failed', id, { amount: 300 });
  const key = new Passkey();
  const device = t.device();
  const invite = await t.operatorAuth.invite({ name: '佐藤' });
  const first = await device.openOps(key, `#/invite/${invite}`);
  await first.press('この端末を登録する');
  await first.see('運営: 佐藤');
  const page = await t.device().openOps(key, `#/orders/${id}`);
  await page.press('パスキーでログイン');
  await page.see('要対応');
  await page.press('注文と返金');
  await page.type('q', id);
  await page.press('探す');
  await page.wait(() => expect(page.document.querySelectorAll('tbody tr')).toHaveLength(1));
  await page.press('ほかの方法で返金したと記録する');
  const form = page.document.querySelector<HTMLFormElement>('form.confirm');
  const method = form?.querySelector('select');
  // 文を書く欄は出さず、返し方を選ぶまでは進めない。
  expect(form?.querySelector('input, textarea')).toBeNull();
  expect(form?.textContent).toContain('口座の番号や名前は、どこにも書かないでください');
  expect(form?.checkValidity()).toBe(false);
  if (method) method.value = 'registered_mail';
  form?.requestSubmit();
  expect(await page.see('返金済み（現金書留）')).not.toContain('ほかの方法で返金したと記録する');
  await page.press('操作の記録');
  expect(await page.see('ほかの方法で返金したと記録した')).toContain('返金方法: 現金書留');
});

test('TC-OPS-07: 画面から、招待、ログイン、返金、振込の承認まで進める', async () => {
  const t = await office();
  const { game, developer } = await t.newGame({
    products: { castle: { name: 'お城', price: 10_000 } },
  });
  // 一覧にはほかのテストの振込も並ぶので、名前で見分ける。
  const seller = `お城の開発者 ${randomUUID()}`;
  await t.db
    .update(schema.developers)
    .set({ name: seller })
    .where(eq(schema.developers.id, developer.developerId));
  const order = await t.buy(await t.newPlayer(game.id), 'castle');
  const sold = await t.buy(await t.newPlayer(game.id), 'castle');
  await t.db
    .update(schema.orders)
    .set({ paidAt: new Date('2026-01-10T03:00:00Z') })
    .where(eq(schema.orders.id, sold.id));
  await t.core.settlePayouts(new Date('2026-02-28T03:00:00Z'));

  const key = new Passkey();
  const device = t.device();
  const invite = await t.operatorAuth.invite({ name: '田中' });
  const first = await device.openOps(key, `#/invite/${invite}`);
  await first.see('パスキーを登録する');
  await first.press('この端末を登録する');
  await first.see('運営: 田中');

  const page = await t.device().openOps(key, `#/orders/${order.id}`);
  await page.press('パスキーでログイン');
  await page.see('要対応');
  await page.press('注文と返金');
  await page.type('q', order.id);
  await page.press('探す');
  await page.see('お城');
  await page.wait(() => expect(page.document.querySelectorAll('tbody tr')).toHaveLength(1));
  await page.press('全額を返金する');
  await page.see('操作の記録に残ります');
  await page.type('reason', '間違えて買ったと連絡があった');
  page.document.querySelector<HTMLFormElement>('form.confirm')?.requestSubmit();
  await page.wait(() => expect(page.document.querySelector('form.confirm')).toBeNull());

  // 頼んだことが見え、もう一度は押せない。
  expect(await page.see('返金の手続き待ち（次の12時12分に、決済会社へ依頼します）')).not.toContain(
    '全額を返金する',
  );

  await page.press('精算と振込');
  await page.see('確認待ち');
  const row = await page.wait(() => {
    const found = [...page.document.querySelectorAll('tr')].find(
      (tr) => tr.textContent.includes(seller) && tr.textContent.includes('確認待ち'),
    );
    if (!found) throw new Error('振込がありません');
    return found;
  });
  expect(row.textContent).toContain('￥8,000');
  row.querySelector('button')?.click();
  await page.type('reason', '金額を確かめた');
  page.document.querySelector<HTMLFormElement>('form.confirm')?.requestSubmit();
  // 別の住所の画面で、見せた額に署名して戻る。
  const approval = await page.toApproval(t.approver);
  expect(await approval.see('￥8,000')).toContain('口座の名義');
  const back = await approval.sign();
  await back.see('毎日12時過ぎに、記録を確認してから振り込みます');
  await back.press('操作の記録');
  const logs = await back.see('振込を承認した');
  expect(logs).toContain('返金を依頼した');
  expect(logs).toContain('運営 田中');
  expect(logs).toContain('金額: ￥10,000 / 理由: 間違えて買ったと連絡があった');
});

describe('申し立ての期限', () => {
  test('TC-39-06: 要対応に期限とすることが出て、過ぎると、結果を待つと分かる', async () => {
    const h = await createHarness();
    onTestFinished(h.close);
    const service = createService(h);
    const { game } = await h.newGame();
    const order = await h.buy(await h.newPlayer(game.id), 'stage2');
    await h.risk('payment.disputed', order.id, { respondBy: new Date(Date.now() + 60 * 60_000) });
    const invite = await service.operatorAuth.invite({ name: '佐藤' });
    const page = await service.device().openOps(new Passkey(), `#/invite/${invite}`);
    await page.press('この端末を登録する');
    expect(await page.see('反論の期限: ')).toContain('決済会社の画面で、証拠を付けて反論');

    await h.db
      .update(schema.providerEvents)
      .set({ respondBy: new Date(Date.now() - 60_000) })
      .where(eq(schema.providerEvents.type, 'payment.disputed'));
    await page.press('操作の記録');
    await page.see('新しい順に200件');
    await page.press('要対応');
    const late = await page.see('は過ぎました。結果を待ちます');
    expect(late).not.toContain('証拠を付けて反論');
  });
});

test('TC-142-05: ゲームの一覧に、同じ口座の開発者の名前が出る', async () => {
  const t = await office();
  const [first, second] = [await t.newGame(), await t.newGame()];
  const fingerprint = `bank-${randomUUID()}`;
  for (const { developer } of [first, second]) {
    t.payoutProvider.banks.set(`acct_${developer.developerId}`, {
      ...{ id: `ba_${developer.developerId}`, holder: null, label: '', last4: '', fingerprint },
    });
    await t.payoutAccountEvent(developer.developerId, 'ready');
  }
  const { developers } = schema;
  await t.db
    .update(developers)
    .set({ name: 'もう1つの名前' })
    .where(eq(developers.id, second.developer.developerId));
  const invite = await t.operatorAuth.invite({ name: '鈴木' });
  const page = await t.device().openOps(new Passkey(), `#/invite/${invite}`);
  await page.press('この端末を登録する');
  await page.press('ゲーム');
  await page.type('q', first.game.id);
  await page.press('探す');
  await page.see('今月、同じ口座を使った開発者: もう1つの名前');
});

test('TC-146-02: 運営のログインも接続元ごとに数えて止める。控えから、接続元は分からない', async () => {
  const { db } = await createHarness();
  const ip = `203.0.113.9 ${randomUUID()}`;
  /** 鍵を決めて times 回呼び、返事の番号と、増えた控えを返す。 */
  const knock = async (secret: string, times: number) => {
    const auth = createOperatorAuth({
      ...{ db, serviceOrigin: SERVICE_URL, serviceName: '見本' },
      visitor: { clientIp: () => ip, secret },
    });
    const keys = async () => (await db.query.rateLimits.findMany()).map(({ key }) => key);
    const before = await keys();
    const request = { method: 'POST', headers: { origin: SERVICE_URL }, body: '{}' };
    const statuses: number[] = [];
    for (let i = 0; i < times; i += 1) {
      const response = await auth.handle(new Request(`${SERVICE_URL}/ops/auth/login`, request));
      statuses.push(response.status);
    }
    return { statuses, added: (await keys()).filter((key) => !before.includes(key)) };
  };
  const { statuses, added } = await knock('x'.repeat(32), 31);
  expect(statuses.slice(0, 30)).not.toContain(429);
  expect(statuses.at(-1)).toBe(429);
  expect(added).toHaveLength(1);
  expect(added[0]).not.toContain(ip);
  // 鍵が違えば、控えも変わる。鍵を知らなければ、住所を総当たりしても突き合わせられない。
  expect((await knock('y'.repeat(32), 1)).added).toHaveLength(1);
});

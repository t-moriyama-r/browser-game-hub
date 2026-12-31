/** 記録に、会員のアドレスや生年月日を残さない。 */
import { inspect } from 'node:util';
import { eq } from 'drizzle-orm';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { createApp } from '@game-api/api';
import { createMemberAuth } from '@game-api/auth';
import { Hono } from 'hono';
import { answerErrors } from '@game-api/api';
import { ServiceError } from '@game-api/core';
import { connect, schema, withoutValues } from '@game-api/db';
import { randomUUID } from 'node:crypto';
import { SERVICE_URL, temporaryHarness, useHarness } from './support/harness.ts';

const h = await useHarness();
const { users } = schema;
const BIRTH = '1991-02-03';
const EMAIL = 'private-person@example.com';

/** 記録に出る形(入れ子の中身も含む)にして、値がどこにもないことを見る。 */
const written = (calls: unknown[][]) =>
  calls
    .flat()
    .flatMap((value) => {
      const all: string[] = [];
      for (
        let at: unknown = value;
        at !== undefined;
        at = at instanceof Error ? at.cause : undefined
      ) {
        all.push(
          at instanceof Error
            ? `${at.message} ${at.stack ?? ''} ${JSON.stringify({ ...at })}`
            : JSON.stringify(at),
        );
      }
      return all;
    })
    .join('\n');

const failed = async (work: PromiseLike<unknown>) => {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error('失敗しませんでした');
};

afterEach(() => void vi.restoreAllMocks());

test('TC-34-01: 保存に失敗した誤りから値を外し、何が失敗したかは残す', async () => {
  const id = await h.newUser({ email: EMAIL });
  const taken = await failed(h.db.insert(users).values({ email: EMAIL, birthDate: BIRTH }));
  const broken = await failed(h.db.select().from(users).where(eq(users.id, EMAIL)));
  const empty = await failed(h.db.execute('update users set created_at = null'));
  expect((withoutValues(empty) as Error).message).toMatch(/update 23502 users created_at/);
  // 直す前の誤りには、値が入っている。これがなければ、下の確かめに意味がない。
  expect(written([[taken]])).toContain(EMAIL);
  expect(written([[taken]])).toContain(BIRTH);
  expect(written([[broken]])).toContain(EMAIL);

  const [first, second] = [
    withoutValues(taken),
    withoutValues(new Error('包む', { cause: broken })),
  ];
  const text = written([[first, second]]);
  for (const value of [EMAIL, BIRTH, id]) expect(text).not.toContain(value);
  // 重なりの誤り(23505)と、表と決まりの名前。
  expect((first as Error).message).toMatch(/insert 23505 users users_\w+/);
  expect((second as Error).message).toMatch(/select 22P02/);
  expect((first as Error).stack).toContain('logs.test.ts');
});

test('TC-9-23: まとめて投げられた誤りも、1つずつ値を外す', async () => {
  await h.newUser({ email: `many-${EMAIL}` });
  const taken = await failed(
    h.db.insert(users).values({ email: `many-${EMAIL}`, birthDate: BIRTH }),
  );
  const many = new AggregateError([taken, new Error('ほか')], 'まとめ');
  const safe = withoutValues(new Error('包む', { cause: many })) as Error;
  const inner = (safe.cause as AggregateError).errors as Error[];
  expect([safe.message, (safe.cause as Error).message]).toEqual(['包む', 'まとめ']);
  expect(inner.map(({ message }) => message)).toEqual([
    expect.stringMatching(/insert 23505 users/),
    'ほか',
  ]);
  const text = inspect(safe, { depth: 10 });
  for (const value of [EMAIL, BIRTH]) {
    expect(inspect(many, { depth: 10 })).toContain(value);
    expect(text).not.toContain(value);
  }
  expect((withoutValues(many) as AggregateError).errors).toHaveLength(2);
  // 輪になっていても、終わる。
  many.errors.push(many);
  many.cause = new Error('戻る', { cause: many });
  expect(inspect(withoutValues(many), { depth: 20 })).not.toContain(EMAIL);
});

test('TC-34-05: 値の中に、呼び出した場所に似た行があっても、残さない', async () => {
  const email = `a\n    at 秘密の値 ${EMAIL}`;
  await h.newUser({ email });
  const taken = await failed(h.db.insert(users).values({ email }));
  expect(written([[taken]])).toContain('at 秘密の値');
  const text = written([[withoutValues(taken)]]);
  expect(text).not.toContain('秘密の値');
  expect(text).toContain('logs.test.ts');
});

test('TC-34-02: データベースと関係のない誤りは、そのまま残す', () => {
  const error = new Error('別の誤り', { cause: new Error('もと') });
  expect(withoutValues(error)).toBe(error);
  expect(withoutValues('ふつうの文')).toBe('ふつうの文');
  expect(withoutValues(null)).toBe(null);
  const loop = new Error('輪');
  loop.cause = loop;
  expect(withoutValues(loop)).toBe(loop);
});

test('TC-34-03: API の保存が失敗しても、記録に生年月日が出ない', async () => {
  const t = await temporaryHarness({});
  const id = await t.newUser({ birthDate: null });
  const onError = vi.fn();
  const app = createApp({
    countryOf: () => 'JP',
    ...{ core: t.core, serviceOrigin: SERVICE_URL, onError },
    auth: { authenticate: () => id },
  });
  // ほかのテストの会員には触れずに、これから入れる分だけを断らせる。
  await t.ownerDb.execute(
    'alter table users add constraint no_more check (birth_date is null) not valid',
  );
  onTestFinished(async () => {
    await t.ownerDb.execute('alter table users drop constraint no_more');
  });
  const response = await app.request(`${SERVICE_URL}/app/me`, {
    method: 'PATCH',
    headers: { origin: SERVICE_URL, 'content-type': 'application/json' },
    body: JSON.stringify({ birthDate: BIRTH }),
  });
  expect(response.status).toBe(500);
  expect(onError).toHaveBeenCalledOnce();
  expect(written(onError.mock.calls)).toContain('23514 users no_more');
  expect(written(onError.mock.calls)).not.toContain(BIRTH);
});

test('TC-43-06: 途中で失敗しても、ログインの Cookie とゲームのトークンが、記録に出ない', async () => {
  const outputs = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log')];
  for (const output of outputs) output.mockImplementation(() => undefined);
  const onError = vi.fn();
  // 認証も処理も、受け取ったものを抱えたまま失敗する。
  const fail = () => Promise.reject(new Error('失敗した'));
  const app = createApp({
    countryOf: () => 'JP',
    core: new Proxy(h.core, { get: () => fail }),
    ...{ serviceOrigin: SERVICE_URL, onError, auth: { authenticate: fail } },
  });
  const secrets = { cookie: 'session=himitsu-cookie', authorization: 'Bearer himitsu-token' };
  for (const path of ['/app/me', `/v1/orders/${randomUUID()}`]) {
    const headers = { ...secrets, origin: SERVICE_URL };
    const response = await app.request(`${SERVICE_URL}${path}?token=himitsu-query`, { headers });
    expect([path, response.status]).toEqual([path, 500]);
    expect(await response.text()).not.toContain('himitsu');
  }
  expect(onError).toHaveBeenCalledTimes(2);
  const text = written([
    ...onError.mock.calls,
    ...outputs.flatMap((o) => o.mock.calls),
  ] as unknown[][]);
  expect(text).toContain('失敗した');
  expect(text).not.toContain('himitsu');
});

test('TC-34-04: ログインの途中で失敗しても、記録にアドレスが出ない', async () => {
  // どこにもつながらないデータベース。
  const { db, close } = connect('postgres://nobody@127.0.0.1:1/none');
  onTestFinished(close);
  const outputs = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log')];
  for (const output of outputs) output.mockImplementation(() => undefined);
  const onError = vi.fn();
  const auth = createMemberAuth({
    onLeave: undefined,
    onNewDevice: () => Promise.resolve(),
    onLinked: () => Promise.resolve(),
    ...{ db, serviceOrigin: SERVICE_URL, secret: 'test-only-secret-test-only-secret' },
    ...{ sendCode: () => Promise.resolve(), onError, termsVersion: 'x' },
  });
  const request = new Request(`${SERVICE_URL}/auth/email-otp/send-verification-otp`, {
    method: 'POST',
    headers: { origin: SERVICE_URL, 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, type: 'sign-in' }),
  });
  const app = createApp({
    countryOf: () => 'JP',
    core: h.core,
    serviceOrigin: SERVICE_URL,
    auth,
    onError,
  });
  const response = await app.request(request);
  expect(response.status).toBe(500);
  expect(onError).toHaveBeenCalled();
  const text = written([
    ...onError.mock.calls,
    ...outputs.flatMap((o) => o.mock.calls),
  ] as unknown[][]);
  expect(text).toContain('データベースの処理に失敗しました');
  expect(text).not.toContain(EMAIL);
});

test('TC-68-11: 運営に伝える失敗の、元のわけは、サーバーの記録にだけ残る', async () => {
  const app = new Hono();
  const logged: unknown[] = [];
  answerErrors(app, (error) => void logged.push(error));
  const causes = [new Error('down 1'), new Error('down 2')];
  app.get('/', () => {
    throw new ServiceError(
      'conflict',
      { ja: '頼めませんでした', en: 'Could not be requested' },
      undefined,
      causes,
    );
  });
  const response = await app.request('/');
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: { code: 'conflict', message: '頼めませんでした' },
  });
  expect(logged.map((error) => (error as Error).message)).toEqual(['down 1', 'down 2']);
});

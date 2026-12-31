import { randomInt, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import type { MeView } from '@game-api/contracts';
import { schema } from '@game-api/db';
import { rounds } from '@game-api/server';
import { useHarness } from './support/harness.ts';
import { signInService } from './support/sign-in.ts';

const h = await useHarness();
const { userAccounts, users, userSessions } = schema;
const newEmail = () => `${randomUUID()}@example.com`;
const lineOf = () => ({ id: `U${randomUUID().replaceAll('-', '')}` });
const userOf = (email: string) => h.db.query.users.findFirst({ where: eq(users.email, email) });
const wrong = (code: string) => (code === '000000' ? '111111' : '000000');
const sessionsOf = (userId: string) =>
  h.db.select().from(userSessions).where(eq(userSessions.userId, userId));

describe('ログインを書いたあとの見直し', () => {
  const GATE = 420_042;
  beforeAll(async () => {
    await h.ownerDb.execute(`create function wait_at_gate() returns trigger language plpgsql as $$
      begin perform pg_advisory_xact_lock_shared(420042); return new; end $$`);
    await h.ownerDb.execute(
      'create trigger gate before insert on user_sessions for each row execute function wait_at_gate()',
    );
    await h.ownerDb.execute(
      'create trigger gate before insert on user_accounts for each row execute function wait_at_gate()',
    );
  });
  afterAll(async () => {
    await h.ownerDb.execute('drop trigger gate on user_sessions');
    await h.ownerDb.execute('drop trigger gate on user_accounts');
    await h.ownerDb.execute('drop function wait_at_gate()');
  });

  /** つながりかログインを書く直前で止めておき、その間に meanwhile を済ませる。 */
  async function during<T>(login: () => Promise<T>, meanwhile: () => Promise<void>): Promise<T> {
    const started = await h.ownerDb.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${GATE})`);
      const work = login();
      await vi.waitFor(async () => {
        const { rows } = await h.ownerDb.execute(
          sql`select 1 from pg_locks where locktype = 'advisory' and objid = ${GATE} and not granted`,
        );
        expect(rows).toHaveLength(1);
      });
      await meanwhile();
      return { work };
    });
    return started.work;
  }

  const changes = {
    すべての端末でログアウト: (id: string) => h.core.signOutEverywhere(id),
    退会: (id: string) => h.core.deleteMe(id),
    停止: (id: string) =>
      h.core.setMemberStatus(id, 'suspended', { operatorId: randomUUID(), reason: '試験' }),
  };

  test('TC-200-01: 止める、退会する、すべての端末でログアウトするのと重なったログインは、残さない', async () => {
    for (const change of Object.values(changes)) {
      const { browser, sent } = signInService(h);
      const [first, email, person] = [browser(), newEmail(), lineOf()];
      await first.come('line', person);
      await first.post('link/code', { email });
      await first.post('link', { otp: sent.at(-1)?.code });
      const id = (await userOf(email))?.id ?? '';
      const late = browser();
      const { response } = await during(
        () => late.come('line', person),
        () => change(id),
      );
      expect(response.headers.getSetCookie().join()).not.toMatch(/session_token=[^;]/);
      expect(await late.me()).toBeNull();
      expect(await sessionsOf(id)).toEqual([]);
    }
  });

  test('TC-208-18: ログイン方法を外すのと重なったログインは、残した方法のものも含めて、残さない', async () => {
    const { browser, sent } = signInService(h);
    const [mine, email] = [browser(), newEmail()];
    const people = { line: lineOf(), github: { id: String(randomInt(1, 1_000_000_000)) } };
    for (const provider of ['line', 'github'] as const) {
      await mine.come(provider, people[provider]);
      await mine.post('link/code', { email });
      await mine.post('link', { otp: sent.at(-1)?.code });
    }
    const id = (await userOf(email))?.id ?? '';
    const unlink = async () => {
      const { linked } = (await (await mine.request('GET', '/app/me')).json()) as MeView;
      await mine.request('POST', '/app/me/unlink/code');
      const body = { link: linked[0]?.id, code: sent.at(-1)?.code };
      expect((await mine.request('POST', '/app/me/unlink', body)).status).toBe(204);
    };
    for (const provider of ['line', 'github'] as const) {
      const late = browser();
      await during(() => late.come(provider, people[provider]), unlink);
      expect(await late.me()).toBeNull();
      expect(await mine.me()).toMatchObject({ email });
      expect(await sessionsOf(id)).toHaveLength(1);
    }
  });

  test('TC-200-02: 確認コードでのログインも、同じように見直す', async () => {
    for (const change of Object.values(changes)) {
      const { browser, sent } = signInService(h);
      const email = newEmail();
      await browser().login(email);
      const id = (await userOf(email))?.id ?? '';
      const late = browser();
      await late.post('email-otp/send-verification-otp', { email, type: 'sign-in' });
      const response = await during(
        () => late.post('sign-in/email-otp', { email, otp: sent.at(-1)?.code }),
        () => change(id),
      );
      expect(response.ok).toBe(false);
      expect(await late.me()).toBeNull();
      expect(await sessionsOf(id)).toEqual([]);
    }
  });

  test('TC-200-03: SSO のつながりも見直す', async () => {
    const { browser, sent } = signInService(h);
    const [first, email, person] = [browser(), newEmail(), lineOf()];
    await first.come('line', person);
    await first.post('link/code', { email });
    await first.post('link', { otp: sent.at(-1)?.code });
    const id = (await userOf(email))?.id ?? '';
    const before = (await sessionsOf(id)).length;
    const late = browser();
    await during(
      () => late.come('line', person),
      async () => {
        await h.db.delete(userAccounts).where(eq(userAccounts.userId, id));
      },
    );
    expect(await late.me()).toBeNull();
    expect(await sessionsOf(id)).toHaveLength(before);
  });

  test('TC-200-11: 本人だと確かめてからログインを書くまでの、どこで重なっても見直す', async () => {
    const { browser, sent } = signInService(h);
    const email = `${randomUUID()}@gmail.com`;
    const [first, line] = [browser(), lineOf()];
    await first.come('line', line);
    await first.post('link/code', { email });
    await first.post('link', { otp: sent.at(-1)?.code });
    const id = (await userOf(email))?.id ?? '';
    /** ログインを書く前に会員を調べる、そのすぐ前に済ませる。 */
    const justBefore = () => {
      const find = h.db.query.users.findFirst.bind(h.db.query.users);
      const spy = vi.spyOn(h.db.query.users, 'findFirst');
      spy.mockImplementationOnce(((query: Parameters<typeof find>[0]) =>
        h.core.signOutEverywhere(id).then(() => find(query))) as never);
      return spy;
    };
    const person = { sub: randomUUID(), email, email_verified: true };
    const byCode = browser();
    await byCode.post('email-otp/send-verification-otp', { email, type: 'sign-in' });
    const otp = sent.at(-1)?.code;
    for (const [late, enter] of [
      [byCode, (b) => b.post('sign-in/email-otp', { email, otp })],
      [browser(), (b) => b.come('line', line)],
    ] as [typeof byCode, (b: typeof byCode) => Promise<unknown>][]) {
      const spy = justBefore();
      await enter(late);
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
      expect(await late.me()).toBeNull();
      expect(await sessionsOf(id)).toEqual([]);
    }
    // 初めての Google は、つながりを書く前に重なる。
    const late = browser();
    await during(
      () => late.come('google', person),
      () => h.core.signOutEverywhere(id),
    );
    expect(await late.me()).toBeNull();
    expect(await sessionsOf(id)).toEqual([]);
    // 重ならなければ、「すべての端末でログアウト」のあとでも入れる。
    const other = browser();
    await other.come('google', { ...person });
    expect(await other.me()).toMatchObject({ email });
  });

  test('TC-200-10: 退会と重なっても、会員のいないつながりは残さない', async () => {
    const { browser } = signInService(h);
    const email = `${randomUUID()}@gmail.com`;
    await browser().login(email);
    const id = (await userOf(email))?.id ?? '';
    const late = browser();
    const person = { sub: randomUUID(), email, email_verified: true };
    await during(
      () => late.come('google', person),
      () => h.core.deleteMe(id),
    );
    expect(await late.me()).toBeNull();
    const again = browser();
    await again.come('google', person);
    expect(await again.me()).toMatchObject({ email });
  });
});

describe('確認コードの控え', () => {
  afterEach(() => void vi.useRealTimers());

  const ask = (b: ReturnType<ReturnType<typeof signInService>['browser']>, email: string) =>
    b.post('email-otp/send-verification-otp', { email, type: 'sign-in' });

  test('TC-200-04: 控えは、頼んだブラウザごとに分かれている', async () => {
    const { browser, sent } = signInService(h);
    const [mine, other, email] = [browser(), browser(), newEmail()];
    await ask(mine, email);
    const code = sent.at(-1)?.code ?? '';
    for (let i = 0; i < 3; i += 1)
      await other.post('sign-in/email-otp', { email, otp: wrong(code) });
    await ask(other, email);
    const otp = sent.at(-1)?.code ?? '';
    for (let i = 0; i < 3; i += 1)
      await other.post('sign-in/email-otp', { email, otp: wrong(otp) });
    expect((await mine.post('sign-in/email-otp', { email, otp: code })).status).toBe(200);
    expect(await mine.me()).toMatchObject({ email });
  });

  test('TC-200-05: 番号は、頼んだブラウザだけで使える', async () => {
    const { browser, sent } = signInService(h);
    const [mine, other, email] = [browser(), browser(), newEmail()];
    await ask(mine, email);
    const { code } = sent.at(-1) ?? {};
    expect((await other.post('sign-in/email-otp', { email, otp: code })).ok).toBe(false);
    await ask(other, newEmail());
    expect((await other.post('sign-in/email-otp', { email, otp: code })).ok).toBe(false);
    expect(await other.me()).toBeNull();
  });

  test('TC-200-09: 送り直した番号も、そこから5分使える', async () => {
    const { browser, sent } = signInService(h);
    const start = Date.now();
    const [first, email, person] = [browser(), newEmail(), lineOf()];
    await first.come('line', person);
    const second = browser();
    const later = (minutes: number) =>
      vi.useFakeTimers({ toFake: ['Date'], now: start + minutes * 60_000 });
    await first.post('link/code', { email });
    await ask(second, email);
    later(9);
    const again = await ask(second, email);
    expect(again.headers.getSetCookie().join()).toMatch(/login=.+Max-Age=600/);
    const code = sent.at(-1)?.code;
    expect((await first.post('link/code', { email })).ok).toBe(true);
    const linkCode = sent.at(-1)?.code;
    later(13);
    expect((await second.post('sign-in/email-otp', { email, otp: code })).status).toBe(200);
    expect((await first.post('link', { otp: linkCode })).status).toBe(200);
  });

  test('TC-200-12: SSO の途中の控えは、送り直しを続けても、戻ってから25分で終わる', async () => {
    const { browser, reasonOf } = signInService(h);
    const b = browser();
    await b.come('line', lineOf());
    const start = Date.now();
    for (const [minutes, answer] of [
      [9, [200, undefined]],
      [18, [200, undefined]],
      [24, [200, undefined]],
      [26, [410, 'LINK_EXPIRED']],
    ] as const) {
      vi.useFakeTimers({ toFake: ['Date'], now: start + minutes * 60_000 });
      expect(await reasonOf(await b.post('link/code', { email: newEmail() }))).toEqual(answer);
    }
  });

  test('TC-200-06: 入ったことのあるブラウザの本人には、1日10通を別に取っておく', async () => {
    const { browser, sent } = signInService(h);
    const [mine, stranger, email] = [browser(), browser(), newEmail()];
    await mine.login(email);
    await mine.request('POST', '/auth/sign-out', {});
    while ((await ask(stranger, email)).ok);
    // ほかの会員で入ったことがあるだけのブラウザは、使えない。
    const near = browser();
    await near.login(newEmail());
    expect((await ask(near, email)).status).toBe(429);
    const count = sent.length;
    expect((await mine.login(email)).status).toBe(200);
    expect(await mine.me()).toMatchObject({ email });
    for (let i = 0; i < 12; i += 1) await ask(mine, email);
    // 入り直しに使った1通のあと、10通を新しく取っておく。
    expect(sent.length - count).toBe(1 + 10);
  });

  test('TC-200-07: 「すべての端末でログアウト」を押したブラウザは、覚えたままにする。ほかのブラウザは忘れる', async () => {
    const { browser, told } = signInService(h);
    const [mine, old, email] = [browser(), browser(), newEmail()];
    await mine.login(email);
    await old.login(email);
    told.length = 0;
    expect((await mine.request('POST', '/app/me/sign-out-everywhere', {})).status).toBe(204);
    expect(await mine.me()).toBeNull();
    await mine.login(email);
    expect(told).toEqual([]);
    await old.login(email);
    expect(told).toEqual([(await userOf(email))?.id]);
  });

  test('TC-200-08: 期限の過ぎた控えは、1時間ごとの片付けで消える', async () => {
    const { browser } = signInService(h);
    const { verifications } = schema;
    const [old, fresh] = [newEmail(), newEmail()];
    await ask(browser(), old);
    await h.db.update(verifications).set({ expiresAt: new Date(Date.now() - 1_000) });
    await ask(browser(), fresh);
    await rounds({ core: h.core, db: h.db, revoker: undefined })
      .find(({ name }) => name === 'limits')
      ?.run({ signal: new AbortController().signal, onStep: () => undefined });
    const kept = JSON.stringify(await h.db.select().from(verifications));
    expect(kept).toContain(fresh);
    expect(kept).not.toContain(old);
  });
});

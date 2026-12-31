/** 退会の前に、つないだ SSO で確かめる。LINE では、連携も解除する。 */
import { randomInt, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { SignInProvider } from '@game-api/contracts';
import { schema } from '@game-api/db';
import { rounds } from '@game-api/server';
import { createService } from './support/service.ts';
import { useHarness } from './support/harness.ts';
import { signInService } from './support/sign-in.ts';
import { lineAnswers, lineDesk, type Person } from './support/sso.ts';

const h = await useHarness();
const { lineRevocations, userAccounts, users, userSessions, verifications } = schema;
const DAY = 24 * 60 * 60_000;
const lineOf = (): Person => ({ id: `U${randomUUID().replaceAll('-', '')}` });
const githubOf = (): Person => ({ id: String(randomInt(1, 1_000_000_000)) });
const find = (id: string) => h.db.query.users.findFirst({ where: eq(users.id, id) });
const waiting = () => h.db.select().from(lineRevocations);

beforeEach(async () => {
  lineDesk.reset();
  await h.db.delete(lineRevocations);
  await h.db.delete(verifications);
});
afterEach(() => void vi.useRealTimers());

/** SSO をつないだ会員。days は、つないでからの日数。 */
async function setup(provider: SignInProvider = 'line', days = 8) {
  const s = signInService(h);
  const email = `${randomUUID()}@example.com`;
  const mine = s.browser();
  await mine.login(email);
  const id = (await h.db.query.users.findFirst({ where: eq(users.email, email) }))?.id ?? '';
  const person = provider === 'github' ? githubOf() : lineOf();
  const link = (userId: string, { id: accountId }: Person, age = days) =>
    h.db.insert(userAccounts).values({
      ...{ userId, provider, accountId },
      createdAt: new Date(Date.now() - age * DAY),
    });
  await link(id, person);
  type Browser = typeof mine;
  const start = async (b: Browser = mine) => {
    const response = await b.request('POST', '/app/me/leave/sso', { provider });
    return ((await response.json()) as { url: string }).url;
  };
  const isHere = async () => (await find(id))?.deletedAt === null;
  const members = () => h.db.$count(users);
  return { ...s, email, id, mine, person, link, start, isHere, members };
}

describe('つないだ SSO で確かめて退会する', () => {
  test('TC-204-01: つないで7日たった LINE で入り直すと、退会が終わり、LINE の権限も取り消す', async () => {
    const t = await setup();
    expect(await (await t.mine.request('GET', '/app/me')).json()).toMatchObject({
      linked: [{ provider: 'line', isSettled: true }],
    });
    const url = await t.start();
    // 前に同意していれば、LINE の画面は出ない。
    expect(new URL(url).searchParams.has('prompt')).toBe(false);
    const { to, response } = await t.mine.back('line', url, t.person);
    expect(to).toBe('/account#leave=done:line');
    expect(response.headers.getSetCookie().join()).not.toMatch(/session_token=[^;]/);
    expect(await t.isHere()).toBe(false);
    expect(await t.mine.me()).toBeNull();
    expect(lineDesk.revoked).toEqual(['secret-access']);
    expect(await waiting()).toEqual([]);
  });

  test('TC-204-02: GitHub と Google でも確かめられる。取り消しは頼まない', async () => {
    const t = await setup('github');
    expect((await t.mine.back('github', await t.start(), t.person)).to).toBe(
      '/account#leave=done:github',
    );
    expect(await t.isHere()).toBe(false);

    const g = await setup('google');
    const person = { sub: g.person.id, email: g.email, email_verified: true };
    expect((await g.mine.back('google', await g.start(), person)).to).toBe(
      '/account#leave=done:google',
    );
    expect(await g.isHere()).toBe(false);
    expect(lineDesk.revoked).toEqual([]);
  });

  test('TC-204-03: つないで7日たっていない SSO では、退会しない', async () => {
    const t = await setup('line', 6.9);
    expect(await (await t.mine.request('GET', '/app/me')).json()).toMatchObject({
      linked: [{ isSettled: false }],
    });
    const { to } = await t.mine.back('line', await t.start(), t.person);
    expect(to).toBe('/account#leave=recent:line');
    expect(await t.isHere()).toBe(true);
    expect(lineDesk.revoked).toEqual([]);
  });

  test('TC-204-04: 違う LINE では退会せず、ログインも会員登録もさせない。だれにもつながっていなければ、その権限は取り消す', async () => {
    const t = await setup();
    const family = lineOf();
    const other = await h.newUser();
    await t.link(other, family);
    const members = await t.members();
    const sessions = await h.db.$count(userSessions);
    expect((await t.mine.back('line', await t.start(), family)).to).toBe(
      '/account#leave=other:line',
    );
    expect(lineDesk.revoked).toEqual([]);
    expect((await t.mine.back('line', await t.start(), lineOf())).to).toBe(
      '/account#leave=other:line',
    );
    expect(lineDesk.revoked).toHaveLength(1);
    expect(await t.isHere()).toBe(true);
    expect((await find(other))?.deletedAt).toBeNull();
    expect(await t.mine.me()).toMatchObject({ email: t.email });
    expect([await t.members(), await h.db.$count(userSessions)]).toEqual([members, sessions]);
  });

  test('TC-204-05: やめたとき、10分過ぎたとき、2回目、ほかのブラウザ、書き換えた印では、退会しない', async () => {
    const t = await setup();
    const { mine, person } = t;
    const stopped = await t.start();
    expect((await mine.back('line', stopped, null)).to).toBe('/account#leave=stopped:line');
    expect((await mine.back('line', stopped, person)).to).toBe('/account#leave=expired');

    const forged = await t.start();
    expect((await mine.back('line', forged, person, 'x')).to).toBe('/account#leave=expired');

    // 同じ会員でも、頼んだログインでなければ通さない。
    const url = await t.start();
    const other = t.browser();
    await other.login(t.email);
    expect((await other.back('line', url, person)).to).toBe('/account#leave=expired');
    for (const [name, value] of mine.cookies) {
      if (name.endsWith('trip')) other.cookies.set(name, value);
    }
    expect((await other.back('line', url, person)).to).toBe('/account#leave=expired:line');

    const late = await t.start();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11 * 60_000 });
    expect((await mine.back('line', late, person)).to).toBe('/account#leave=expired');
    vi.useRealTimers();
    expect(await t.isHere()).toBe(true);
    expect(lineDesk.revoked).toEqual([]);
  });

  test('TC-204-06: 戻る途中で、つながりが外れるかログアウトが済んだら、退会しない', async () => {
    for (const change of ['unlink', 'signOut'] as const) {
      const t = await setup();
      const url = await t.start();
      const { work } = await h.ownerDb.transaction(async (tx) => {
        await tx.select().from(users).where(eq(users.id, t.id)).for('update');
        const work = t.mine.back('line', url, t.person);
        await vi.waitFor(
          async () => {
            const { rows } = await h.ownerDb.execute(
              sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`,
            );
            expect(rows).not.toHaveLength(0);
          },
          { timeout: 10_000 },
        );
        if (change === 'unlink') await tx.delete(userAccounts).where(eq(userAccounts.userId, t.id));
        else await tx.delete(userSessions).where(eq(userSessions.userId, t.id));
        return { work };
      });
      expect((await work).to).toBe('/account#leave=expired:line');
      expect(await t.isHere()).toBe(true);
      expect(await waiting()).toEqual([]);
    }
  });

  test('TC-204-07: ログインしていない人と、鍵のない SSO では始められない。ログインの戻り先とは混ざらない', async () => {
    const t = await setup();
    const nobody = t.browser();
    const ask = (b: typeof nobody, provider: string) =>
      b.request('POST', '/app/me/leave/sso', { provider });
    expect((await ask(nobody, 'line')).status).toBe(401);
    expect((await ask(t.mine, 'apple')).status).toBe(400);
    // 退会のために開いた画面の答えを、ログインの戻り先に持って行っても、入れない。
    const state = new URL(await t.start()).searchParams.get('state') ?? '';
    const query = new URLSearchParams({ code: 'from-line', state });
    const response = await nobody.request('GET', `/auth/callback/line?${query.toString()}`);
    expect(response.headers.getSetCookie().join()).not.toMatch(/session_token=[^;]/);
    expect(await nobody.me()).toBeNull();
    expect(await t.isHere()).toBe(true);
  });
});

describe('LINE の連携の解除', () => {
  const retry = async (t: Awaited<ReturnType<typeof setup>>) => {
    vi.stubGlobal('fetch', (asked: string, init?: RequestInit) =>
      Promise.resolve(lineAnswers(asked, init)),
    );
    await rounds({ core: h.core, db: h.db, revoker: t.auth.revoker })
      .find(({ name }) => name === 'revocations')
      ?.run({ signal: new AbortController().signal, onStep: () => undefined });
    vi.unstubAllGlobals();
  };

  test('TC-204-08: LINE が応えなくても退会は終わり、取り消しは1時間ごとにやり直す。30日で必ず消える', async () => {
    const t = await setup();
    lineDesk.status = 500;
    expect((await t.mine.back('line', await t.start(), t.person)).to).toBe(
      '/account#leave=done:line',
    );
    expect(await t.isHere()).toBe(false);
    const [row] = await waiting();
    // 列からは、だれのものか分からず、トークンも読めない。
    expect(Object.keys(row ?? {}).sort()).toEqual(['createdAt', 'expiresAt', 'id', 'sealed']);
    expect(JSON.stringify(row)).not.toContain('secret-access');
    expect(row?.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 30 * DAY);
    await retry(t);
    expect(await waiting()).toHaveLength(1);
    // すでに取り消されているときの返事も、済んだとみなす。
    lineDesk.status = 400;
    await retry(t);
    expect(lineDesk.revoked).toEqual(['secret-access', 'secret-access', 'secret-access']);
    expect(await waiting()).toEqual([]);

    await h.db.insert(lineRevocations).values({ sealed: 'x', expiresAt: new Date() });
    await retry(t);
    expect(await waiting()).toEqual([]);
  });

  test('TC-204-09: 退会したあとに LINE で入ると、連携だけを解除する。会員につながった LINE は、そのままにする', async () => {
    const t = await setup();
    await h.core.deleteMe(t.id);
    const members = await t.members();
    const start = async () =>
      ((await (await t.mine.post('revoke/line')).json()) as { url: string }).url;
    const { to, response } = await t.mine.back('line', await start(), t.person);
    expect(to).toBe('/account#line=done');
    expect(response.headers.getSetCookie().join()).not.toMatch(/session_token=[^;]/);
    expect(lineDesk.revoked).toEqual(['secret-access']);

    const other = lineOf();
    await t.link(await h.newUser(), other);
    expect((await t.mine.back('line', await start(), other)).to).toBe('/account#line=in_use');
    expect((await t.mine.back('line', await start(), null)).to).toBe('/account#line=stopped');
    expect(lineDesk.revoked).toHaveLength(1);
    lineDesk.status = 503;
    expect((await t.mine.back('line', await start(), lineOf())).to).toBe('/account#line=later');
    expect(await waiting()).toHaveLength(1);
    expect(await t.members()).toBe(members + 1);
    expect(await t.mine.me()).toBeNull();
    const trips = await h.db.select().from(verifications);
    expect(trips.filter(({ identifier }) => identifier.startsWith('trip:'))).toEqual([]);
  });
});

describe('退会の画面', () => {
  async function screen(...linked: [provider: SignInProvider, days: number][]) {
    const s = createService(h, { sso: ['line', 'google', 'github'] });
    const email = `${randomUUID()}@example.com`;
    const userId = await h.newUser({ email });
    const people = new Map<SignInProvider, Person>();
    for (const [provider, days] of linked) {
      const person = provider === 'github' ? githubOf() : lineOf();
      people.set(provider, person);
      await h.db.insert(userAccounts).values({
        ...{ userId, provider, accountId: person.id },
        createdAt: new Date(Date.now() - days * DAY),
      });
    }
    const device = s.device();
    await device.logIn(email);
    const page = await device.openAccount();
    await page.press('退会する');
    const isHere = async () => (await find(userId))?.deletedAt === null;
    return {
      ...s,
      email,
      userId,
      device,
      page,
      isHere,
      person: (p: SignInProvider) => people.get(p) ?? null,
    };
  }

  test('TC-204-10: LINE をつないだ人には、LINE でログインするボタンを先に出し、1回で退会と連携の解除が終わる', async () => {
    const t = await screen(['line', 8]);
    const shown = await t.page.see('LINEの連携を解除するため');
    expect(shown).toContain('LINEヤフー株式会社に通知されます');
    expect(shown).not.toContain('確認コードを送る');
    await t.page.press('LINEでログインして退会する');
    const wrong = await t.page.goTo('line', lineOf());
    await wrong.see('連携しているLINEではありませんでした。退会はまだ終わっていません。');
    expect(await t.isHere()).toBe(true);
    await wrong.press('LINEでログインして退会する');
    const last = await wrong.goTo('line', t.person('line'));
    await last.see('退会しました。LINEの連携も解除しました。');
    expect(await t.isHere()).toBe(false);
  });

  test('TC-204-11: LINE を開けない人は確認コードで退会し、そのあとに外し方が出る', async () => {
    const t = await screen(['line', 8]);
    await t.page.press('LINEを開けない');
    await t.page.see('LINEの連携は残ります');
    await t.page.press('確認コードを送る');
    await t.page.see(`${t.email} に届いた6桁の番号`);
    await t.page.type('leave-code', t.leaveCodes.get(t.email) ?? '');
    await t.page.press('この内容で退会する');
    const shown = await t.page.see('LINEの連携が残っています');
    expect(shown).toContain('「連動を解除」');
    await t.page.press('LINEでログインして連携を解除する');
    const last = await t.page.goTo('line', t.person('line'));
    await last.see('LINEの連携を解除しました。');
    expect(lineDesk.revoked).toHaveLength(1);
  });

  test('TC-204-12: LINE をつないでいない人には LINE の案内を出さず、7日たった GitHub のボタンだけを出す', async () => {
    const t = await screen(['github', 8]);
    const shown = await t.page.see('確認コードを送る');
    expect(shown).not.toContain('LINE');
    expect(shown).toContain('GitHubでログインして退会する');
    await t.page.press('GitHubでログインして退会する');
    const stopped = await t.page.goTo('github', null);
    await stopped.see('GitHubでのログインを中止しました。退会はまだ終わっていません。');
    await stopped.press('GitHubでログインして退会する');
    await (await stopped.goTo('github', t.person('github'))).see('退会しました。ご利用');

    const young = await screen(['line', 1], ['github', 1]);
    const text = await young.page.see('確認コードを送る');
    expect(text).toContain('LINEの連携は残ります');
    expect(text).not.toContain('でログインして退会する');
  });
});

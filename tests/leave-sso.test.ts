/** 退会の前に、つないだ SSO で確かめる。LINE では、連携も解除する。 */
import { randomInt, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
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
async function setup(provider: SignInProvider = 'line', days = 7.001) {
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
    const { came, response } = await t.mine.back('line', url, t.person);
    expect(came).toBe('leaving.done.line.gone');
    expect(response.headers.getSetCookie().join()).not.toMatch(/session_token=[^;]/);
    expect(await t.isHere()).toBe(false);
    expect(await t.mine.me()).toBeNull();
    expect(lineDesk.revoked).toEqual(['secret-access']);
    expect(await waiting()).toEqual([]);
  });

  test('TC-204-02: GitHub と Google でも確かめられる。取り消しは頼まない', async () => {
    const t = await setup('github');
    expect((await t.mine.back('github', await t.start(), t.person)).came).toBe(
      'leaving.done.github.gone',
    );
    expect(await t.isHere()).toBe(false);

    // GitHub で退会しても、つないでいた LINE の連携は残る。
    const both = await setup('github');
    const line = { ...{ userId: both.id, provider: 'line' }, accountId: lineOf().id };
    await h.db.insert(userAccounts).values(line);
    expect((await both.mine.back('github', await both.start(), both.person)).came).toBe(
      'leaving.done.github.kept',
    );

    const g = await setup('google');
    // いくつもアカウントを持つ人が、選べるようにする。
    expect(new URL(await g.start()).searchParams.get('prompt')).toBe('select_account');
    const person = { sub: g.person.id, email: g.email, email_verified: true };
    expect((await g.mine.back('google', await g.start(), person)).came).toBe(
      'leaving.done.google.gone',
    );
    expect(await g.isHere()).toBe(false);
    expect(lineDesk.revoked).toEqual([]);
  });

  test('TC-204-03: つないで7日たっていない SSO では、退会しない', async () => {
    const t = await setup('line', 6.999);
    expect(await (await t.mine.request('GET', '/app/me')).json()).toMatchObject({
      linked: [{ isSettled: false }],
    });
    const { came } = await t.mine.back('line', await t.start(), t.person);
    expect(came).toBe('leaving.recent.line.gone');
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
    expect((await t.mine.back('line', await t.start(), family)).came).toBe(
      'leaving.other.line.gone',
    );
    expect(lineDesk.revoked).toEqual([]);
    expect((await t.mine.back('line', await t.start(), lineOf())).came).toBe(
      'leaving.other.line.gone',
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
    const used = [...mine.cookies];
    expect((await mine.back('line', stopped, null)).came).toBe('leaving.stopped.line.gone');
    expect((await mine.back('line', stopped, person)).came).toBe('leaving.lost.line.gone');
    // 印を持ったままでも、2回目は通らない。
    for (const [name, value] of used) mine.cookies.set(name, value);
    expect((await mine.back('line', stopped, person)).came).toBe('leaving.expired.line.gone');

    // 頼んだのとは別の SSO の戻り先に来ても、通らない。
    const line = new URL(await t.start()).searchParams.get('state') ?? '';
    const query = new URLSearchParams({ code: 'from-github', state: line });
    const elsewhere = await mine.request('GET', `/auth/confirm/github?${query.toString()}`);
    expect(elsewhere.headers.getSetCookie().join()).toContain('came-back=leaving.expired.github.');

    const forged = await t.start();
    expect((await mine.back('line', forged, person, 'x')).came).toBe('leaving.expired.line.gone');

    // 同じ会員でも、頼んだログインでなければ通さない。
    const url = await t.start();
    const other = t.browser();
    await other.login(t.email);
    expect((await other.back('line', url, person)).came).toBe('leaving.lost.line.gone');
    for (const [name, value] of mine.cookies) {
      if (name.endsWith('trip')) other.cookies.set(name, value);
    }
    expect((await other.back('line', url, person)).came).toBe('leaving.expired.line.gone');

    const late = await t.start();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11 * 60_000 });
    expect((await mine.back('line', late, person)).came).toBe('leaving.expired.line.gone');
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
      expect((await work).came).toBe('leaving.expired.line.gone');
      expect(await t.isHere()).toBe(true);
      expect(await waiting()).toEqual([]);
    }
  });

  test('TC-204-13: 行きの印は画面から読めず、毎回変わる。戻った結果は、画面が1回だけ読めるように渡す', async () => {
    const t = await setup();
    const ask = async () => {
      const response = await t.mine.request('POST', '/app/me/leave/sso', { provider: 'line' });
      const { url } = (await response.json()) as { url: string };
      const challenge = new URL(url).searchParams.get('code_challenge') ?? '';
      return { url, challenge, cookie: response.headers.getSetCookie().join() };
    };
    const [first, second] = [await ask(), await ask()];
    expect(first.cookie).toMatch(
      /^__Host-trip=[^;]+; Path=\/; Max-Age=3600; HttpOnly; SameSite=Lax; Secure$/,
    );
    expect(first.challenge).toMatch(/^[\w-]{43}$/);
    expect(second.challenge).not.toBe(first.challenge);
    const { to, response } = await t.mine.back('line', second.url, null);
    expect(to).toBe('/account');
    expect(response.headers.getSetCookie()).toEqual([
      '__Host-trip=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure',
      '__Host-came-back=leaving.stopped.line.gone; Path=/; Max-Age=300; SameSite=Lax; Secure',
    ]);
  });

  test('TC-204-14: 退会の処理が途中で失敗したら、LINE の権限も取り消さない', async () => {
    const t = await setup();
    const url = await t.start();
    // 会員の行を書き換えるところで、必ず失敗させる。
    await h.ownerDb.execute(
      sql.join([
        sql`create function stop_leaving() returns trigger language plpgsql as `,
        sql`$$ begin if new.deleted_at is not null then raise 'stopped'; end if; return new; end $$`,
      ]),
    );
    await h.ownerDb.execute(
      sql`create trigger stop_leaving before update on users for each row execute function stop_leaving()`,
    );
    onTestFinished(async () => {
      await h.ownerDb.execute(sql`drop function stop_leaving cascade`);
    });
    expect((await t.mine.back('line', url, t.person)).came).toBe('leaving.broken.line.gone');
    expect(t.errors.map(String).join()).toContain('P0001');
    expect(await t.isHere()).toBe(true);
    expect(await waiting()).toEqual([]);
    expect(lineDesk.revoked).toEqual([]);
  });

  test('TC-204-15: 相手が応えないまま10秒たったら、待つのをやめて、退会しない', async () => {
    const t = await setup();
    const url = await t.start();
    const query = new URLSearchParams({
      code: 'from-line',
      state: new URL(url).searchParams.get('state') ?? '',
    });
    const asked = vi.fn(() => new Promise<Response>(() => undefined));
    vi.stubGlobal('fetch', asked);
    onTestFinished(() => void vi.unstubAllGlobals());
    const clock = vi.spyOn(globalThis, 'setTimeout');
    const work = t.mine.request('GET', `/auth/confirm/line?${query.toString()}`);
    const limit = await vi.waitFor(() => {
      const found = clock.mock.calls.find((one) => one[1] === 10_000 && one.length === 3);
      expect(found).toBeDefined();
      expect(asked).toHaveBeenCalled();
      return found;
    });
    clock.mockRestore();
    (limit?.[0] as (value: unknown) => void)(null);
    expect((await work).headers.getSetCookie().join()).toContain('came-back=leaving.failed.line.');
    expect(await t.isHere()).toBe(true);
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
    try {
      await rounds({ core: h.core, db: h.db, revoker: t.auth.revoker })
        .find(({ name }) => name === 'revocations')
        ?.run({ signal: new AbortController().signal, onStep: () => undefined });
    } finally {
      vi.unstubAllGlobals();
    }
  };

  test('TC-204-08: LINE が応えなくても退会は終わり、取り消しは1時間ごとにやり直す。30日で必ず消える', async () => {
    const t = await setup();
    lineDesk.status = 500;
    expect((await t.mine.back('line', await t.start(), t.person)).came).toBe(
      'leaving.done.line.later',
    );
    expect(await t.isHere()).toBe(false);
    const [row] = await waiting();
    // 列からは、だれのものか分からず、トークンも読めない。
    expect(Object.keys(row ?? {}).sort()).toEqual([
      'createdAt',
      'dueAt',
      'expiresAt',
      'holder',
      'id',
      'sealed',
      'triedAt',
    ]);
    expect(row?.holder).toBeNull();
    expect(JSON.stringify(row)).not.toContain('secret-access');
    expect(row?.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 30 * DAY);
    expect(row?.expiresAt.getTime()).toBeGreaterThan(Date.now() + 29.9 * DAY);
    await retry(t);
    expect(String(t.errors.at(-1))).toContain('(500)');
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

  test('TC-204-16: 1件が取り消せなくても、残りは続ける。LINE が止まっていれば、次の回にする。どれも5秒で待つのをやめる', async () => {
    const t = await setup();
    const { revoker } = t.auth;
    const limits = vi.spyOn(AbortSignal, 'timeout');
    onTestFinished(() => limits.mockRestore());
    const expiresAt = new Date(Date.now() + DAY);
    // 前の鍵で閉じた行。もう読めないので、消して先へ進む。
    await h.db.insert(lineRevocations).values({ sealed: 'x'.repeat(80), expiresAt });
    await revoker.queue(h.db, 'refused');
    await revoker.queue(h.db, 'good');
    lineDesk.special = { refused: 403 };
    await retry(t);
    expect(lineDesk.revoked).toEqual(['refused', 'good']);
    expect(await waiting()).toHaveLength(1);
    // 1回の見回りで、チャネルの鍵を作るのは1回。
    expect(lineDesk.keys).toBe(1);
    expect(limits.mock.calls).toEqual([[5000], [5000], [5000]]);

    expect(t.errors.map(String)).toEqual([
      expect.stringContaining('AUTH_SECRET'),
      expect.stringContaining('(403)'),
    ]);

    // LINE が止まっていれば、続けて3件で切り上げる。
    lineDesk.special = {};
    for (const status of [401, 429, 500]) {
      await h.db.delete(lineRevocations);
      for (const token of ['a', 'b', 'c', 'd']) await revoker.queue(h.db, token);
      lineDesk.status = status;
      lineDesk.revoked.length = 0;
      await expect(retry(t)).rejects.toThrow(`(${status})`);
      expect(lineDesk.revoked).toEqual(['a', 'b', 'c']);
      expect(await waiting()).toHaveLength(4);
    }
    // 次の回は、まだ頼んでいない行から始める。
    lineDesk.status = 204;
    lineDesk.revoked.length = 0;
    await retry(t);
    expect(lineDesk.revoked).toEqual(['d', 'a', 'b', 'c']);
    expect(await waiting()).toEqual([]);

    // 間に1件でも済めば、止まっているとはみなさない。
    lineDesk.special = { a: 500, b: 500, d: 500, e: 500 };
    lineDesk.revoked.length = 0;
    for (const token of ['a', 'b', 'c', 'd', 'e', 'f']) await revoker.queue(h.db, token);
    await retry(t);
    expect(lineDesk.revoked).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    await h.db.delete(lineRevocations);

    // 止める合図が来たら、残りは次の回にする。
    await revoker.queue(h.db, 'e');
    await revoker.retry({ signal: AbortSignal.abort() });
    expect(await waiting()).toHaveLength(1);
  });

  test('TC-204-09: 退会したあとに LINE で入ると、連携だけを解除する。会員につながった LINE は、そのままにする', async () => {
    const t = await setup();
    await h.core.deleteMe(t.id);
    const members = await t.members();
    const start = async () =>
      ((await (await t.mine.post('revoke/line')).json()) as { url: string }).url;
    const { came, response } = await t.mine.back('line', await start(), t.person);
    expect(came).toBe('revoking.done');
    expect(response.headers.getSetCookie().join()).not.toMatch(/session_token=[^;]/);
    expect(lineDesk.revoked).toEqual(['secret-access']);

    const other = lineOf();
    await t.link(await h.newUser(), other);
    expect((await t.mine.back('line', await start(), other)).came).toBe('revoking.in_use');
    expect((await t.mine.back('line', await start(), null)).came).toBe('revoking.stopped');
    expect(lineDesk.revoked).toHaveLength(1);
    lineDesk.status = 503;
    expect((await t.mine.back('line', await start(), lineOf())).came).toBe('revoking.later');
    expect(await waiting()).toHaveLength(1);
    expect(await t.members()).toBe(members + 1);
    expect(await t.mine.me()).toBeNull();
    // 10分過ぎてから戻っても、退会ではなく、連携の解除の知らせになる。
    const late = await start();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11 * 60_000 });
    expect((await t.mine.back('line', late, lineOf())).came).toBe('revoking.expired');
    vi.useRealTimers();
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

  test('TC-204-11: LINE を開けない人は確認コードで退会し、そのあとに外し方が出る。途中でやめても、やり直せる', async () => {
    const t = await screen(['line', 8]);
    await t.page.press('LINEを開けない');
    await t.page.see('LINEの連携は残ります');
    await t.page.press('確認コードを送る');
    await t.page.see(`${t.email} に届いた6桁の番号`);
    await t.page.type('recheck-code', t.recheckCodes.get(t.email) ?? '');
    await t.page.press('この内容で退会する');
    const shown = await t.page.see('LINEの連携が残っています');
    expect(shown).toContain('「連動を解除」');
    await t.page.press('LINEでログインして連携を解除する');
    // LINE の画面でやめても、もう一度やり直せる。
    const stopped = await t.page.goTo('line', null);
    await stopped.see('連携は残っています');
    await stopped.press('LINEでログインして連携を解除する');
    const last = await stopped.goTo('line', t.person('line'));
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

  test('TC-204-17: LINE もつないだ人が GitHub で退会すると、LINE の外し方と、遊んだゲームの記録の消し方が出る', async () => {
    const t = await screen(['line', 8], ['github', 8]);
    const { game } = await h.newGame();
    await h.newPlayer(game.id, t.userId);
    const page = await t.device.openAccount();
    await page.press('退会する');
    await page.press('LINEを開けない');
    await page.press('GitHubでログインして退会する');
    const last = await page.goTo('github', t.person('github'));
    const shown = await last.see('LINEの連携が残っています');
    expect(shown).toContain('退会しました');
    expect(shown).toContain('を開いて記録を消す');
    // 読み直すと、もう出ない。
    const again = await t.device.openAccount();
    expect(await again.see('メールアドレス')).not.toContain('退会しました');
  });

  test('TC-204-18: 始めたブラウザでログインが切れていたら、退会できたかを確かめられなかったことが分かる', async () => {
    const t = await screen(['line', 8]);
    await t.page.press('LINEでログインして退会する');
    await vi.waitFor(async () => expect(await h.db.select().from(verifications)).toHaveLength(1));
    await h.db.delete(userSessions).where(eq(userSessions.userId, t.userId));
    const last = await t.page.goTo('line', t.person('line'));
    const shown = await last.see('本人かどうかを確認できませんでした');
    expect(shown).not.toContain('退会しました');
    expect(await t.isHere()).toBe(true);
    await last.press('ログインの画面へ');
    await last.see('メールアドレス');
  });

  test('TC-204-19: 住所や Cookie に知らない結果が入っていても、退会したとは出さない', async () => {
    const t = await screen(['line', 8]);
    const linked = await t.device.openAccount('/account#leave=done:line');
    expect(await linked.see('連携中のゲームと持ち物')).not.toContain('退会しました');
    for (const value of ['leaving.__proto__.line.gone', 'revoking.constructor', 'done', '%']) {
      t.device.setCookie(`__Host-came-back=${value}; Path=/; Secure`);
      const page = await t.device.openAccount();
      expect(await page.see('連携中のゲームと持ち物')).not.toContain('退会しました');
    }
    expect(t.device.errors).toEqual([]);
  });

  test('TC-204-21: LINE が応えないときは、解除が終わったとは出さず、あとで行うことと、自分で外す手順を出す', async () => {
    const t = await screen(['line', 8]);
    lineDesk.status = 500;
    await t.page.press('LINEでログインして退会する');
    const shown = await (await t.page.goTo('line', t.person('line'))).see('退会しました');
    expect(shown).toContain('あとで自動でもう一度行います');
    expect(shown).toContain('「連動を解除」');
    expect(shown).not.toContain('解除しました');
  });

  test('TC-204-22: 始めていない人が戻り先を開いても、退会の欄は開かない', async () => {
    const t = await screen(['line', 8]);
    await t.device.request('/auth/confirm/line');
    const page = await t.device.openAccount();
    const shown = await page.see('確認は終わっていません');
    expect(shown).toContain('連携中のゲームと持ち物');
    expect(shown).not.toContain('でログインして退会する');

    await h.core.deleteMe(t.userId);
    await t.device.request('/auth/confirm/line');
    expect(await (await t.device.openAccount()).see('確認は終わっていません')).toContain(
      'ログインの画面へ',
    );
  });

  test('TC-204-23: SSO の画面から戻らなかった人のゲームの一覧は、10分たったら、次に開いたときに消える', async () => {
    const t = await screen(['line', 8]);
    const { game } = await h.newGame();
    await h.newPlayer(game.id, t.userId);
    const page = await t.device.openAccount();
    await page.press('退会する');
    await page.press('LINEでログインして退会する');
    await vi.waitFor(() => expect(page.storage.getItem('left-games')).not.toBeNull());
    page.leave();
    const kept = await t.device.openAccount();
    await kept.see('連携中のゲームと持ち物');
    const left = kept.storage.getItem('left-games') ?? '';
    expect(left).toContain(game.id);
    const at = Date.now() - 11 * 60_000;
    kept.storage.setItem('left-games', JSON.stringify({ ...JSON.parse(left), at }));
    kept.leave();
    const later = await t.device.openAccount();
    await later.see('連携中のゲームと持ち物');
    expect(later.storage.getItem('left-games')).toBeNull();
  });
});

/** つないだログイン方法を知らせ、見せ、外す。 */
import { randomInt, randomUUID } from 'node:crypto';
import { and, eq, inArray, like } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { MeView, SignInProvider } from '@game-api/contracts';
import { writeLoginCode } from '@game-api/core';
import { schema, takeLimit } from '@game-api/db';
import { GAME_ORIGIN, SERVICE_URL, useHarness } from './support/harness.ts';
import { createService } from './support/service.ts';
import { signInService } from './support/sign-in.ts';
import { lineDesk, ssoKeys, type Person } from './support/sso.ts';
import { practiceRules } from '@game-api/server';
import { codeSender, createService as buildService } from '../apps/server/src/screens.ts';

const h = await useHarness();
const { lineRevocations, mails, rateLimits, userAccounts, users, userSessions, verifications } =
  schema;
const ADDED_AT = new Date('2027-01-01T03:04Z');
/** 画面は、その端末の時刻で出す。 */
const ADDED = ADDED_AT.toLocaleString('ja-JP', { dateStyle: 'medium', timeStyle: 'short' });
const lineOf = (): Person => ({ id: `U${randomUUID().replaceAll('-', '')}` });
const githubOf = (): Person => ({ id: String(randomInt(1, 1_000_000_000)) });
const userOf = (email: string) => h.db.query.users.findFirst({ where: eq(users.email, email) });
const sessionsOf = (userId: string) => h.db.$count(userSessions, eq(userSessions.userId, userId));
/** その会員に出す、ログイン方法の知らせ。 */
const noticesOf = async (userId: string) => {
  const rows = await h.db.select().from(mails).where(eq(mails.userId, userId));
  return rows
    .map(({ letter }) => letter)
    .flatMap((one) =>
      one.kind === 'linked' || one.kind === 'unlinked' ? [`${one.kind}:${one.provider}`] : [],
    );
};

beforeEach(async () => {
  lineDesk.reset();
  await h.db.delete(lineRevocations);
  await h.db.delete(verifications);
});
afterEach(() => void vi.useRealTimers());

async function setup() {
  const s = signInService(h);
  const email = `${randomUUID()}@example.com`;
  const mine = s.browser();
  await mine.login(email);
  const id = (await userOf(email))?.id ?? '';
  type Browser = typeof mine;
  /** 初めての SSO で入り、届いた番号でつなぐ。 */
  const link = async (provider: SignInProvider, person: Person, b: Browser = mine, to = email) => {
    await b.come(provider, person);
    await b.post('link/code', { email: to });
    return b.post('link', { otp: s.sent.at(-1)?.code });
  };
  const linked = async (b: Browser = mine) =>
    ((await (await b.request('GET', '/app/me')).json()) as MeView).linked;
  const ask = async (b: Browser = mine) => (await b.request('POST', '/app/me/unlink/code')).status;
  const last = () => s.sent.at(-1)?.code ?? '';
  const unlink = async (link: string | undefined, code = last(), b: Browser = mine) =>
    (await b.request('POST', '/app/me/unlink', { link, code })).status;
  return { ...s, email, id, mine, link, linked, ask, last, unlink };
}

describe('つないだことの知らせ', () => {
  test('TC-208-01: SSO をつなぐと、その会員にメールで知らせる。2回目のログインでは知らせない', async () => {
    const t = await setup();
    const [line, github] = [lineOf(), githubOf()];
    await t.link('line', line);
    expect(await noticesOf(t.id)).toEqual(['linked:line']);
    await t.link('github', github);
    expect(await noticesOf(t.id)).toEqual(['linked:line', 'linked:github']);
    await t.browser().come('line', line);
    await t.mine.come('github', github);
    expect(await noticesOf(t.id)).toHaveLength(2);
    // 会員になった人にも知らせる。
    const fresh = `${randomUUID()}@example.com`;
    const [first, second, person] = [t.browser(), t.browser(), lineOf()];
    await second.come('line', person);
    await t.link('line', person, first, fresh);
    const id = (await userOf(fresh))?.id ?? '';
    expect(await noticesOf(id)).toEqual(['linked:line']);
    // もうつながっているものを、別のブラウザからもう一度つないでも、増えない。
    await second.post('link/code', { email: fresh });
    expect((await second.post('link', { otp: t.last() })).ok).toBe(true);
    expect(await noticesOf(id)).toEqual(['linked:line']);
    // 別の LINE なら、そのつど知らせる。
    await t.link('line', lineOf(), first, fresh);
    expect(await noticesOf(id)).toEqual(['linked:line', 'linked:line']);
  });

  test('TC-208-02: 前からの会員に Google がつながったときも知らせる。Google で会員になった人には、知らせない', async () => {
    const t = await setup();
    const email = `${randomUUID()}@gmail.com`;
    await t.browser().login(email);
    const id = (await userOf(email))?.id ?? '';
    const person = { sub: randomUUID(), email, email_verified: true };
    // つないだあとで止まっても、知らせだけが抜けることのないように、先に残す。
    const post = h.core.postLinked.bind(h.core);
    const linkedBefore: number[] = [];
    const spy = vi.spyOn(h.core, 'postLinked').mockImplementation(async (tx, link) => {
      linkedBefore.push(await h.db.$count(userAccounts, eq(userAccounts.userId, id)));
      await post(tx, link);
    });
    await signInService(h).browser().come('google', person);
    spy.mockRestore();
    expect(linkedBefore).toEqual([0]);
    await t.browser().come('google', { ...person });
    expect(await noticesOf(id)).toEqual(['linked:google']);

    const fresh = `${randomUUID()}@gmail.com`;
    await t.browser().come('google', { sub: randomUUID(), email: fresh, email_verified: true });
    expect(await noticesOf((await userOf(fresh))?.id ?? '')).toEqual([]);
  });

  test('TC-208-03: 新しい端末の知らせを1日の上限まで使ったあとでも、知らせる', async () => {
    const t = await setup();
    const limit = { max: 10, seconds: 24 * 60 * 60 };
    while (await takeLimit(h.db, `new-device:${t.id}`, limit));
    await t.browser().login(t.email);
    expect(t.told).toEqual([]);
    await t.link('line', lineOf());
    expect(await noticesOf(t.id)).toEqual(['linked:line']);
  });

  test('TC-208-04: 知らせを残せなければ、つながない', async () => {
    const t = await setup();
    const spy = vi.spyOn(h.core, 'postLinked').mockRejectedValue(new Error('残せない'));
    try {
      const s = signInService(h);
      const email = `${randomUUID()}@gmail.com`;
      await s.browser().login(email);
      const google = s.browser();
      await google
        .come('google', { sub: randomUUID(), email, email_verified: true })
        .catch(() => null);
      expect(await google.me()).toBeNull();
      const line = s.browser();
      await line.come('line', lineOf());
      await line.post('link/code', { email: t.email });
      await line.post('link', { otp: s.sent.at(-1)?.code }).catch(() => null);
      expect(await line.me()).toBeNull();
      const owners = [t.id, (await userOf(email))?.id ?? ''];
      expect(await h.db.$count(userAccounts, inArray(userAccounts.userId, owners))).toBe(0);
    } finally {
      spy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

test('TC-208-19: 本番の組み立てでも、つないだことを知らせる', async () => {
  const links = { terms: '/terms', privacy: '/privacy', seller: '/seller' };
  const scripts = { sdk: '', window: '', console: '', account: '', ops: '' };
  const codes: { email: string; code: string; origin: string }[] = [];
  const { app } = await buildService({
    ...{ db: h.db, core: h.core, serviceOrigin: SERVICE_URL, links, scripts, providers: ssoKeys },
    ...{ approveOrigin: 'https://approve.test', authSecret: 'x'.repeat(32), termsVersion: '1' },
    codeLimits: practiceRules.codes,
    sendCode: (mail) => Promise.resolve(void codes.push(mail)),
    countryOf: () => 'JP',
    onError: () => undefined,
  });
  const s = signInService(h, [], SERVICE_URL, app);
  const [line, email] = [s.browser(), `${randomUUID()}@gmail.com`];
  await line.come('line', lineOf());
  await line.post('link/code', { email });
  await line.post('link', { otp: codes.at(-1)?.code });
  await s.browser().come('google', { sub: randomUUID(), email, email_verified: true });
  expect(await noticesOf((await userOf(email))?.id ?? '')).toEqual([
    'linked:line',
    'linked:google',
  ]);
});

describe('つないだログイン方法を外す', () => {
  test('TC-208-05: 番号を入れて外すと、その方法では入れず、ほかの端末のログインとゲームのトークンも切れる', async () => {
    const t = await setup();
    const [line, github] = [lineOf(), githubOf()];
    const theirs = t.browser();
    await t.link('line', line, theirs);
    await t.link('github', github);
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id, t.id);
    await h.core.verifySession(player.token, GAME_ORIGIN);
    const [first] = await t.linked();
    expect(first).toMatchObject({ provider: 'line' });
    expect(Date.now() - Date.parse(first?.since ?? '')).toBeLessThan(60_000);

    expect(await t.unlink(first?.id)).toBe(400);
    expect(await t.ask()).toBe(204);
    expect(t.sent.at(-1)).toMatchObject({ email: t.email, before: 'unlinking' });
    expect(await t.unlink(first?.id)).toBe(204);

    expect((await t.linked()).map(({ provider }) => provider)).toEqual(['github']);
    expect(await theirs.me()).toBeNull();
    expect(await sessionsOf(t.id)).toBe(1);
    await expect(h.core.verifySession(player.token, GAME_ORIGIN)).rejects.toThrow();
    // LINE は開かない。
    expect(lineDesk.revoked).toEqual([]);
    expect(await noticesOf(t.id)).toEqual(['linked:line', 'linked:github', 'unlinked:line']);
    const again = t.browser();
    expect((await again.come('line', line)).to).toContain('link=line');
    expect(await again.me()).toBeNull();
    // 残した方法では、これまでどおり入れる。
    const other = t.browser();
    await other.come('github', github);
    expect(await other.me()).toMatchObject({ email: t.email });
  });

  test('TC-208-06: 押したブラウザだけは、覚えたままにする', async () => {
    const t = await setup();
    const other = t.browser();
    await other.login(t.email);
    await t.link('line', lineOf());
    const before = t.told.length;
    await t.ask();
    expect(await t.unlink((await t.linked())[0]?.id)).toBe(204);
    await t.mine.login(t.email);
    expect(t.told).toHaveLength(before);
    await other.login(t.email);
    expect(t.told).toHaveLength(before + 1);
  });

  test('TC-208-07: 番号は、頼んだログインで外すときだけ、1回使える', async () => {
    const t = await setup();
    const other = t.browser();
    await other.login(t.email);
    await t.link('line', lineOf());
    await t.link('github', githubOf());
    const [line, github] = await t.linked();
    // ログインと退会の番号では外せない。
    await t.browser().post('email-otp/send-verification-otp', { email: t.email, type: 'sign-in' });
    expect(await t.unlink(line?.id)).toBe(400);
    await t.mine.request('POST', '/app/me/leave/code');
    expect(await t.unlink(line?.id)).toBe(400);
    // 外す番号では、退会もログインもできない。
    await t.ask();
    const code = t.last();
    expect((await t.mine.request('POST', '/app/me/leave', { code })).status).toBe(400);
    const login = t.browser();
    expect((await login.post('sign-in/email-otp', { email: t.email, otp: code })).ok).toBe(false);
    // ほかの端末では使えない。
    expect(await t.unlink(line?.id, code, other)).toBe(400);
    expect(await t.linked()).toHaveLength(2);
    expect(await t.unlink(line?.id, code)).toBe(204);
    expect(await t.unlink(github?.id, code)).toBe(400);
    expect(await t.linked()).toHaveLength(1);
  });

  test('TC-208-08: ほかの会員のものと、もう外したものは外せず、番号も減らさない', async () => {
    const t = await setup();
    const other = await setup();
    await other.link('line', lineOf());
    await t.link('line', lineOf());
    const [mine] = await t.linked();
    const [theirs] = await other.linked();
    await t.ask();
    for (const wrong of [theirs?.id, randomUUID()]) expect(await t.unlink(wrong)).toBe(404);
    expect(await t.unlink('x')).toBe(400);
    expect(await other.linked()).toHaveLength(1);
    expect(await t.unlink(mine?.id)).toBe(204);
    expect(await t.unlink(mine?.id)).toBe(404);
    const stranger = t.browser();
    expect(await t.ask(stranger)).toBe(401);
    expect(await t.unlink(mine?.id, '000000', stranger)).toBe(401);
  });

  test('TC-208-09: 送るのは退会の番号と合わせて1つのログインで1日5通まで。ログインの番号を使い切られても送れる', async () => {
    const t = await setup();
    await t.link('line', lineOf());
    const stranger = t.browser();
    for (let times = 0; times < 6; times += 1)
      await stranger.post('email-otp/send-verification-otp', { email: t.email, type: 'sign-in' });
    for (let times = 0; times < 2; times += 1) await t.mine.request('POST', '/app/me/leave/code');
    for (let times = 0; times < 3; times += 1) expect(await t.ask()).toBe(204);
    expect(await t.ask()).toBe(429);
    expect(await t.unlink((await t.linked())[0]?.id)).toBe(204);
  });

  test('TC-208-20: SSO で入った人が会員の分を使い切っても、確かめたアドレスの番号で入った本人には送れる', async () => {
    const t = await setup();
    const line = lineOf();
    await t.link('line', line, t.browser());
    const answers: number[] = [];
    for (let logins = 0; logins < 11; logins += 1) {
      const theirs = t.browser();
      await theirs.come('line', line);
      for (let times = 0; times < 5; times += 1) answers.push(await t.ask(theirs));
    }
    expect(answers.filter((one) => one === 204)).toHaveLength(50);
    expect(answers.at(-1)).toBe(429);
    await t.mine.request('POST', '/app/me/sign-out-everywhere');
    await t.mine.login(t.email);
    expect(await t.ask()).toBe(204);
    expect(await t.unlink((await t.linked())[0]?.id)).toBe(204);
  });

  test('TC-208-24: SSO だけで入った人が、番号を使い切っても、ログアウトを繰り返しても、番号で入ったことのある本人は外せる', async () => {
    const t = await setup();
    const line = lineOf();
    await t.link('line', line, t.browser());
    const ask = (b: typeof t.mine) =>
      b.post('email-otp/send-verification-otp', { email: t.email, type: 'sign-in' });
    const theirs = t.browser();
    await theirs.come('line', line);
    await t.mine.request('POST', '/auth/sign-out', {});
    const count = t.sent.length;
    for (let times = 0; times < 40; times += 1) await ask(theirs);
    // 本人のために取っておいた分は、番号で入ったことのないブラウザでは使えない。
    expect(t.sent.length - count).toBeLessThanOrEqual(5);
    await h.db.update(rateLimits).set({ count: 1_000 }).where(like(rateLimits.key, 'email:%'));

    const signOut = (b: typeof t.mine) => b.request('POST', '/app/me/sign-out-everywhere', {});
    const answers: number[] = [];
    const more = githubOf();
    await t.mine.login(t.email);
    await t.link('github', more);
    for (let times = 0; times < 6; times += 1) {
      // 別の方法で入っても、合わせて数える。
      await (times % 2 ? theirs.come('github', more) : theirs.come('line', line));
      answers.push((await signOut(theirs)).status);
    }
    expect(answers).toEqual([204, 204, 204, 204, 204, 429]);

    expect((await t.mine.login(t.email)).status).toBe(200);
    expect((await signOut(theirs)).status).toBe(429);
    expect(await t.ask()).toBe(204);
    expect(await t.unlink((await t.linked())[0]?.id)).toBe(204);
    expect(await theirs.me()).toBeNull();
    // 番号で入った本人の「すべての端末でログアウト」は、数えない。
    for (let times = 0; times < 6; times += 1) {
      expect((await signOut(t.mine)).status).toBe(204);
      expect((await t.mine.login(t.email)).status).toBe(200);
    }
  });

  test('TC-208-25: 会員の分は、入った方法ごとに数える。ほかの方法で使い切られても、自分の SSO で入った本人には送れる', async () => {
    const t = await setup();
    const [line, github] = [lineOf(), githubOf()];
    await t.link('line', line, t.browser());
    await t.link('github', github);
    const theirs = t.browser();
    for (let logins = 0; logins < 11; logins += 1) {
      await theirs.come('line', line);
      for (let times = 0; times < 5; times += 1) await t.ask(theirs);
    }
    expect(await t.ask(theirs)).toBe(429);
    const mine = t.browser();
    await mine.come('github', github);
    expect(await t.ask(mine)).toBe(204);
  });

  test('TC-208-26: 番号で入ったブラウザに取っておく分は、ブラウザごとに数える。だれかが先に使い切り、全部の端末をログアウトさせても、本人は入れる', async () => {
    const t = await setup();
    const theirs = t.browser();
    await theirs.login(t.email);
    await h.db.update(rateLimits).set({ count: 1_000 }).where(like(rateLimits.key, 'email:%'));
    const ask = (b: typeof t.mine) =>
      b.post('email-otp/send-verification-otp', { email: t.email, type: 'sign-in' });
    let sent = 0;
    while ((await ask(theirs)).ok) sent += 1;
    expect(sent).toBe(10);
    // 番号で入ったので、1回だけ新しくなる。ログアウトしたあとは、もう増やせない。
    const signOut = async () =>
      (await theirs.request('POST', '/app/me/sign-out-everywhere', {})).status;
    expect(await signOut()).toBe(204);
    for (let times = 0; times < 10; times += 1) expect((await ask(theirs)).status).toBe(200);
    expect(await signOut()).toBe(401);
    expect((await ask(theirs)).status).toBe(429);
    expect(await t.mine.me()).toBeNull();
    expect((await t.mine.login(t.email)).status).toBe(200);
    // ほかの会員の印や、作り物の印は使えない。
    const other = await setup();
    const known = other.mine.cookies.get('signed-in-before') ?? '';
    for (const value of [known, 'a'.repeat(44)]) {
      const b = t.browser();
      b.cookies.set('signed-in-before', value);
      expect((await ask(b)).status).toBe(429);
    }
  });

  test('TC-208-27: 番号で入ったブラウザの印は、あとで SSO で入っても、同じブラウザをほかの会員が使っても残る', async () => {
    const t = await setup();
    const line = lineOf();
    await t.link('line', line);
    await t.mine.come('line', line);
    const family = `${randomUUID()}@example.com`;
    for (let times = 0; times < 12; times += 1) {
      await h.db.delete(rateLimits);
      expect((await t.mine.login(family)).ok).toBe(true);
      await h.core.signOutEverywhere((await userOf(family))?.id ?? '');
    }
    await t.mine.come('line', line);
    await h.db.update(rateLimits).set({ count: 1_000 }).where(like(rateLimits.key, 'email:%'));
    const ask = (b: typeof t.mine) =>
      b.post('email-otp/send-verification-otp', { email: t.email, type: 'sign-in' });
    while ((await ask(t.browser())).ok);
    expect((await ask(t.mine)).status).toBe(200);
  });

  const MARK = 'signed-in-before';
  const markOf = (b: { cookies: Map<string, string> }) => b.cookies.get(MARK) ?? '';
  /** 番号で入ったことのある印だけ。 */
  const codeMarksOf = (b: { cookies: Map<string, string> }) =>
    markOf(b)
      .split('.')
      .filter(({ length }) => length === 44);
  const askLogin = async (
    b: { post: (path: string, body: object) => Promise<Response> },
    email: string,
  ) => (await b.post('email-otp/send-verification-otp', { email, type: 'sign-in' })).status;
  const spendEveryones = () =>
    h.db.update(rateLimits).set({ count: 1_000 }).where(like(rateLimits.key, 'email:%'));

  test.each<[string, (t: Awaited<ReturnType<typeof setup>>) => Promise<unknown>]>([
    ['番号で入り直した', (t) => t.mine.login(t.email)],
    [
      'ログイン方法を外した',
      async (t) => {
        await t.link('line', lineOf(), t.browser());
        await t.ask();
        expect(await t.unlink((await t.linked())[0]?.id)).toBe(204);
      },
    ],
    [
      'すべての端末でログアウトした',
      async (t) => {
        const answer = await t.mine.request('POST', '/app/me/sign-out-everywhere', {});
        expect(answer.status).toBe(204);
      },
    ],
  ])('TC-211-01: %sブラウザには、番号を送る分を新しく取っておく', async (_, renew) => {
    const t = await setup();
    const [before, other] = [markOf(t.mine), await setup()];
    const second = t.browser();
    await second.login(t.email);
    // 同じブラウザを使う、ほかの会員の分は残す。自分の分は、いくつ並べても、新しくなるのは1つだけ。
    t.mine.cookies.set(MARK, [before, markOf(other.mine), markOf(second)].join('.'));
    await renew(t);
    expect(codeMarksOf(t.mine)).toHaveLength(2);
    await spendEveryones();
    const older = t.browser();
    older.cookies.set(MARK, before);
    for (let times = 0; times < 10; times += 1) expect(await askLogin(older, t.email)).toBe(200);
    expect(await askLogin(older, t.email)).toBe(429);
    for (let times = 0; times < 10; times += 1) expect(await askLogin(t.mine, t.email)).toBe(200);
    expect(await askLogin(t.mine, t.email)).toBe(429);
    expect(await askLogin(t.mine, other.email)).toBe(200);
  });

  test('TC-211-04: 「すべての端末でログアウト」を同時に何度押しても、受け付けるのは1回だけ', async () => {
    const t = await setup();
    // 会員の行を押さえておき、どの依頼もログインの確認を通ってから、続きへ進ませる。
    const asked = await h.db.transaction(async (tx) => {
      await tx.select().from(users).where(eq(users.id, t.id)).for('update');
      const all = Array.from({ length: 5 }, () =>
        t.mine.request('POST', '/app/me/sign-out-everywhere', {}),
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
      return { all };
    });
    const answers = await Promise.all(asked.all);
    expect(answers.map(({ status }) => status).sort()).toEqual([204, 401, 401, 401, 401]);
  });

  test('TC-211-02: SSO で入って、すべての端末でログアウトしても、番号を送る分は増えない', async () => {
    const t = await setup();
    const line = lineOf();
    await t.link('line', line);
    const never = t.browser();
    await never.come('line', line);
    await t.mine.come('line', line);
    const kept = codeMarksOf(t.mine);
    expect(kept).toHaveLength(1);
    await spendEveryones();
    for (let times = 0; times < 10; times += 1) expect(await askLogin(t.mine, t.email)).toBe(200);
    for (const b of [t.mine, never]) {
      await b.come('line', line);
      expect((await b.request('POST', '/app/me/sign-out-everywhere', {})).status).toBe(204);
      expect(await askLogin(b, t.email)).toBe(429);
    }
    // 使い切っても、本人の印は消さない。日が替われば、また使える。
    expect([codeMarksOf(t.mine), codeMarksOf(never)]).toEqual([kept, []]);
  });

  test('TC-208-21: 確かめている間にログインが切れたら、ログインし直すように答える', async () => {
    const t = await setup();
    await t.link('line', lineOf());
    const paths = ['/app/me/unlink/code', '/app/me/leave/code', '/app/me/sign-out-everywhere'];
    for (const path of paths) {
      const real = h.core.requireMember.bind(h.core);
      const spy = vi.spyOn(h.core, 'requireMember').mockImplementationOnce(async (id) => {
        const user = await real(id);
        await h.db.delete(userSessions).where(eq(userSessions.userId, id));
        return user;
      });
      expect((await t.mine.request('POST', path)).status).toBe(401);
      spy.mockRestore();
      await t.mine.login(t.email);
    }
  });

  test('TC-208-10: 外すのと、退会、すべての端末でログアウトするのを同時に頼んでも、待ち合って止まらない', async () => {
    for (let times = 0; times < 3; times += 1) {
      const t = await setup();
      const other = t.browser();
      await other.login(t.email);
      await t.link('line', lineOf());
      await t.ask();
      const code = t.last();
      await other.request('POST', '/app/me/leave/code');
      const leaving = t.last();
      const [mine] = await t.linked();
      const answers = await Promise.all([
        t.unlink(mine?.id, code),
        t.unlink(mine?.id, code),
        other.request('POST', '/app/me/leave', { code: leaving }).then(({ status }) => status),
        h.core.signOutEverywhere(t.id).catch(() => null),
      ]);
      expect(answers.filter((one) => typeof one === 'number' && one >= 500)).toEqual([]);
      const notices = (await noticesOf(t.id)).filter((one) => one === 'unlinked:line');
      expect(notices.length).toBeLessThanOrEqual(1);
    }
  });

  test('TC-208-11: 確かめる部品がなければ、外せない', async () => {
    const id = await h.newUser();
    const [row] = await h.db
      .insert(userAccounts)
      .values({ userId: id, provider: 'line', accountId: lineOf().id })
      .returning();
    const { createApp } = await import('@game-api/api');
    const app = createApp({
      ...{ countryOf: () => 'JP', core: h.core, serviceOrigin: SERVICE_URL },
      auth: { authenticate: () => id },
    });
    const ask = (path: string, body: unknown) =>
      app.request(`${SERVICE_URL}${path}`, {
        ...{ method: 'POST', body: JSON.stringify(body) },
        headers: { origin: SERVICE_URL, 'content-type': 'application/json' },
      });
    expect((await ask('/app/me/unlink/code', {})).ok).toBe(false);
    expect((await ask('/app/me/unlink', { link: row?.id, code: '123456' })).status).toBe(400);
    expect(await h.db.$count(userAccounts, eq(userAccounts.userId, id))).toBe(1);
  });

  test('TC-208-12: 退会すると、外すための番号も残らない', async () => {
    const t = await setup();
    await t.link('line', lineOf());
    await t.ask();
    await t.mine.request('POST', '/app/me/leave/code');
    expect((await t.mine.request('POST', '/app/me/leave', { code: t.last() })).status).toBe(204);
    expect(await h.db.select().from(verifications)).toEqual([]);
  });
});

describe('メールの文', () => {
  test('TC-208-13: 番号のメールには、ログイン方法を外すためのものだと書く。番号は件名に書かない', async () => {
    const input = { code: '482715', minutes: 5, origin: 'https://pay.test' };
    const sender = { serviceName: { ja: '見本', en: 'Sample' }, contact: 'help@pay.test' };
    for (const [lang, word] of [
      ['ja', 'ログイン方法を外すため'],
      ['en', 'remov'],
    ] as const) {
      const { subject, text } = writeLoginCode({ ...input, before: 'unlinking' }, sender, lang);
      expect(subject).toContain(word);
      expect(subject).not.toContain(input.code);
      for (const part of [word, input.code, `${input.origin}/`]) expect(text).toContain(part);
      const sent: { subject: string }[] = [];
      const send = codeSender({ send: (mail) => Promise.resolve(void sent.push(mail)) }, 'x');
      await send({ ...input, email: 'a@example.com', lang, before: 'unlinking' });
      expect(sent.map((mail) => mail.subject).join()).toContain(word);
    }
  });

  test('TC-208-14: つないだ知らせは「外す」に、外した知らせはメールの確認に、日本語と英語で案内する', async () => {
    const email = `${randomUUID()}@example.com`;
    const userId = await h.newUser({ email });
    await h.core.postLinked(h.db, { userId, provider: 'line' });
    const [row] = await h.db
      .insert(userAccounts)
      .values({ userId, provider: 'line', accountId: lineOf().id })
      .returning();
    await h.core.unlink(userId, { link: row?.id ?? '', session: null }, () =>
      Promise.resolve(null),
    );
    await h.core.deliverMails();
    const got = h.sent.filter(({ to }) => to === email);
    const [linked, unlinked] = ['追加しました', '外しました'].map((word) =>
      got.find(({ subject }) => subject.includes(word)),
    );
    expect(linked?.subject).toBe(
      '【テスト】LINEでのログインを追加しました / LINE sign-in was added to your account',
    );
    for (const part of [
      '日本時間',
      'マイページ',
      'この日時に追加したLINEを外してください',
      'remove the LINE',
    ])
      expect(linked?.text).toContain(part);
    for (const part of ['日本時間', 'LINEでのログインを外しました', 'was removed'])
      expect(unlinked?.text).toContain(part);
  });
});

describe('マイページ', () => {
  async function screen(...providers: SignInProvider[]) {
    const s = createService(h, { sso: ['line', 'google', 'github'] });
    const email = `${randomUUID()}@example.com`;
    const userId = await h.newUser({ email });
    const people = new Map<SignInProvider, Person>();
    for (const provider of providers) {
      const person = provider === 'github' ? githubOf() : lineOf();
      people.set(provider, person);
      await h.db.insert(userAccounts).values({
        userId,
        provider,
        accountId: person.id,
        createdAt: ADDED_AT,
      });
    }
    const device = s.device();
    await device.logIn(email);
    const page = await device.openAccount();
    await page.see('ログイン方法');
    const isLinked = async (provider: SignInProvider) =>
      (await h.db.$count(
        userAccounts,
        and(eq(userAccounts.userId, userId), eq(userAccounts.provider, provider)),
      )) > 0;
    return {
      ...s,
      email,
      userId,
      device,
      page,
      isLinked,
      person: (p: SignInProvider) => people.get(p) ?? null,
    };
  }

  test('TC-208-15: つないだ方法と日時が並び、番号を入れると外せる。そのあとに LINE の連携も解除できる', async () => {
    const t = await screen('line');
    const shown = await t.page.see(ADDED);
    expect(shown).toContain(`確認コード: ${t.email}`);
    await t.page.press('LINEを外す');
    const asked = await t.page.see(`外すには、${t.email} に届く確認コードが必要です`);
    expect(asked).toContain('このアドレスが使えなくなると、ログインできません');
    expect(asked).toContain('LINEでは、これまでどおりログインできます');
    await t.page.press('確認コードを送る');
    await t.page.see(`${t.email} に届いた6桁の番号`);
    await t.page.type('recheck-code', t.recheckCodes.get(t.email) ?? '');
    await t.page.press('この方法を外す');
    const done = await t.page.see('LINEでのログインを外しました');
    expect(done).toContain('自分のLINEでなければ、このまま閉じてかまいません');
    expect(done).toContain('「連動を解除」');
    expect(done).toContain('購入履歴');
    expect(await t.isLinked('line')).toBe(false);
    await t.page.press('LINEでログインして連携を解除する');
    const back = await t.page.goTo('line', t.person('line'));
    // ログインしたままなので、マイページに戻る。
    expect(await back.see('LINEの連携を解除しました。')).toContain('購入履歴');
    expect(lineDesk.revoked).toHaveLength(1);
  });

  test('TC-208-16: ほかの方法も残っていれば、入れなくなるとは書かない。LINE でなければ、LINE の案内は出さない', async () => {
    const t = await screen('github', 'line');
    await t.page.press('GitHubを外す');
    const asked = await t.page.see('外すには');
    expect(asked).not.toContain('使えなくなると、ログインできません');
    await t.page.press('届いた確認コードを入力する');
    await t.page.type('recheck-code', '000000');
    await t.page.press('この方法を外す');
    await t.page.see('確認コードの有効期限が切れました');
    await t.page.press('もう一度送る');
    await t.page.see('新しい確認コードを送りました');
    await t.page.type('recheck-code', t.recheckCodes.get(t.email) ?? '');
    await t.page.press('この方法を外す');
    expect(await t.page.see('GitHubでのログインを外しました')).not.toContain('連動を解除');
    expect([await t.isLinked('github'), await t.isLinked('line')]).toEqual([false, true]);
  });

  test('TC-208-17: 「すべての端末でログアウト」の前と後に、つないだ方法が残ることと、外し方が出る', async () => {
    const t = await screen('line');
    await t.page.press('すべての端末でログアウト');
    await t.page.see('ログアウトしても、次の方法ではまたログインできます');
    const panel = t.page.document.querySelector('[aria-label="すべての端末でログアウト"].caution');
    expect(panel?.textContent).toContain(ADDED);
    const inside = [...(panel?.querySelectorAll('button') ?? [])].map((one) => one.textContent);
    expect(inside).toContain('LINEを外す');
    // うまくいかなければ、押したボタンのそばに出る。
    const spy = vi.spyOn(h.core, 'signOutEverywhere').mockRejectedValueOnce(new Error('x'));
    await t.page.press('すべてログアウトする');
    await t.page.wait(() => {
      const said = [...(panel?.querySelectorAll('[role=alert]') ?? [])].filter(
        (one) => one.textContent,
      );
      expect(said).toHaveLength(1);
      expect(said[0]?.closest('article')).toBeNull();
    });
    spy.mockRestore();
    await t.page.press('すべてログアウトする');
    const after = await t.page.see('すべての端末でログアウトしました');
    expect(after).toContain('次の方法ではまたログインできます');
    expect(after).toContain(ADDED);
    expect(after).toContain('マイページの「ログイン方法」で外してください');

    const none = await screen();
    expect(none.page.document.body.textContent).toContain(`確認コード: ${none.email}`);
    await none.page.press('すべての端末でログアウト');
    expect(await none.page.see('この端末を含むすべての端末で')).not.toContain('次の方法では');
  });

  test('TC-208-22: 同じ種類が2つつながっていれば、見分けが付き、残るほうではまだ入れると書く', async () => {
    const t = await screen('line', 'line');
    const shown = await t.page.see('LINE（2つ目）');
    expect(shown).toContain(`LINE（1つ目）: ${ADDED}に追加`);
    expect(shown).toContain('メールに書いた日時は日本時間です');
    await t.page.press('LINE（1つ目）を外す');
    const asked = await t.page.see('外すと、LINE（1つ目）ではログインできなくなります');
    expect(asked).toContain('ほかの方法では、これまでどおりログインできます');
    await t.page.press('確認コードを送る');
    await t.page.see(`${t.email} に届いた6桁の番号`);
    await t.page.type('recheck-code', t.recheckCodes.get(t.email) ?? '');
    await t.page.press('この方法を外す');
    await t.page.see('LINE（1つ目）でのログインを外しました');
    expect(await t.isLinked('line')).toBe(true);
    expect(t.page.document.body.textContent).toContain(`LINE: ${ADDED}に追加`);
  });

  test('TC-208-23: 外れたあとの画面が作れなくても、LINE の解除の仕方は出す。返事が届かずに押し直しても、外れたと出る', async () => {
    const t = await screen('line', 'google');
    await t.page.press('Googleを外す');
    await t.page.see('次にGoogleでログインしたときに、また追加されます');
    await t.page.press('やめておく');
    const enter = async () => {
      await t.page.press('LINEを外す');
      await t.page.press('確認コードを送る');
      await t.page.see(`${t.email} に届いた6桁の番号`);
      await t.page.type('recheck-code', t.recheckCodes.get(t.email) ?? '');
    };
    await enter();
    // ほかの画面で先に外れていた。
    const [line] = await h.db
      .select()
      .from(userAccounts)
      .where(and(eq(userAccounts.userId, t.userId), eq(userAccounts.provider, 'line')));
    await h.db.delete(userAccounts).where(eq(userAccounts.id, line?.id ?? ''));
    const spy = vi.spyOn(h.core, 'listHistory').mockRejectedValueOnce(new Error('x'));
    await t.page.press('この方法を外す');
    const shown = await t.page.see('LINEでのログインを外しました');
    expect(shown).toContain('「連動を解除」');
    expect(shown).toContain('LINEでログインして連携を解除する');
    spy.mockRestore();

    // 途中でログインが切れていた。
    const other = await screen('line');
    await other.page.press('LINEを外す');
    await other.page.press('届いた確認コードを入力する');
    await other.page.type('recheck-code', '123456');
    await h.db.delete(userSessions).where(eq(userSessions.userId, other.userId));
    await other.page.press('この方法を外す');
    await other.page.see('すでにログアウトしているか、退会しています');
  });
});

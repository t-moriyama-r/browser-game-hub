/** つないだログイン方法を知らせ、見せ、外す。 */
import { randomInt, randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { MeView, SignInProvider } from '@game-api/contracts';
import { writeLoginCode } from '@game-api/core';
import { schema, takeLimit } from '@game-api/db';
import { GAME_ORIGIN, SERVICE_URL, useHarness } from './support/harness.ts';
import { createService } from './support/service.ts';
import { signInService } from './support/sign-in.ts';
import { lineDesk, type Person } from './support/sso.ts';
import { codeSender } from '../apps/server/src/screens.ts';

const h = await useHarness();
const { lineRevocations, mails, userAccounts, users, userSessions, verifications } = schema;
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
    // もうつながっているものを、もう一度つないでも、増えない。
    const fresh = `${randomUUID()}@example.com`;
    await t.link('line', lineOf(), t.browser(), fresh);
    expect(await noticesOf((await userOf(fresh))?.id ?? '')).toEqual(['linked:line']);
  });

  test('TC-208-02: 前からの会員に Google がつながったときも知らせる。Google で会員になった人には、知らせない', async () => {
    const t = await setup();
    const email = `${randomUUID()}@gmail.com`;
    await t.browser().login(email);
    const id = (await userOf(email))?.id ?? '';
    const person = { sub: randomUUID(), email, email_verified: true };
    await t.browser().come('google', person);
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
    for (const part of ['日本時間', 'マイページ', 'LINEを外してください', 'remove LINE'])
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
    const panel = await t.page.see('ログアウトしても、次の方法ではまたログインできます');
    expect(panel).toContain('LINE');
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
});

/** 登録したメールアドレスを変える。 */
import { randomInt, randomUUID } from 'node:crypto';
import { and, eq, like } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { MailRejectedError, writeLoginCode, type Mail } from '@game-api/core';
import { schema } from '@game-api/db';
import { codeSender } from '../apps/server/src/screens.ts';
import { GAME_ORIGIN, useHarness } from './support/harness.ts';
import { createService } from './support/service.ts';
import { signInService } from './support/sign-in.ts';
import { lineDesk, type Person } from './support/sso.ts';

const refusing = new Set<string>();
const letters: Mail[] = [];
/** 送っている間にすること。 */
const sending: { during: (() => Promise<void>) | null } = { during: null };
const h = await useHarness({
  mailer: {
    send: async (mail) => {
      await sending.during?.();
      if (refusing.has(mail.to)) throw new MailRejectedError('宛先がない');
      letters.push(mail);
    },
  },
});
const { mails, rateLimits, userAccounts, users, userSessions, verifications } = schema;
const DAY = 24 * 60 * 60_000;
const MARK = 'signed-in-before';
const newEmail = () => `${randomUUID()}@example.com`;
const lineOf = (): Person => ({ id: `U${randomUUID().replaceAll('-', '')}` });
const userOf = (email: string) => h.db.query.users.findFirst({ where: eq(users.email, email) });
const byId = (id: string) => h.db.query.users.findFirst({ where: eq(users.id, id) });
const noticesTo = (email: string) => letters.filter(({ to }) => to === email);

beforeEach(async () => {
  lineDesk.reset();
  letters.length = 0;
  refusing.clear();
  await h.db.delete(verifications);
  await h.db.delete(rateLimits);
});
afterEach(() => void vi.useRealTimers());

async function setup() {
  const s = signInService(h);
  const [email, next] = [newEmail(), newEmail()];
  const mine = s.browser();
  await mine.login(email);
  const id = (await userOf(email))?.id ?? '';
  type Browser = typeof mine;
  const codeTo = (to: string) => s.sent.findLast((one) => one.email === to)?.code ?? '';
  const ask = async (to = next, b: Browser = mine) =>
    (await b.request('POST', '/app/me/email/code', { email: to })).status;
  /** 省いた番号には、届いたものを入れる。 */
  const change = (
    { code = codeTo(email), newCode = codeTo(next) }: { code?: string; newCode?: string } = {},
    b: Browser = mine,
  ) => b.request('POST', '/app/me/email', { code, newCode });
  const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');
  return { ...s, email, next, mine, id, codeTo, ask, change, wrong };
}

describe('アドレスを変える', () => {
  test('TC-254-01: 前と新しいアドレスの番号を両方入れると変わり、ほかの端末とゲームのトークンが切れ、両方に知らせる', async () => {
    const t = await setup();
    const other = t.browser();
    await other.login(t.email);
    const line = lineOf();
    await h.db.insert(userAccounts).values({ userId: t.id, provider: 'line', accountId: line.id });
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id, t.id);
    await h.core.verifySession(player.token, GAME_ORIGIN);

    expect(await t.ask(` ${t.next.toUpperCase()} `)).toBe(204);
    expect(t.sent.slice(-2)).toMatchObject([
      { email: t.email, before: 'changing' },
      { email: t.next, before: 'changing_to' },
    ]);
    expect(t.codeTo(t.email)).not.toBe('');
    // 片方だけでは変わらない。
    for (const half of [{ newCode: '' }, { code: '' }])
      expect((await t.change(half)).status).toBe(400);
    expect((await t.mine.me())?.email).toBe(t.email);

    expect((await t.change()).status).toBe(204);
    expect((await t.mine.me())?.email).toBe(t.next);
    expect(await byId(t.id)).toMatchObject({ email: t.next, emailVerified: true });
    expect(await other.me()).toBeNull();
    await expect(h.core.verifySession(player.token, GAME_ORIGIN)).rejects.toThrow();
    // つないだ SSO は残る。
    const back = t.browser();
    await back.come('line', line);
    expect((await back.me())?.email).toBe(t.next);

    await h.core.deliverMails();
    const [[before], [after]] = [noticesTo(t.email), noticesTo(t.next)];
    expect(before?.text).toContain('アドレスは、こちらでは元に戻せません');
    expect(before?.text).toContain('つないだLINEやGoogle');
    expect(before?.text).not.toContain(t.next);
    expect(after?.text).not.toContain(t.email);
    expect([noticesTo(t.email), noticesTo(t.next)].map(({ length }) => length)).toEqual([1, 1]);
    for (const mail of [before, after]) {
      expect(mail?.subject).toContain('メールアドレスを変更しました / ');
      for (const part of ['日本時間', 'Japan time']) expect(mail?.text).toContain(part);
    }
    // 送り終えたら、前のアドレスはどこにも残さない。
    const rows = await h.db.select().from(mails).where(eq(mails.userId, t.id));
    expect(JSON.stringify(rows)).not.toContain(t.email);
  });

  test('TC-254-02: 番号は、頼んだログインでアドレスを変えるときだけ、1回使える', async () => {
    const t = await setup();
    const other = t.browser();
    await other.login(t.email);
    await t.ask();
    const [code, newCode] = [t.codeTo(t.email), t.codeTo(t.next)];
    // 入れ替えても、ほかの端末からも使えない。
    if (code !== newCode)
      expect((await t.change({ code: newCode, newCode: code })).status).toBe(400);
    expect((await t.change({ code, newCode }, other)).status).toBe(400);
    // 変えるための番号では、退会もログインもできない。
    for (const given of [code, newCode])
      expect((await t.mine.request('POST', '/app/me/leave', { code: given })).status).toBe(400);
    for (const email of [t.email, t.next])
      expect(
        (await t.browser().post('sign-in/email-otp', { email, otp: t.codeTo(email) })).ok,
      ).toBe(false);
    // ログイン、退会、外すための番号では変えられない。
    const purposes: (() => Promise<unknown>)[] = [
      () =>
        t.browser().post('email-otp/send-verification-otp', { email: t.email, type: 'sign-in' }),
      () => t.mine.request('POST', '/app/me/leave/code'),
      () => t.mine.request('POST', '/app/me/unlink/code'),
    ];
    for (const send of purposes) {
      await h.db.delete(rateLimits);
      await t.ask();
      const right = t.codeTo(t.next);
      await send();
      const given = t.codeTo(t.email);
      expect((await t.change({ code: given, newCode: right })).status).toBe(400);
    }
    expect((await t.mine.me())?.email).toBe(t.email);
    await h.db.delete(rateLimits);
    await t.ask();
    const last = { code: t.codeTo(t.email), newCode: t.codeTo(t.next) };
    expect((await t.change(last)).status).toBe(204);
    expect((await t.change(last)).status).toBe(400);
  });

  test('TC-254-03: 変えたあとに前のアドレスで入ると、新しい会員になる。新しいアドレスでは、前の会員に入れる', async () => {
    const t = await setup();
    await t.ask();
    await t.change();
    const old = t.browser();
    expect((await old.login(t.email)).ok).toBe(true);
    expect((await userOf(t.email))?.id).not.toBe(t.id);
    const fresh = t.browser();
    await fresh.login(t.next);
    expect((await userOf(t.next))?.id).toBe(t.id);
    expect((await fresh.me())?.email).toBe(t.next);
  });

  test('TC-254-04: 前のアドレスの番号がなければ変えられない。つないで10日の SSO で入り直しても同じ', async () => {
    const t = await setup();
    const line = lineOf();
    await h.db.insert(userAccounts).values({
      ...{ userId: t.id, provider: 'line', accountId: line.id },
      createdAt: new Date(Date.now() - 10 * DAY),
    });
    const theirs = t.browser();
    await theirs.come('line', line);
    expect(await t.ask(t.next, theirs)).toBe(204);
    const newCode = t.codeTo(t.next);
    for (const code of ['', newCode, t.wrong(t.codeTo(t.email))])
      expect((await t.change({ code, newCode }, theirs)).status).toBe(400);
    const started = await theirs.request('POST', '/app/me/leave/sso', { provider: 'line' });
    expect(started.status).toBe(200);
    expect((await t.change({ code: '', newCode }, theirs)).status).toBe(400);
    expect((await byId(t.id))?.email).toBe(t.email);
  });

  test('TC-254-05: ほかの会員が使っているアドレスは、番号が両方合ったあとでだけ断る', async () => {
    const t = await setup();
    await h.newUser({ email: t.next });
    expect(await t.ask()).toBe(204);
    const said = async (response: Response) =>
      ((await response.json()) as { error: { message: string } }).error.message;
    expect(await said(await t.change({ newCode: t.wrong(t.codeTo(t.next)) }))).not.toContain(
      '使えません',
    );
    const refused = await t.change();
    expect(refused.status).toBe(409);
    expect(await said(refused)).toContain('このアドレスは使えません');
    expect((await t.mine.me())?.email).toBe(t.email);
    // 使った番号は、もう使えない。
    expect((await t.change()).status).toBe(400);
  });

  test('TC-254-06: どちらの番号が違うかが分かる。3回間違えた番号は、合っていても使えない', async () => {
    const t = await setup();
    await t.ask();
    const [code, newCode] = [t.codeTo(t.email), t.codeTo(t.next)];
    const said = async (given: Parameters<typeof t.change>[0]) =>
      ((await (await t.change(given)).json()) as { error: { message: string } }).error.message;
    expect(await said({ code: t.wrong(code), newCode })).toMatch(/^いまのアドレス/);
    for (let times = 0; times < 3; times += 1)
      expect(await said({ code, newCode: t.wrong(newCode) })).toMatch(/^新しいアドレス.*違います/);
    expect(await said({ code, newCode })).toContain(
      '3回間違えたため、新しいアドレスに届いた確認コードは使えなくなりました',
    );
    await t.ask();
    expect((await t.change()).status).toBe(204);
  });

  test('TC-254-07: 形の違うアドレス、いまと同じアドレス、ログインしていない人には、送らない', async () => {
    const t = await setup();
    const count = t.sent.length;
    for (const bad of ['', 'x', 'a b@example.com', t.email, t.email.toUpperCase()])
      expect(await t.ask(bad)).toBe(400);
    expect(await t.ask(t.next, t.browser())).toBe(401);
    expect((await t.change({}, t.browser())).status).toBe(401);
    expect(t.sent).toHaveLength(count);
  });

  test('TC-254-08: 送るのは、ほかの操作の番号と合わせて1つのログインで1日5回まで。新しいアドレスには、そのアドレスのログインの番号と合わせて数える', async () => {
    const t = await setup();
    for (let times = 0; times < 2; times += 1) await t.mine.request('POST', '/app/me/leave/code');
    for (let times = 0; times < 3; times += 1) expect(await t.ask(newEmail())).toBe(204);
    expect(await t.ask(newEmail())).toBe(429);

    const busy = await setup();
    for (let times = 0; times < 5; times += 1)
      await busy.browser().post('email-otp/send-verification-otp', {
        ...{ email: busy.next, type: 'sign-in' },
      });
    const count = busy.sent.length;
    expect(await busy.ask()).toBe(429);
    expect(busy.sent).toHaveLength(count);
    // 断った分は数えない。
    for (let times = 0; times < 5; times += 1) expect(await busy.ask(newEmail())).toBe(204);

    // 新しいアドレスに送る分は、同じ接続元から頼めるログインの番号と合わせて数える。購入があっても同じ。
    const near = signInService(h, [], undefined, undefined, {
      clientIp: () => '203.0.113.7',
      hasBought: () => Promise.resolve(true),
    });
    const one = near.browser();
    await one.login(newEmail());
    const askNear = async () =>
      (await one.request('POST', '/app/me/email/code', { email: newEmail() })).status;
    expect(await askNear()).toBe(204);
    await h.db.update(rateLimits).set({ count: 30 }).where(like(rateLimits.key, 'ip:%'));
    expect(await askNear()).toBe(429);
  });

  test('TC-254-09: 変えたあとは、前のアドレスで作った印では、新しいアドレスの分を使えない。変えたブラウザには新しい印を渡す', async () => {
    const t = await setup();
    const other = t.browser();
    await other.login(t.email);
    const before = t.mine.cookies.get(MARK) ?? '';
    await t.ask();
    expect((await t.change()).status).toBe(204);
    await h.db.update(rateLimits).set({ count: 1_000 }).where(like(rateLimits.key, 'email:%'));
    const askLogin = async (b: typeof t.mine) =>
      (await b.post('email-otp/send-verification-otp', { email: t.next, type: 'sign-in' })).status;
    const old = t.browser();
    old.cookies.set(MARK, before);
    expect([await askLogin(old), await askLogin(other)]).toEqual([429, 429]);
    for (let times = 0; times < 10; times += 1) expect(await askLogin(t.mine)).toBe(200);
    expect(await askLogin(t.mine)).toBe(429);
  });

  test('TC-254-10: 変えると、前のアドレスに送ってあった番号は、どれも使えなくなる', async () => {
    const t = await setup();
    const waiting = t.browser();
    await waiting.post('email-otp/send-verification-otp', { email: t.email, type: 'sign-in' });
    const login = t.codeTo(t.email);
    const other = t.browser();
    await other.login(t.email);
    await other.request('POST', '/app/me/leave/code');
    await t.ask();
    expect((await t.change()).status).toBe(204);
    const answer = await waiting.post('sign-in/email-otp', { email: t.email, otp: login });
    expect(answer.ok).toBe(false);
    expect(await userOf(t.email)).toBeUndefined();
    expect(await h.db.select().from(verifications)).toEqual([]);
  });

  test('TC-254-11: 宛先がないと断られていた会員も、変えればまた知らせが届く。前のアドレスに届かなくても、新しいアドレスは止めない', async () => {
    const t = await setup();
    await h.db.update(users).set({ mailBlockedAt: new Date() }).where(eq(users.id, t.id));
    await t.ask();
    expect((await t.change()).status).toBe(204);
    refusing.add(t.email);
    await h.core.deliverMails();
    expect((await byId(t.id))?.mailBlockedAt).toBeNull();
    expect(noticesTo(t.next)).toHaveLength(1);
    const rows = await h.db.select().from(mails).where(eq(mails.userId, t.id));
    expect(rows.map(({ status }) => status).sort()).toEqual(['failed', 'sent']);
    expect(JSON.stringify(rows)).not.toContain(t.email);
  });

  test('TC-254-23: 変える前から送っていた知らせが断られても、新しいアドレスは止めない', async () => {
    const t = await setup();
    await h.core.postLinked(h.db, { userId: t.id, provider: 'line' });
    await t.ask();
    refusing.add(t.email);
    sending.during = async () => {
      sending.during = null;
      expect((await t.change()).status).toBe(204);
    };
    await h.core.deliverMails();
    expect((await byId(t.id))?.mailBlockedAt).toBeNull();
    expect(noticesTo(t.next)).toHaveLength(1);
  });

  test('TC-254-24: 前のアドレスへの知らせが届かなかったときは、運営に「もう一度送る」を出さない', async () => {
    const t = await setup();
    await t.ask();
    await t.change();
    refusing.add(t.email);
    await h.core.deliverMails();
    const todo = (await h.core.listTodos()).find(
      (one) => one.kind === 'mail' && one.memberId === t.id,
    );
    expect(todo).toMatchObject({ letter: 'email_changed', canRetry: false });
  });

  test('TC-254-12: 退会すると、変える途中の番号も、送る前の前のアドレスも残らない', async () => {
    const t = await setup();
    await t.ask();
    await h.core.deleteMe(t.id);
    expect(await h.db.select().from(verifications)).toEqual([]);

    const other = await setup();
    await other.ask();
    expect((await other.change()).status).toBe(204);
    await h.core.deleteMe(other.id);
    const rows = await h.db.select().from(mails).where(eq(mails.userId, other.id));
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain(other.email);
    await h.core.deliverMails();
    expect([...noticesTo(other.email), ...noticesTo(other.next)]).toEqual([]);
  });

  test('TC-254-13: 変える、外す、退会する、すべての端末でログアウトするのを同時に頼んでも、1つずつ進み、待ち合って止まらない', async () => {
    for (let times = 0; times < 3; times += 1) {
      const t = await setup();
      const [row] = await h.db
        .insert(userAccounts)
        .values({ userId: t.id, provider: 'line', accountId: lineOf().id })
        .returning();
      const [second, third] = [t.browser(), t.browser()];
      for (const b of [second, third]) await b.login(t.email);
      await t.ask();
      const change = { code: t.codeTo(t.email), newCode: t.codeTo(t.next) };
      await second.request('POST', '/app/me/unlink/code');
      const unlinking = t.codeTo(t.email);
      await third.request('POST', '/app/me/leave/code');
      const leaving = t.codeTo(t.email);
      const answers = await Promise.all([
        t.change(change),
        t.change(change),
        second.request('POST', '/app/me/unlink', { link: row?.id, code: unlinking }),
        third.request('POST', '/app/me/leave', { code: leaving }),
      ]);
      expect(answers.filter(({ status }) => status >= 500 || status === 404)).toEqual([]);
      // どれかが済むと、ほかの端末のログインが切れるので、終わるのは1つだけ。
      expect(answers.filter(({ status }) => status === 204)).toHaveLength(1);
    }
  });

  test('TC-254-25: 開発者では、口座の処理が済むのを待ってから変わり、待ち合って止まらない', async () => {
    const t = await setup();
    const { id } = await h.core.registerDeveloper(t.id, 'テスト開発者');
    await t.ask();
    let isOver = false;
    const changing = await h.db.transaction(async (tx) => {
      const mine = eq(schema.developers.id, id);
      await tx.select().from(schema.developers).where(mine).for('no key update');
      const asked = t.change().finally(() => (isOver = true));
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(isOver).toBe(false);
      // 口座の処理が、そのまま開発者への知らせを書ける。
      const letter = { kind: 'bank_changed' as const, held: false };
      await tx.insert(mails).values({ userId: t.id, letter, key: randomUUID() });
      return { asked };
    });
    expect((await changing.asked).status).toBe(204);
  });

  test('TC-254-26: 変えている間に、前のアドレスのGoogleでログインしても、つながらない', async () => {
    const t = await setup();
    const email = `${randomUUID()}@gmail.com`;
    await h.db.update(users).set({ email }).where(eq(users.id, t.id));
    await t.ask();
    const change = { code: t.codeTo(email), newCode: t.codeTo(t.next) };
    const person = { sub: randomUUID(), email, email_verified: true };
    const post = h.core.postLinked.bind(h.core);
    const spy = vi.spyOn(h.core, 'postLinked').mockImplementationOnce(async (tx, link) => {
      await post(tx, link);
      expect((await t.change(change)).status).toBe(204);
    });
    const google = t.browser();
    await google.come('google', person);
    spy.mockRestore();
    expect(await google.me()).toBeNull();
    expect(await h.db.$count(userAccounts, eq(userAccounts.userId, t.id))).toBe(0);
    // もう一度入ると、新しい会員になる。
    await google.come('google', person);
    expect((await google.me())?.email).toBe(email);
    expect((await userOf(email))?.id).not.toBe(t.id);
  });

  test('TC-254-14: 同じアドレスに2人が同時に変えても、変わるのは1人だけ', async () => {
    const [a, b] = [await setup(), await setup()];
    for (const t of [a, b]) expect(await t.ask(a.next)).toBe(204);
    const answers = await Promise.all([a.change(), b.change({ newCode: b.codeTo(a.next) })]);
    expect(answers.map(({ status }) => status).sort()).toEqual([204, 409]);
    expect(await h.db.$count(users, eq(users.email, a.next))).toBe(1);
  });

  test('TC-254-15: メールを送れなければ、そう答える。ログインを確かめる部品がなければ、変えられない', async () => {
    const t = await setup();
    t.outage.mail = true;
    expect(await t.ask()).toBe(503);
    const { createApp } = await import('@game-api/api');
    const app = createApp({
      ...{ countryOf: () => 'JP', core: h.core, serviceOrigin: 'https://pay.test' },
      auth: { authenticate: () => t.id },
    });
    const ask = async (path: string, body: unknown) =>
      (
        await app.request(`https://pay.test${path}`, {
          ...{ method: 'POST', body: JSON.stringify(body) },
          headers: { origin: 'https://pay.test', 'content-type': 'application/json' },
        })
      ).status;
    expect(await ask('/app/me/email/code', { email: t.next })).toBe(503);
    expect(await ask('/app/me/email', { code: '123456', newCode: '123456' })).toBe(400);
    expect((await byId(t.id))?.email).toBe(t.email);
  });
});

test('TC-254-16: 番号のメールには、メールアドレスを変えるためのものだと書く。番号は件名に書かない', async () => {
  const input = { code: '482715', minutes: 5, origin: 'https://pay.test' };
  const sender = { serviceName: { ja: '見本', en: 'Sample' }, contact: 'help@pay.test' };
  for (const before of ['changing', 'changing_to'] as const) {
    for (const [lang, word] of [
      ['ja', 'メールアドレスを変えるための確認コード'],
      ['en', 'change your email address'],
    ] as const) {
      const { subject, text } = writeLoginCode({ ...input, before }, sender, lang);
      expect(subject).toContain(word);
      expect(subject).not.toContain(input.code);
      for (const part of [input.code, `${input.origin}/`]) expect(text).toContain(part);
      const sent: Mail[] = [];
      const send = codeSender({ send: (mail) => Promise.resolve(void sent.push(mail)) }, 'x');
      await send({ ...input, email: 'a@example.com', lang, before });
      expect(sent[0]?.subject).toContain(word);
    }
  }
});

describe('マイページ', () => {
  async function screen({ linked = false, developer = false, hasSso = true } = {}) {
    const s = createService(h, { sso: hasSso ? ['line', 'google'] : [] });
    const [email, next] = [newEmail(), newEmail()];
    const userId = await h.newUser({ email });
    if (linked)
      await h.db.insert(userAccounts).values({
        ...{ userId, provider: 'line', accountId: String(randomInt(1, 1_000_000_000)) },
      });
    if (developer) await h.core.registerDeveloper(userId, 'テスト開発者');
    const device = s.device();
    await device.logIn(email);
    const page = await device.openAccount();
    await page.see('ログイン方法');
    return { ...s, email, next, userId, page };
  }

  test('TC-254-17: 新しいアドレスを入れて番号を送り、両方を入れると変わる', async () => {
    const t = await screen();
    await t.page.press('メールアドレスを変更');
    const asked = await t.page.see('いまのアドレスで受け取れないと、変更できません');
    expect(asked).toContain('使えなくなる予定があれば、その前に変更してください');
    expect(asked).toContain('保存したカード');
    expect(asked).not.toContain('Stripe');
    await t.page.type('new-email', t.email);
    await t.page.press('確認コードを送る');
    await t.page.see('いまと同じアドレスです');
    await t.page.type('new-email', t.next);
    await t.page.press('確認コードを送る');
    const sent = await t.page.see(`${t.next} に届いた6桁の番号`);
    expect(sent).toContain(`${t.email} に届いた6桁の番号`);
    const fill = async () => {
      await t.page.type('recheck-code', t.recheckCodes.get(t.email) ?? '');
      await t.page.type('new-code', t.recheckCodes.get(t.next) ?? '');
    };
    await t.page.press('もう一度送る');
    await t.page.see('新しい確認コードを送りました');
    await fill();
    await t.page.press('アドレスを変更する');
    const done = await t.page.see('メールアドレスを変更しました');
    expect(done).toContain(`確認コード: ${t.next}`);
    expect((await byId(t.userId))?.email).toBe(t.next);
  });

  test('TC-254-18: 番号が違えば欄を残し、読み直したあとでも、届いた番号を入れて続けられる', async () => {
    const t = await screen();
    await t.page.press('メールアドレスを変更');
    await t.page.type('new-email', t.next);
    await t.page.press('確認コードを送る');
    await t.page.see(`${t.next} に届いた6桁の番号`);
    const [code, newCode] = [t.recheckCodes.get(t.email), t.recheckCodes.get(t.next)];
    await t.page.press('やめておく');
    await t.page.press('メールアドレスを変更');
    await t.page.press('届いた確認コードを入力する');
    await t.page.see('新しいアドレスに届いた確認コード');
    await t.page.type('recheck-code', code ?? '');
    await t.page.type('new-code', '');
    await t.page.press('アドレスを変更する');
    expect((await byId(t.userId))?.email).toBe(t.email);
    await t.page.type('new-code', newCode ?? '');
    // 変わった返事だけが届かなかった。
    const real = h.core.changeEmail.bind(h.core);
    const spy = vi.spyOn(h.core, 'changeEmail').mockImplementationOnce(async (...given) => {
      await real(...given);
      throw new Error('届かない');
    });
    await t.page.press('アドレスを変更する');
    await t.page.see('メールアドレスを変更しました');
    spy.mockRestore();
  });

  test('TC-254-19: SSO をつないでいない人には、つなぐよう勧める。SSO のないサービスでは勧めない。開発者には、振込の連絡先は変わらないと書く', async () => {
    const t = await screen({ developer: true });
    const shown = t.page.document.body.textContent;
    expect(shown).toContain('メールが使えなくなってもログインできるように');
    expect(shown).toContain('LINEかGoogle');
    await t.page.press('メールアドレスを変更');
    await t.page.see('Stripeに登録した連絡先は変わりません');

    const linked = await screen({ linked: true });
    expect(linked.page.document.body.textContent).not.toContain('メールが使えなくなっても');
    const without = await screen({ hasSso: false });
    expect(without.page.document.body.textContent).not.toContain('メールが使えなくなっても');
  });
});

test('TC-254-20: 変えるのを待つ間に、止められたか、ログアウトしたか、退会した会員は、変えられない', async () => {
  for (const stop of [
    (id: string) => h.db.update(users).set({ status: 'suspended' }).where(eq(users.id, id)),
    (id: string) => h.db.delete(userSessions).where(eq(userSessions.userId, id)),
    (id: string) => h.core.deleteMe(id),
  ]) {
    const t = await setup();
    await t.ask();
    const real = h.core.changeEmail.bind(h.core);
    const spy = vi.spyOn(h.core, 'changeEmail').mockImplementationOnce(async (...given) => {
      await stop(t.id);
      return real(...given);
    });
    expect((await t.change()).ok).toBe(false);
    spy.mockRestore();
    expect(await userOf(t.next)).toBeUndefined();
    expect(
      await h.db.$count(mails, and(eq(mails.userId, t.id), like(mails.key, 'email_changed:%'))),
    ).toBe(0);
  }
});

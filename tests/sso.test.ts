import { createHash, randomInt, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { schema } from '@game-api/db';
import { SDK_PATH, type SignInProvider } from '@game-api/contracts';
import { GAME_ORIGIN, SERVICE_URL, TERMS_VERSION, useHarness } from './support/harness.ts';
import { CardPayments, createService } from './support/service.ts';
import { signInService } from './support/sign-in.ts';
import { lineAnswers, lineDesk, type Person } from './support/sso.ts';

const h = await useHarness({ providers: [new CardPayments({ secret: 'test-secret' })] });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const { consents, userAccounts, users, userSessions, verifications } = schema;
const newEmail = () => `${randomUUID()}@example.com`;
/** LINE の番号は、大文字の U で始まる。 */
const someone = (provider: SignInProvider): Person => ({
  id: provider === 'line' ? `U${randomUUID().replaceAll('-', '')}` : String(randomInt(1, 2 ** 40)),
});
const userOf = (email: string) => h.db.query.users.findFirst({ where: eq(users.email, email) });
const wrong = (code: string) => (code === '000000' ? '111111' : '000000');
const COOKIE = '__Host-linking';
const others = ['line', 'github'] as const;

const service = (...options: [formerOrigins?: string[], serviceOrigin?: string]) =>
  signInService(h, ...options);

/** work の間だけ、LINE につながる。 */
const online = async <T>(work: () => Promise<T>) => {
  vi.stubGlobal('fetch', (asked: string, init?: RequestInit) =>
    Promise.resolve(lineAnswers(asked, init)),
  );
  try {
    return await work();
  } finally {
    vi.unstubAllGlobals();
  }
};

describe('LINE と GitHub を、会員につなぐ', () => {
  test('TC-197-03: 初めての人は、確かめたアドレスの会員になる。次からは、確認コードなしで入れる', async () => {
    for (const provider of others) {
      const { browser, sent, told, reasonOf } = service();
      const [b, person, email] = [browser(), someone(provider), newEmail()];
      expect((await b.come(provider, person)).to).toBe(`/pay/signed-in?link=${provider}`);
      expect(await b.me()).toBeNull();
      const token = b.cookies.get(COOKIE) ?? '';
      expect((await b.post('link/code', { email: ` ${email.toUpperCase()} ` })).status).toBe(200);
      expect(sent).toMatchObject([{ email, linking: provider }]);
      expect((await b.post('link', { otp: sent[0]?.code })).status).toBe(200);
      expect(await b.me()).toMatchObject({ email });
      expect(b.cookies.has(COOKIE)).toBe(false);
      // 済んだ控えは、写しておいても使えない。会員になったばかりの人に、新しい端末の知らせは送らない。
      b.cookies.set(COOKIE, token);
      expect(await reasonOf(await b.post('link/code', { email }))).toEqual([410, 'LINK_EXPIRED']);
      expect(told).toEqual([]);
      const user = await userOf(email);
      const agreed = await h.db
        .select()
        .from(consents)
        .where(eq(consents.userId, user?.id ?? ''));
      expect(agreed).toMatchObject([{ role: 'member', version: TERMS_VERSION }]);

      const second = browser();
      expect((await second.come(provider, person)).to).toBe('/signed-in');
      expect(await second.me()).toMatchObject({ email });
      expect(sent).toHaveLength(1);
      // 1つの番号は、1つの会員だけにつながっている。
      const accounts = await h.db
        .select()
        .from(userAccounts)
        .where(eq(userAccounts.accountId, person.id));
      expect(accounts).toMatchObject([{ userId: user?.id, provider }]);
    }
  });

  test('TC-197-04: いる会員のアドレスを入れても、確認コードが合うまでは入れない。合えば、前の会員につながる', async () => {
    for (const provider of others) {
      const { browser, sent, told, reasonOf } = service();
      const [email, b] = [newEmail(), browser()];
      await browser().login(email);
      const id = (await userOf(email))?.id;
      // 相手がアドレスを渡してきても、使わない。
      const person = { ...someone(provider), extra: { email, email_verified: true } };
      expect((await b.come(provider, person)).to).toBe(`/pay/signed-in?link=${provider}`);
      expect(await b.me()).toBeNull();
      await b.post('link/code', { email });
      const code = sent.at(-1)?.code ?? '';
      const answer = await b.post('link', { otp: wrong(code) });
      expect(await reasonOf(answer)).toEqual([400, 'INVALID_OTP']);
      expect(await b.me()).toBeNull();
      expect((await b.post('link', { otp: code })).status).toBe(200);
      expect(await b.me()).toMatchObject({ email });
      expect((await userOf(email))?.id).toBe(id);
      // 初めて使うブラウザからなので、本人に知らせる。
      expect(told).toEqual([id]);
    }
  });

  test('TC-197-05: ログインの確認コードではつなげず、つなぐための確認コードではログインできない', async () => {
    const { browser, sent, reasonOf } = service();
    const [email, b] = [newEmail(), browser()];
    await b.come('line', someone('line'));
    await b.post('email-otp/send-verification-otp', { email, type: 'sign-in' });
    const forLogin = sent.at(-1)?.code ?? '';
    expect(await reasonOf(await b.post('link', { otp: forLogin }))).toEqual([400, 'OTP_EXPIRED']);
    await b.post('link/code', { email });
    const forLink = sent.at(-1)?.code ?? '';
    if (forLogin !== forLink) {
      expect((await b.post('link', { otp: forLogin })).ok).toBe(false);
      expect((await b.post('sign-in/email-otp', { email, otp: forLink })).ok).toBe(false);
    }
    expect(await b.me()).toBeNull();
    expect((await b.post('sign-in/email-otp', { email, otp: forLogin })).ok).toBe(true);
  });

  test('TC-197-06: 途中の控えは、始めたブラウザだけが使え、画面のプログラムからは読めない', async () => {
    const { browser, sent, reasonOf } = service();
    const [mine, other, email] = [browser(), browser(), newEmail()];
    const { response } = await mine.come('github', someone('github'));
    const cookie = response.headers
      .getSetCookie()
      .find((line) => line.startsWith('__Host-linking='));
    for (const said of ['Path=/', 'Max-Age=600', 'HttpOnly', 'SameSite=Lax', 'Secure'])
      expect(cookie?.split('; ')).toContain(said);
    await mine.post('link/code', { email });
    const { code } = sent.at(-1) ?? {};
    for (const [path, body] of [
      ['link/code', { email }],
      ['link', { otp: code }],
    ] as const)
      expect(await reasonOf(await other.post(path, body))).toEqual([410, 'LINK_EXPIRED']);
    // 控えの置き場所を見た人にも、使える値を渡さない。
    const rows = await h.db.select().from(verifications);
    const kept = JSON.stringify(rows);
    expect(kept).toContain('linking:');
    expect(kept).not.toContain(mine.cookies.get(COOKIE));
    expect(kept).not.toContain(`"${code}"`);
    // 自分も途中の人なら、相手の確認コードを入れても、相手の会員にはつながらない。
    await other.come('github', someone('github'));
    await other.post('link/code', { email: newEmail() });
    if (sent.at(-1)?.code !== code)
      expect(await reasonOf(await other.post('link', { otp: code }))).toEqual([400, 'INVALID_OTP']);
    expect(await other.me()).toBeNull();
  });

  test('TC-197-07: 3回間違えるか、5分が過ぎると、その確認コードは使えない。10分が過ぎると、はじめからになる', async () => {
    const { browser, sent, reasonOf } = service();
    const [b, email] = [browser(), newEmail()];
    await b.come('line', someone('line'));
    await b.post('link/code', { email });
    const code = sent.at(-1)?.code ?? '';
    for (let i = 0; i < 3; i += 1) await b.post('link', { otp: wrong(code) });
    expect(await reasonOf(await b.post('link', { otp: code }))).toEqual([403, 'TOO_MANY_ATTEMPTS']);
    await b.post('link/code', { email });
    const fresh = sent.at(-1)?.code ?? '';
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: start + 5 * 60_000 + 1_000 });
    expect(await reasonOf(await b.post('link', { otp: fresh }))).toEqual([400, 'OTP_EXPIRED']);
    vi.setSystemTime(start + 10 * 60_000 + 1_000);
    const late = await b.post('link/code', { email });
    expect(await reasonOf(late)).toEqual([410, 'LINK_EXPIRED']);
    vi.useRealTimers();
    expect(await userOf(email)).toBeUndefined();
  });

  test('TC-197-08: やめたら、控えをその場で消す', async () => {
    const { browser, sent, reasonOf } = service();
    const [b, email] = [browser(), newEmail()];
    const count = async () => (await h.db.select().from(verifications)).length;
    const before = await count();
    await b.come('line', someone('line'));
    await b.post('link/code', { email });
    expect(await count()).toBe(before + 1);
    const token = b.cookies.get(COOKIE) ?? '';
    expect((await online(() => b.post('link/cancel'))).status).toBe(200);
    expect(b.cookies.has(COOKIE)).toBe(false);
    expect(await count()).toBe(before);
    b.cookies.set(COOKIE, token);
    const answer = await b.post('link', { otp: sent.at(-1)?.code });
    expect(await reasonOf(answer)).toEqual([410, 'LINK_EXPIRED']);
  });

  test('TC-197-09: 使えない会員にはつながず、控えも消す', async () => {
    const { browser, sent, reasonOf } = service();
    const [b, email, person] = [browser(), newEmail(), someone('line')];
    await browser().login(email);
    await h.db.update(users).set({ status: 'suspended' }).where(eq(users.email, email));
    await b.come('line', person);
    // 止まっていることは、確認コードが合うまで教えない。
    expect((await b.post('link/code', { email })).status).toBe(200);
    const otp = sent.at(-1)?.code;
    const refused = await online(() => b.post('link', { otp }));
    expect(await reasonOf(refused)).toEqual([403, 'ACCOUNT_NOT_USABLE']);
    expect(await reasonOf(await b.post('link', { otp }))).toEqual([410, 'LINK_EXPIRED']);
    const linked = await h.db
      .select()
      .from(userAccounts)
      .where(eq(userAccounts.accountId, person.id));
    expect(linked).toEqual([]);
  });

  test('TC-197-10: 同じ番号を2つの会員につなげない。断ったとき、作りかけの会員も残さない', async () => {
    const { browser, sent, reasonOf } = service();
    const person = someone('github');
    const [first, late] = [browser(), browser()];
    const [mine, unused] = [newEmail(), newEmail()];
    // 2つのブラウザで、同時に始める。
    await first.come('github', person);
    await late.come('github', person);
    await first.post('link/code', { email: mine });
    await first.post('link', { otp: sent.at(-1)?.code });
    await late.post('link/code', { email: unused });
    const answer = await late.post('link', { otp: sent.at(-1)?.code });
    expect(await reasonOf(answer)).toEqual([409, 'ALREADY_LINKED']);
    expect(await userOf(unused)).toBeUndefined();
    expect(await late.me()).toBeNull();
    // 同じ会員のアドレスなら、そのまま入れる。
    await late.post('link/code', { email: mine });
    expect((await late.post('link', { otp: sent.at(-1)?.code })).status).toBe(200);
    expect(await late.me()).toMatchObject({ email: mine });
  });

  test('TC-197-11: 確認コードを送る回数は、ログインの分と合わせて数える', async () => {
    const { browser, sent, reasonOf } = service();
    const [b, email] = [browser(), newEmail()];
    await b.come('line', someone('line'));
    for (let i = 0; i < 2; i += 1)
      await b.post('email-otp/send-verification-otp', { email, type: 'sign-in' });
    for (let i = 0; i < 3; i += 1) await b.post('link/code', { email });
    expect(sent).toHaveLength(5);
    const refused = await b.post('link/code', { email });
    expect(await reasonOf(refused)).toEqual([429, 'TOO_MANY_CODES']);
    const login = await b.post('email-otp/send-verification-otp', { email, type: 'sign-in' });
    expect(await reasonOf(login)).toEqual([429, 'TOO_MANY_CODES']);
  });

  test('TC-197-12: 名前もアドレスもトークンも、受け取っても残さない', async () => {
    for (const provider of others) {
      const { browser, sent } = service();
      const [b, email] = [browser(), newEmail()];
      const extra = {
        ...{ name: '本名 太郎', picture: 'https://example.com/face.png', login: 'taro-honmyo' },
        ...{ email: 'not-asked@example.com', avatar_url: 'https://example.com/face.png' },
      };
      await b.come(provider, { ...someone(provider), extra });
      await b.post('link/code', { email });
      await b.post('link', { otp: sent.at(-1)?.code });
      const user = await userOf(email);
      const mine = [
        user,
        await h.db
          .select()
          .from(userAccounts)
          .where(eq(userAccounts.userId, user?.id ?? '')),
        await h.db
          .select()
          .from(userSessions)
          .where(eq(userSessions.userId, user?.id ?? '')),
        await h.db.select().from(verifications),
      ];
      expect(JSON.stringify(mine)).not.toMatch(/本名|honmyo|face\.png|not-asked|secret-access/);
    }
  });

  test('TC-197-13: 続きの分からない戻り方をしても、小窓を取り残さずに元の画面へ戻す', async () => {
    const { browser } = service();
    for (const provider of ['google', ...others]) {
      const response = await browser().request(
        'GET',
        `/auth/callback/${provider}?code=unknown&state=unknown`,
      );
      expect(response.status).toBe(302);
      const to = new URL(response.headers.get('location') ?? '', SERVICE_URL);
      expect(to.origin + to.pathname).toBe(`${SERVICE_URL}/pay/signed-in`);
      expect(to.searchParams.has('link')).toBe(false);
    }
  });
  test('TC-197-01: アドレスは、ログインと同じ決まりで確かめる', async () => {
    const { browser, sent, reasonOf } = service();
    const b = browser();
    await b.come('line', someone('line'));
    for (const email of [
      ...['<v@example.com>', 'v(1)@example.com', '"v"@example.com', 'v@example.com(x.y)'],
      ...['v@ｅxample.com', 'v@example.com\u200b', 'v@example.com\0', 'v', ''],
    ])
      expect(await reasonOf(await b.post('link/code', { email })), email).toEqual([
        400,
        'INVALID_EMAIL',
      ]);
    expect(sent).toEqual([]);
  });

  test('TC-197-02: 使えない会員には、持ち主の分かる Google でもつながない', async () => {
    const { browser } = service();
    const [b, email, sub] = [browser(), `${randomUUID()}@gmail.com`, randomUUID()];
    await browser().login(email);
    await h.db.update(users).set({ status: 'suspended' }).where(eq(users.email, email));
    await b.come('google', { sub, email, email_verified: true });
    expect(await b.me()).toBeNull();
    const linked = await h.db.select().from(userAccounts).where(eq(userAccounts.accountId, sub));
    expect(linked).toEqual([]);
  });

  test('TC-197-21: 番号を送れなければ、そう伝える。前の住所で始めた人には、その住所を画面の住所として知らせる', async () => {
    const former = 'https://former.test';
    const { browser, sent, reasonOf, outage } = service([former]);
    const b = browser(former);
    await b.come('github', someone('github'));
    outage.mail = true;
    const email = newEmail();
    const failed = await b.post('link/code', { email });
    expect(await reasonOf(failed)).toEqual([503, 'CODE_NOT_SENT']);
    outage.mail = false;
    await b.post('link/code', { email });
    expect(sent).toMatchObject([{ email, origin: former }]);
    expect((await b.post('link', { otp: sent[0]?.code })).status).toBe(200);
    expect(await b.me()).toMatchObject({ email });
  });

  test('TC-197-22: まちがった番号を同時に送っても、試せるのは3回まで', async () => {
    const { browser, sent, reasonOf } = service();
    const b = browser();
    await b.come('line', someone('line'));
    await b.post('link/code', { email: newEmail() });
    const otp = wrong(sent.at(-1)?.code ?? '');
    const answers = await Promise.all(
      Array.from({ length: 8 }, async () => reasonOf(await b.post('link', { otp }))),
    );
    expect(answers.filter(([, code]) => code === 'INVALID_OTP')).toHaveLength(3);
    expect(answers.filter(([, code]) => code === 'TOO_MANY_ATTEMPTS')).toHaveLength(5);
  });

  test('TC-197-25: 退会とつなぐのが重なっても、待ち合ったまま止まらない', async () => {
    const { browser, sent } = service();
    for (let i = 0; i < 6; i += 1) {
      const [member, b, email, person] = [browser(), browser(), newEmail(), someone('github')];
      await member.login(email);
      const id = (await userOf(email))?.id ?? '';
      await b.come('github', person);
      await b.post('link/code', { email });
      const otp = sent.at(-1)?.code;
      const [linked, left] = await Promise.all([
        b.post('link', { otp }),
        h.core.deleteMe(id).then(() => 'left'),
      ]);
      expect(left).toBe('left');
      expect([200, 403, 410]).toContain(linked.status);
      // 退会した会員には、つながったまま残らない。
      const kept = await h.db.select().from(userAccounts).where(eq(userAccounts.userId, id));
      expect(kept).toEqual([]);
    }
  });

  test('TC-197-26: 手元の http でも、つなげる', async () => {
    const { browser, sent } = service([], 'http://localhost:8787');
    const b = browser('http://localhost:8787');
    await b.come('line', someone('line'));
    expect(b.cookies.has('linking')).toBe(true);
    const email = newEmail();
    await b.post('link/code', { email });
    expect((await b.post('link', { otp: sent.at(-1)?.code })).status).toBe(200);
    expect(await b.me()).toMatchObject({ email });
  });

  test('TC-197-23: 退会すると、つなぐ途中の控えに入れたアドレスも消える。似たアドレスの人の控えは残る', async () => {
    const { browser, sent } = service();
    const [member, b, near] = [browser(), browser(), browser()];
    const email = newEmail();
    await member.login(email);
    await b.come('line', someone('line'));
    await b.post('link/code', { email });
    await near.come('line', someone('line'));
    await near.post('link/code', { email: `x${email}` });
    await h.core.deleteMe((await userOf(email))?.id ?? '');
    const kept = JSON.stringify(await h.db.select().from(verifications));
    expect(kept).not.toContain(`\\"${email}`);
    expect((await near.post('link', { otp: sent.at(-1)?.code })).status).toBe(200);
  });
});

describe('LINE で始めて、会員にならなかったとき', () => {
  const { lineRevocations } = schema;
  const waiting = () => h.db.select().from(lineRevocations);
  beforeEach(async () => {
    lineDesk.reset();
    await h.db.delete(lineRevocations);
  });

  /** LINE から戻って、確認コードの画面にいる人。 */
  async function setup(provider: SignInProvider = 'line') {
    const s = service();
    const [b, person] = [s.browser(), someone(provider)];
    await b.come(provider, person);
    const sweep = (minutes: number) =>
      online(async () => {
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + minutes * 60_000 });
        await s.auth.revoker.retry().finally(() => vi.useRealTimers());
      });
    const join = async (email: string, from = b) => {
      await from.post('link/code', { email });
      return online(() => from.post('link', { otp: s.sent.at(-1)?.code }));
    };
    return { ...s, b, person, sweep, join };
  }

  test('TC-206-01: 確認コードの画面でやめると、LINE の連携をその場で解除する', async () => {
    const t = await setup();
    const [row] = await waiting();
    // 待っている間も、だれのものか分からず、トークンは読めない。
    expect(JSON.stringify(row)).not.toContain('secret-access');
    expect(JSON.stringify(row)).not.toContain(t.person.id);
    const plain = createHash('sha256').update(t.person.id).digest('base64url');
    expect(row?.holder).not.toBe(plain);
    expect(lineDesk.revoked).toEqual([]);
    expect((await online(() => t.b.post('link/cancel'))).status).toBe(200);
    expect(lineDesk.revoked).toEqual(['secret-access']);
    expect(await waiting()).toEqual([]);
  });

  test('TC-206-02: 会員になったら、トークンをその場で捨て、連携は解除しない', async () => {
    const t = await setup();
    expect((await t.join(newEmail())).status).toBe(200);
    expect(await waiting()).toEqual([]);
    await t.sweep(120);
    expect(lineDesk.revoked).toEqual([]);
  });

  test('TC-206-03: 画面を閉じたままの人の分は、つなげる時間が過ぎてから、見回りで解除する', async () => {
    const t = await setup();
    await t.sweep(34);
    expect(lineDesk.revoked).toEqual([]);
    await t.sweep(37);
    expect(lineDesk.revoked).toEqual(['secret-access']);
    expect(await waiting()).toEqual([]);
  });

  test('TC-206-04: 使えない会員のアドレスを入れた人の連携も、その場で解除する', async () => {
    const t = await setup();
    const email = newEmail();
    await t.browser().login(email);
    await h.db.update(users).set({ status: 'suspended' }).where(eq(users.email, email));
    expect(await t.reasonOf(await t.join(email))).toEqual([403, 'ACCOUNT_NOT_USABLE']);
    expect(lineDesk.revoked).toEqual(['secret-access']);
    expect(await waiting()).toEqual([]);
  });

  test('TC-206-05: その LINE が会員につながったら、ほかのブラウザで途中のままの分も解除しない', async () => {
    const t = await setup();
    const [other, late] = [t.browser(), t.browser()];
    await other.come('line', t.person);
    await late.come('line', t.person);
    expect(await waiting()).toHaveLength(1);
    // 別の人の分は、あとから来ても、つながっても、残しておく。
    await t.browser().come('line', someone('line'));
    expect(await waiting()).toHaveLength(2);
    expect((await t.join(newEmail())).status).toBe(200);
    expect(await waiting()).toHaveLength(1);
    expect(await t.reasonOf(await t.join(newEmail(), late))).toEqual([409, 'ALREADY_LINKED']);
    await online(() => other.post('link/cancel'));
    expect(lineDesk.revoked).toEqual([]);
  });

  test('TC-206-06: LINE が応えなくても、やめられる。解除は、あとの見回りでやり直す', async () => {
    const t = await setup();
    lineDesk.status = 503;
    expect((await online(() => t.b.post('link/cancel'))).status).toBe(200);
    expect(await waiting()).toHaveLength(1);
    lineDesk.status = 204;
    await t.sweep(0);
    expect(lineDesk.revoked).toHaveLength(2);
    expect(await waiting()).toEqual([]);
  });

  test('TC-206-07: GitHub では、何も控えない', async () => {
    const t = await setup('github');
    expect(await waiting()).toEqual([]);
    expect((await t.b.post('link/cancel')).status).toBe(200);
  });

  test('TC-206-09: 途中でやめた分や放置した分が残っていても、同じ LINE で会員になる人の連携は解除しない', async () => {
    const t = await setup();
    // 画面を閉じて、30分あとにやり直す。前の分の時間が来ても、いま会員になるところなので頼まない。
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 30 * 60_000 });
    const again = t.browser();
    await again.come('line', t.person);
    expect(await waiting()).toHaveLength(1);
    vi.useRealTimers();
    await t.sweep(36);
    expect(lineDesk.revoked).toEqual([]);
    // 古いほうの画面でやめても、新しいほうには響かない。
    await online(() => t.b.post('link/cancel'));
    expect(lineDesk.revoked).toEqual([]);

    // LINE が応えず、やめた分が残ったまま会員になる。
    lineDesk.status = 503;
    await online(() => again.post('link/cancel'));
    expect(await waiting()).toHaveLength(1);
    const last = t.browser();
    await last.come('line', t.person);
    lineDesk.reset();
    expect((await t.join(newEmail(), last)).status).toBe(200);
    await t.sweep(120);
    expect(lineDesk.revoked).toEqual([]);
  });

  test('TC-206-12: LINE が遅くても画面を待たせない。遅れて動いても、そのあと会員になった人の連携は解除しない', async () => {
    const t = await setup();
    let answer = (): void => undefined;
    vi.stubGlobal('fetch', async (asked: string, init?: RequestInit) => {
      if (asked.endsWith('/v3/token')) await new Promise<void>((resolve) => (answer = resolve));
      return lineAnswers(asked, init);
    });
    const started = Date.now();
    expect((await t.b.post('link/cancel')).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(4_500);
    const again = t.browser();
    await again.come('line', t.person);
    await again.post('link/code', { email: newEmail() });
    expect((await again.post('link', { otp: t.sent.at(-1)?.code })).status).toBe(200);
    await online(async () => {
      answer();
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(lineDesk.revoked).toEqual([]);
  });

  test('TC-206-10: 先に会員になった人が、残った画面から同じアドレスで入っても、連携は解除しない', async () => {
    const t = await setup();
    const [email, late] = [newEmail(), t.browser()];
    await late.come('line', t.person);
    expect((await t.join(email)).status).toBe(200);
    expect((await t.join(email, late)).status).toBe(200);
    await t.sweep(120);
    expect(lineDesk.revoked).toEqual([]);
    expect(await waiting()).toEqual([]);
  });

  test('TC-206-11: LINE から戻るのと会員になるのが重なっても、会員の連携は解除しない', async () => {
    const t = await setup();
    const late = t.browser();
    await t.b.post('link/code', { email: newEmail() });
    const otp = t.sent.at(-1)?.code;
    // つなぐ処理が終わりかけたところで、もう1つのブラウザが LINE から戻る。
    const { joining, coming } = await h.ownerDb.transaction(async (tx) => {
      await tx.execute(sql`lock table line_revocations in access exclusive mode`);
      const joining = t.b.post('link', { otp });
      const blocked = (count: number) =>
        vi.waitFor(async () => {
          const { rows } = await h.db.execute(
            sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`,
          );
          expect(rows).toHaveLength(count);
        });
      await blocked(1);
      const coming = late.come('line', t.person);
      await blocked(2);
      return { joining, coming };
    });
    expect((await joining).status).toBe(200);
    await coming;
    await t.sweep(120);
    expect(lineDesk.revoked).toEqual([]);
    expect(await waiting()).toEqual([]);
  });

  test('TC-206-08: 確認コードを送り直しても、やめれば解除する。2回やめても、頼むのは1回', async () => {
    const t = await setup();
    await t.b.post('link/code', { email: newEmail() });
    await t.b.post('link/code', { email: newEmail() });
    const cookies = [...t.b.cookies];
    await online(() => t.b.post('link/cancel'));
    for (const [name, value] of cookies) t.b.cookies.set(name, value);
    await online(() => t.b.post('link/cancel'));
    expect(lineDesk.revoked).toEqual(['secret-access']);
  });
});

describe('3つの SSO の画面', () => {
  const { device, codes, linkCodes, app } = createService(h, { sso: ['line', 'google', 'github'] });
  const buttons = {
    line: 'LINEでログイン',
    google: 'Googleでログイン',
    github: 'GitHubでログイン',
  };

  /** 番号のメールが届くまで待つ。 */
  const waitCode = (email: string) =>
    vi.waitFor(() => {
      const code = linkCodes.get(email);
      if (!code) throw new Error('確認コードが届いていません');
      return code;
    });

  test('TC-197-14: 購入画面から LINE で会員になり、そのまま買える。2回目は LINE だけで入れる', async () => {
    const player = device();
    const { game } = await h.newGame();
    const html = `<!doctype html><title>g</title>
<script src="${SERVICE_URL}${SDK_PATH}" data-game="${game.id}"></script>
<button id="buy" onclick="gameShop.buy('stage2').then((ok) => { document.title = String(ok); })">買う</button>`;
    const page = await player.openGame(html, `${GAME_ORIGIN}/my-game/`);
    page.click('#buy');
    const [me, email] = [someone('line'), newEmail()];
    await page.press(buttons.line);
    await player.atProvider('line', me);
    const shown = await page.see('LINEで入るのが初めてなので、確認コードを送ります');
    expect(shown).toContain('LINEから受け取るのは、利用者の番号だけです');
    await page.type('email', email);
    await page.press('確認コードを送る');
    await page.type('code', await waitCode(email));
    await page.press('ログイン');
    await page.press('300円で買う');
    await page.type('birthDate', '1990-01-01');
    await page.press('続ける');
    await page.press('カードで支払う');
    await page.press('ゲームに戻る');
    await page.wait(() => expect(page.document.title).toBe('true'));
    expect(codes.has(email)).toBe(false);

    const second = device();
    const account = await second.openAccount();
    await account.press(buttons.line);
    await second.atProvider('line', me);
    await account.wait(() =>
      expect(account.document.querySelector('main')?.textContent).not.toContain(buttons.line),
    );
    expect(await (await second.request('/app/me')).json()).toMatchObject({ email });
  }, 30_000);

  test('TC-197-15: 開発者は、管理画面に GitHub で入れる', async () => {
    const maker = device();
    const page = await maker.openConsole();
    const email = newEmail();
    await page.press(buttons.github);
    await maker.atProvider('github', someone('github'));
    await page.see('GitHubで入るのが初めてなので、確認コードを送ります');
    await page.type('email', email);
    await page.press('確認コードを送る');
    await page.type('code', await waitCode(email));
    await page.press('ログイン');
    await page.wait(() =>
      expect(page.document.querySelector('main')?.textContent).not.toContain('確認コード'),
    );
    expect(await (await maker.request('/app/me')).json()).toMatchObject({ email });
  });

  test('TC-197-16: 「別の方法でログインする」を押すと、ログインの画面に戻り、メールで続けられる', async () => {
    const player = device();
    const page = await player.openAccount();
    await page.press(buttons.line);
    await player.atProvider('line', someone('line'));
    await page.see('メールアドレスを確かめる');
    const ask = (email: string) =>
      player.request('/auth/link/code', {
        ...{ method: 'POST', headers: { 'content-type': 'application/json' } },
        body: JSON.stringify({ email }),
      });
    expect((await ask('')).status).toBe(400);
    await page.press('別の方法でログインする');
    await page.see(buttons.github);
    expect((await ask(newEmail())).status).toBe(410);
    const email = newEmail();
    await page.type('email', email);
    await page.press('続ける');
    await page.type(
      'code',
      await vi.waitFor(() => codes.get(email) ?? Promise.reject(new Error())),
    );
    await page.press('ログイン');
    await page.wait(async () =>
      expect(await (await player.request('/app/me')).json()).toMatchObject({ email }),
    );
  });

  test('TC-197-24: 確認コードの画面からも、別の方法を選べる。入れたアドレスは残る', async () => {
    const player = device();
    const page = await player.openAccount();
    const email = newEmail();
    await page.press(buttons.line);
    await player.atProvider('line', someone('line'));
    await page.see('メールアドレスを確かめる');
    await page.type('email', email);
    await page.press('確認コードを送る');
    await waitCode(email);
    await page.press('別の方法でログインする');
    await page.see(buttons.github);
    const field = page.document.querySelector<HTMLInputElement>('input[name=email]');
    expect(field?.value).toBe(email);
    const late = await player.request('/auth/link', {
      ...{ method: 'POST', headers: { 'content-type': 'application/json' } },
      body: JSON.stringify({ otp: linkCodes.get(email) }),
    });
    expect(late.status).toBe(410);
  });

  test('TC-197-17: LINE のアプリの中では、必ず断られる Google のボタンを出さない', async () => {
    const page = await device({ agent: 'Mozilla/5.0 (iPhone) Safari Line/15.0.0' }).openAccount();
    const shown = await page.see(buttons.line);
    expect(shown).toContain(buttons.github);
    expect(shown).not.toContain(buttons.google);
    expect(await (await device().openAccount()).see(buttons.line)).toContain(buttons.google);
  });

  test('TC-197-18: ロゴの絵を、3つの画面のどれでも出せる', async () => {
    for (const path of ['/pay', '/console', '/account']) {
      const policy = (await app.request(`${SERVICE_URL}${path}`)).headers.get(
        'content-security-policy',
      );
      expect(policy, path).toMatch(/img-src [^;]*data:/);
    }
  });

  test('TC-197-19: LINE のボタンは、LINE の決まりの色にし、GitHub は遊ぶ人の画面で控えめに出す', async () => {
    for (const path of ['/pay', '/console', '/account']) {
      const html = await (await device().request(path)).text();
      const css = await (
        await device().request(/href="([^"]+\.css)"/.exec(html)?.[1] ?? '')
      ).text();
      const rule = /\n\.line \{([^}]*)\}/.exec(css)?.[1];
      expect(rule, path).toContain('background: #06c755;');
      expect(rule, path).toContain('color: #fff;');
      // 遊ぶ人の画面では、GitHub を控えめに出す。
      const quiet = (
        path === '/pay'
          ? /\}\s*(?:\/\*[^/]*\*\/\s*)?\.github \{([^}]*)\}/
          : /\.line ~ \.github \{([^}]*)\}/
      ).exec(css)?.[1];
      expect(quiet, path).toContain('background: transparent;');
    }
  });
});

import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { eq, gte, like } from 'drizzle-orm';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { createApp } from '@game-api/api';
import { createMemberAuth, type MemberAuthOptions } from '@game-api/auth';
import { schema } from '@game-api/db';
import { chosenAtGoogle, google, type GoogleProfile } from './support/google.ts';
import { by, GAME_ORIGIN, SERVICE_URL, TERMS_VERSION, useHarness } from './support/harness.ts';

const h = await useHarness();
const secret = 'test-only-secret-test-only-secret';
const { consents, userAccounts, users, userSessions, verifications } = schema;

function service(options: Partial<MemberAuthOptions> = {}) {
  const sent: { email: string; code: string }[] = [];
  const auth = createMemberAuth({
    onLeave: undefined,
    ...{ db: h.db, serviceOrigin: SERVICE_URL, secret, termsVersion: TERMS_VERSION },
    onNewDevice: () => Promise.resolve(),
    onLinked: () => Promise.resolve(),
    sendCode: (mail) => {
      sent.push(mail);
      return Promise.resolve();
    },
    ...options,
  });
  const app = createApp({ countryOf: () => 'JP', core: h.core, serviceOrigin: SERVICE_URL, auth });

  /** Cookie を持つブラウザの代わり。 */
  const browser = () => {
    const cookies = new Map<string, string>();
    const request = async (
      method: string,
      path: string,
      body?: unknown,
      headers: Record<string, string> = {},
    ) => {
      const response = await app.request(`${SERVICE_URL}${path}`, {
        ...{ method, redirect: 'manual' },
        headers: {
          ...{ origin: SERVICE_URL, 'content-type': 'application/json' },
          cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      for (const line of response.headers.getSetCookie()) {
        const [name = '', value = ''] = (line.split(';')[0] ?? '').split(/=(.*)/s);
        if (/max-age=0/i.test(line)) cookies.delete(name);
        else cookies.set(name, value);
      }
      return response;
    };
    const send = (email: string) =>
      request('POST', '/auth/email-otp/send-verification-otp', { email, type: 'sign-in' });
    const enter = (email: string, otp: string) =>
      request('POST', '/auth/sign-in/email-otp', { email, otp });
    return {
      ...{ cookies, request, send, enter },
      me: async () => {
        const response = await request('GET', '/app/me');
        return response.status === 200
          ? ((await response.json()) as { email: string; birthDate: string | null })
          : null;
      },
      login: async (email: string) => {
        await send(email);
        return enter(email, sent.at(-1)?.code ?? '');
      },
    };
  };
  return { app, sent, browser };
}

const newEmail = () => `${randomUUID()}@example.com`;
const userOf = (email: string) => h.db.query.users.findFirst({ where: eq(users.email, email) });
const wrong = (code: string) => (code === '000000' ? '111111' : '000000');

describe('メールの番号でのログイン', () => {
  afterEach(() => vi.useRealTimers());

  test('TC-AUT-01: 初めての人は番号が合うと会員になり、次からは同じ会員に入る', async () => {
    const { browser, sent } = service();
    const email = newEmail();
    const first = browser();
    expect((await first.login(email)).status).toBe(200);
    expect(sent.at(-1)?.code).toMatch(/^\d{6}$/);
    expect(await first.me()).toMatchObject({ email, birthDate: null });
    const id = (await userOf(email))?.id;
    const second = browser();
    await second.login(email.toUpperCase());
    expect(await second.me()).toMatchObject({ email });
    expect((await userOf(email))?.id).toBe(id);
  });

  test('TC-AUT-02: Cookie はスクリプトから読めず、このサイトの外にも送られない', async () => {
    const { browser } = service();
    const response = await browser().login(newEmail());
    const cookie = response.headers.getSetCookie().join('\n');
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).not.toMatch(/Domain=/i);
  });

  test('TC-AUT-03: 3回間違えると、正しい番号でも入れない', async () => {
    const { browser, sent } = service();
    const [email, b] = [newEmail(), browser()];
    await b.send(email);
    const code = sent.at(-1)?.code ?? '';
    for (let i = 0; i < 3; i += 1) expect((await b.enter(email, wrong(code))).ok).toBe(false);
    expect((await b.enter(email, code)).ok).toBe(false);
    expect(await b.me()).toBeNull();
    expect((await b.login(email)).ok).toBe(true);
  });

  test('TC-AUT-04: 番号は5分で切れ、一度使うと使えず、送り直すと前の番号は無効になる', async () => {
    const { browser, sent } = service();
    const [email, b] = [newEmail(), browser()];
    await b.send(email);
    const old = sent.at(-1)?.code ?? '';
    await b.send(email);
    const code = sent.at(-1)?.code ?? '';
    if (old !== code) expect((await b.enter(email, old)).ok).toBe(false);
    const kept = new Map(b.cookies);
    expect((await b.enter(email, code)).ok).toBe(true);
    const again = browser();
    for (const [name, value] of kept) again.cookies.set(name, value);
    expect((await again.enter(email, code)).ok).toBe(false);

    await b.send(email);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 5 * 60_000 + 1_000 });
    expect((await b.enter(email, sent.at(-1)?.code ?? '')).ok).toBe(false);
  });

  test('TC-AUT-05: 保存された番号から、元の番号は分からない', async () => {
    const { browser, sent } = service();
    const email = newEmail();
    await browser().send(email);
    const [row] = await h.db
      .select()
      .from(verifications)
      .where(like(verifications.value, `%"${email}"%`));
    expect(row?.value).toBeDefined();
    expect(row?.value).not.toContain(sent.at(-1)?.code);
    const hash = await crypto.subtle.digest('SHA-256', Buffer.from(sent.at(-1)?.code ?? ''));
    expect(row?.value).not.toContain(Buffer.from(hash).toString('base64url'));
  });

  test('TC-AUT-06: 同じアドレスへは10分に5通まで。大文字や空白で数え逃れもできない', async () => {
    const { browser, sent } = service();
    const [email, b] = [newEmail(), browser()];
    for (const address of [email, email, email.toUpperCase(), email]) await b.send(address);
    await b.send(` ${email} `);
    const count = sent.length;
    expect((await b.send(email)).status).toBe(429);
    expect(sent).toHaveLength(count);
    // ほかの人の番号には影響しない。
    expect((await b.send(newEmail())).status).toBe(200);
  });

  test('TC-AUT-07: 同じ接続元からは、アドレスを変えても送りすぎを止める', async () => {
    const ip = randomUUID();
    const { browser } = service({ clientIp: () => ip });
    const b = browser();
    const statuses: number[] = [];
    for (let i = 0; i < 31; i += 1) statuses.push((await b.send(newEmail())).status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(30);
    expect(statuses.at(-1)).toBe(429);
  });

  test('TC-208-28: 同じ接続元のほかの人が送りすぎても、番号で入ったことのあるブラウザの本人には送れる', async () => {
    const ip = randomUUID();
    const { browser } = service({ clientIp: () => ip });
    const [mine, email] = [browser(), newEmail()];
    await mine.login(email);
    const stranger = browser();
    while ((await stranger.send(newEmail())).ok);
    expect((await stranger.send(email)).status).toBe(429);
    for (let times = 0; times < 10; times += 1) expect((await mine.send(email)).status).toBe(200);
    expect((await mine.send(email)).status).toBe(429);
  });

  test('TC-23-01: 番号を送れなければ、送れたとは答えない。会員かどうかも分からない', async () => {
    const { browser } = service();
    const member = newEmail();
    await browser().login(member);
    const broken = service({ sendCode: () => Promise.reject(new Error('送信先の返事')) }).browser();
    const answers = await Promise.all(
      [member, newEmail()].map(async (email) => {
        const response = await broken.send(email);
        return [response.status, await response.text()] as const;
      }),
    );
    expect(answers[0]).toEqual(answers[1]);
    expect(answers[0]).toEqual([503, expect.stringContaining('確認コードを送信できませんでした')]);
    expect(answers[0]?.[1]).not.toContain('送信先の返事');
  });

  test('TC-23-05: ログイン以外の種類の番号は、会員かどうかに関わらず断り、送らない', async () => {
    const { browser, sent } = service();
    const member = newEmail();
    await browser().login(member);
    const before = sent.length;
    for (const type of ['forget-password', 'email-verification', 'change-email', undefined]) {
      for (const email of [member, newEmail()]) {
        const body = { email, type };
        const path = '/auth/email-otp/send-verification-otp';
        expect((await browser().request('POST', path, body)).status).toBe(404);
      }
    }
    expect(sent).toHaveLength(before);
  });

  test('TC-23-02: 同時に送っても、送れなかった人にだけ知らせる', async () => {
    const [lost, reached] = [newEmail(), newEmail()];
    const { browser } = service({
      sendCode: async ({ email }) => {
        await new Promise((done) => setTimeout(done, email === lost ? 5 : 20));
        if (email === lost) throw new Error('x');
      },
    });
    const statuses = await Promise.all(
      [lost, reached, lost, reached].map(async (email) => (await browser().send(email)).status),
    );
    expect(statuses).toEqual([503, 200, 503, 200]);
  });

  test('TC-23-03: 送れなかった回も数え、当てずっぽうに試せる回数を増やさない', async () => {
    const { browser } = service({ sendCode: () => Promise.reject(new Error('x')) });
    const [email, b] = [newEmail(), browser()];
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await b.send(email)).status);
    expect(statuses).toEqual([503, 503, 503, 503, 503, 429]);
  });

  test('TC-AUT-08: ログアウトすると、その端末だけが切れる', async () => {
    const { browser } = service();
    const [email, a, b] = [newEmail(), browser(), browser()];
    await a.login(email);
    await b.login(email);
    const stolen = new Map(a.cookies);
    expect((await a.request('POST', '/auth/sign-out', {})).ok).toBe(true);
    expect(await a.me()).toBeNull();
    for (const [name, value] of stolen) a.cookies.set(name, value);
    expect(await a.me()).toBeNull();
    expect(await b.me()).not.toBeNull();
  });

  test('TC-AUT-09: 停止した会員は入れず、退会した人が入り直すと新しい会員になる', async () => {
    const { browser } = service();
    const [email, b] = [newEmail(), browser()];
    await b.login(email);
    const id = (await userOf(email))?.id ?? '';
    await h.core.setMemberStatus(id, 'suspended', by());
    expect(await b.me()).toBeNull();
    expect((await browser().login(email)).ok).toBe(false);
    expect(await h.db.$count(userSessions, eq(userSessions.userId, id))).toBe(0);

    await h.core.setMemberStatus(id, 'active', by());
    const back = browser();
    await back.login(email);
    await h.core.deleteMe(id);
    expect(await back.me()).toBeNull();
    const fresh = browser();
    await fresh.login(email);
    expect(await fresh.me()).toMatchObject({ birthDate: null });
    expect((await userOf(email))?.id).not.toBe(id);
  });

  test('TC-AUT-10: 決めた入口のほかは閉じ、ゲームのサイトからはログインを操作できない', async () => {
    const { browser } = service();
    const b = browser();
    await b.login(newEmail());
    for (const [method, path] of [
      ...[['POST', '/auth/update-user'] as const, ['POST', '/auth/sign-up/email'] as const],
      ...[['GET', '/auth/list-sessions'] as const, ['GET', '/auth/get-session'] as const],
      ...[['POST', '/auth/delete-user'] as const, ['POST', '/auth/change-email'] as const],
      ...[['POST', '/auth/email-otp/verify-email'] as const],
    ]) {
      const response = await b.request(method, path, method === 'POST' ? { name: 'x' } : undefined);
      expect([path, response.status]).toEqual([path, 404]);
    }
    const email = newEmail();
    const body = { email, type: 'sign-in' };
    const path = '/auth/email-otp/send-verification-otp';
    expect((await b.request('POST', path, body, { origin: GAME_ORIGIN })).status).toBe(403);
    expect((await b.request('POST', '/auth/sign-out', {}, { origin: GAME_ORIGIN })).status).toBe(
      403,
    );
    expect(await b.me()).not.toBeNull();
  });

  test('TC-AUT-11: 短すぎる鍵では起動しない', () => {
    expect(() => service({ secret: 'short' })).toThrow('32文字以上');
  });
});

describe('規約に同意した記録', () => {
  const consentsOf = async (email: string) => {
    const user = await userOf(email);
    const rows = await h.db
      .select()
      .from(consents)
      .where(eq(consents.userId, user?.id ?? randomUUID()));
    return rows.map(({ role, version }) => `${role} ${version}`).sort();
  };

  test('TC-89-01: 入れたときだけ、その時点の版が1回残る。版が変わると、次のログインで新しい版も残る', async () => {
    const email = newEmail();
    const { browser, sent } = service({ termsVersion: '2027-01-01' });
    const b = browser();
    await b.send(email);
    const before = new Date();
    expect((await b.enter(email, '000000')).status).not.toBe(200);
    expect(await consentsOf(email)).toEqual([]);
    await b.enter(email, sent.at(-1)?.code ?? '');
    expect(await consentsOf(email)).toEqual(['member 2027-01-01']);
    const first = await h.db.select().from(consents).where(gte(consents.agreedAt, before));
    expect(first).toHaveLength(1);
    // もう一度入っても、最初に同意した時刻のまま。
    await browser().login(email);
    expect(await consentsOf(email)).toEqual(['member 2027-01-01']);
    const again = await h.db.select().from(consents).where(gte(consents.agreedAt, before));
    expect(again).toEqual(first);

    const next = service({ termsVersion: '2027-06-01' });
    const user = await userOf(email);
    await h.core.setMemberStatus(user?.id ?? '', 'suspended', by());
    await next
      .browser()
      .login(email)
      .catch(() => undefined);
    expect(await consentsOf(email)).toEqual(['member 2027-01-01']);
    await h.core.setMemberStatus(user?.id ?? '', 'active', by());
    await next.browser().login(email);
    expect(await consentsOf(email)).toEqual(['member 2027-01-01', 'member 2027-06-01']);
  });

  test('TC-89-02: 退会しても、だれのものか分からない番号だけで残る', async () => {
    const email = newEmail();
    const { browser } = service();
    await browser().login(email);
    const user = await userOf(email);
    await h.core.deleteMe(user?.id ?? '');
    const left = await h.db.query.users.findFirst({ where: eq(users.id, user?.id ?? '') });
    expect(left).toMatchObject({ email: null, birthDate: null });
    const rows = await h.db
      .select()
      .from(consents)
      .where(eq(consents.userId, left?.id ?? ''));
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(email);
    // あとから変えることも、消すこともできない。サーバーには許しておらず、表の持ち主がしても断る。
    for (const [db, message] of [
      [h.db, 'permission denied for table consents'],
      [h.ownerDb, 'consents is append-only'],
    ] as const) {
      const refused = { cause: { message } };
      await expect(db.update(consents).set({ version: 'x' })).rejects.toMatchObject(refused);
      await expect(db.delete(consents)).rejects.toMatchObject(refused);
    }
  });
});

describe('初めて使うブラウザでのログイン', () => {
  const setup = (options: Partial<MemberAuthOptions> = {}) => {
    const told: { userId: string }[] = [];
    const s = service({
      onNewDevice: (login) => Promise.resolve(void told.push(login)),
      ...options,
    });
    return { ...s, told };
  };
  const cookieOf = (b: ReturnType<ReturnType<typeof service>['browser']>) =>
    b.cookies.get('signed-in-before') ?? '';

  test('TC-138-01: 会員になったときと、同じブラウザでは知らせない。別のブラウザなら知らせる', async () => {
    const { browser, told, sent } = setup();
    const [email, mine, other] = [newEmail(), browser(), browser()];
    await mine.login(email);
    await mine.request('POST', '/auth/sign-out', {});
    await mine.login(email);
    expect(told).toEqual([]);
    await other.login(email);
    const user = await userOf(email);
    expect(told).toEqual([{ userId: user?.id }]);
    // 番号を間違えただけでは、知らせも印も出さない。
    const third = browser();
    await third.send(email);
    await third.enter(email, wrong(sent.at(-1)?.code ?? ''));
    expect(cookieOf(third)).toBe('');
    expect(told).toHaveLength(1);
  });

  test('TC-138-02: 1つのブラウザを何人かで使っても、覚えている。会員の番号は、印から分からない', async () => {
    const { browser, told } = setup();
    const b = browser();
    const emails = Array.from({ length: 6 }, newEmail);
    for (const email of emails.slice(0, 5)) await b.login(email);
    for (const email of emails.slice(0, 5)) await b.login(email);
    expect(told).toEqual([]);
    for (const email of emails.slice(0, 5))
      expect(cookieOf(b)).not.toContain((await userOf(email))?.id);
    // 6人目からは、いちばん前にログインした人を忘れる。
    await b.login(emails[5] ?? '');
    await b.login(emails[0] ?? '');
    expect(told).toHaveLength(1);
    // 書き換えた印は、覚えていることにならない。
    b.cookies.set('signed-in-before', 'x'.repeat(22));
    await b.login(emails[1] ?? '');
    expect(told).toHaveLength(2);
  });

  test.each(['a%0d%0ab', '%E3%81%82', 'a%00b', 'x%3B%20Domain%3Devil.example', 'a'.repeat(3_000)])(
    'TC-138-11: 印が壊れていてもログインでき、壊れた値を返事に書き戻さない(%#)',
    async (value) => {
      const { browser, told } = setup();
      const [email, b] = [newEmail(), browser()];
      await b.login(email);
      b.cookies.set('signed-in-before', value);
      expect((await b.login(email)).status).toBe(200);
      expect(cookieOf(b)).toMatch(/^[\w-]{22}\.[\w-]{44}$/);
      expect(told).toHaveLength(1);
    },
  );

  test('TC-138-03: すべての端末でログアウトすると、どのブラウザも初めて使うものになる', async () => {
    const { browser, told } = setup();
    const [email, b] = [newEmail(), browser()];
    await b.login(email);
    await h.core.signOutEverywhere((await userOf(email))?.id ?? '');
    await b.login(email);
    expect(told).toHaveLength(1);
    await b.login(email);
    expect(told).toHaveLength(1);
  });

  test('TC-138-04: 知らせを出せなくてもログインでき、1日に出す数には上限がある', async () => {
    const onError = vi.fn();
    const down = setup({ onNewDevice: () => Promise.reject(new Error('down')), onError });
    const email = newEmail();
    await down.browser().login(email);
    const b = down.browser();
    expect((await b.login(email)).status).toBe(200);
    expect(await b.me()).toMatchObject({ email });
    expect(onError).toHaveBeenCalledOnce();

    const { browser, told } = setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    for (let i = 0; i < 12; i += 1) {
      vi.setSystemTime(Date.now() + 90 * 60_000);
      expect((await browser().login(email)).status).toBe(200);
    }
    vi.useRealTimers();
    // さっき出せなかった1通も数える。
    expect(told).toHaveLength(9);
  });

  test('TC-138-09: 番号のメールに書く住所は、開いていた画面のもの。知らない住所なら、いまの住所にする', async () => {
    const former = 'https://old.example';
    const origins: string[] = [];
    const auth = createMemberAuth({
      onLeave: undefined,
      ...{ db: h.db, serviceOrigin: SERVICE_URL, formerOrigins: [former], secret },
      termsVersion: TERMS_VERSION,
      onNewDevice: () => Promise.resolve(),
      onLinked: () => Promise.resolve(),
      sendCode: ({ origin }) => Promise.resolve(void origins.push(origin)),
    });
    for (const at of [SERVICE_URL, former, 'https://fake.example']) {
      await auth.handle(
        new Request(`${at}/auth/email-otp/send-verification-otp`, {
          ...{ method: 'POST', headers: { origin: at, 'content-type': 'application/json' } },
          body: JSON.stringify({ email: newEmail(), type: 'sign-in' }),
        }),
      );
    }
    expect(origins).not.toContain('https://fake.example');
    expect(origins.slice(0, 2)).toEqual([SERVICE_URL, former]);
  });

  test('TC-138-05: 印はスクリプトから読めず、400日残る', async () => {
    const { browser, sent } = setup();
    const [email, b] = [newEmail(), browser()];
    await b.send(email);
    const response = await b.enter(email, sent.at(-1)?.code ?? '');
    const line = response.headers.getSetCookie().find((one) => one.startsWith('signed-in-before='));
    expect(line).toMatch(/; HttpOnly/i);
    expect(line).toMatch(/; Secure/i);
    expect(line).toMatch(/; SameSite=Lax/i);
    expect(line?.match(/max-age=\d+/gi)).toEqual([`Max-Age=${400 * 24 * 60 * 60}`]);
  });
});

describe('Google でのログイン', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** まだどの会員にもつながっていない人の、戻り先。 */
  const UNLINKED = '/pay/signed-in?link=google';

  /** Google の画面で本人が選び、戻ってくるまで。Google への通信は、決めた返事に置き換える。 */
  async function signIn(
    b: ReturnType<ReturnType<typeof service>['browser']>,
    profile: GoogleProfile,
    changeState = (state: string) => state,
  ) {
    const started = await b.request('POST', '/auth/sign-in/social', {
      ...{ provider: 'google', callbackURL: '/signed-in', errorCallbackURL: '/sign-in-failed' },
    });
    const { url } = (await started.json()) as { url: string };
    const { token, path } = chosenAtGoogle(url, profile);
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json(token)));
    const state = changeState(new URL(url).searchParams.get('state') ?? '');
    const response = await b.request('GET', path(state));
    vi.unstubAllGlobals();
    return response.headers.get('location') ?? '';
  }

  test('TC-34-06: 会員の保存に失敗しても、記録にアドレスを残さない', async () => {
    const email = 'not-him@example.com';
    await h.ownerDb.execute(
      "alter table users add constraint not_him check (email <> 'not-him@example.com') not valid",
    );
    onTestFinished(async () => {
      await h.ownerDb.execute('alter table users drop constraint not_him');
    });
    const outputs = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')];
    for (const output of outputs) output.mockImplementation(() => undefined);
    onTestFinished(() => void vi.restoreAllMocks());
    const { browser } = service({ providers: { google } });
    const b = browser();
    const location = await signIn(b, {
      sub: randomUUID(),
      email,
      email_verified: true,
      hd: 'example.com',
    });
    expect(location).toContain('/sign-in-failed');
    const text = outputs
      .flatMap(({ mock }) => mock.calls.flat() as unknown[])
      .map((value) => inspect(value, { depth: null }))
      .join('\n');
    expect(text).toContain('23514 users not_him');
    expect(text).not.toContain(email);
  });

  test('TC-GOO-01: 会員になっても、本名も顔写真もトークンも残さない', async () => {
    const { browser } = service({ providers: { google } });
    const [email, b] = [newEmail(), browser()];
    const location = await signIn(b, {
      ...{ sub: randomUUID(), email, email_verified: true, hd: 'example.com' },
      // 聞いていないのに届いても、残さない。
      ...{ name: '本名 太郎', picture: 'https://example.com/face.png' },
    });
    expect(location).toBe('/signed-in');
    expect(await b.me()).toMatchObject({ email, birthDate: null });
    const user = await userOf(email);
    // 同じ画面から入るので、規約の同意も残る(TC-89-01)。
    const agreed = await h.db
      .select()
      .from(consents)
      .where(eq(consents.userId, user?.id ?? ''));
    expect(agreed).toMatchObject([{ role: 'member', version: TERMS_VERSION }]);
    const accounts = await h.db
      .select()
      .from(userAccounts)
      .where(eq(userAccounts.userId, user?.id ?? ''));
    expect(accounts).toHaveLength(1);
    expect(JSON.stringify([user, accounts])).not.toMatch(/本名|face\.png|secret-access/);
  });

  test('TC-GOO-02: 確認済みの同じアドレスなら、メールの番号の会員と1人にまとまる', async () => {
    const { browser } = service({ providers: { google } });
    const [email, byMail, byGoogle] = [newEmail(), browser(), browser()];
    await byMail.login(email);
    const id = (await userOf(email))?.id;
    await byMail.request('PATCH', '/app/me', { birthDate: '1990-01-01' });
    const sub = randomUUID();
    await signIn(byGoogle, { sub, email, email_verified: true, hd: 'example.com' });
    expect(await byGoogle.me()).toMatchObject({ email, birthDate: '1990-01-01' });
    expect((await userOf(email))?.id).toBe(id);
    // 2回目からは、Google の側でアドレスが変わっていても、同じ会員に入る。
    const again = browser();
    await signIn(again, { sub, email: newEmail(), email_verified: true, hd: 'example.com' });
    expect(await again.me()).toMatchObject({ email, birthDate: '1990-01-01' });
  });

  test('TC-138-06: Google でのログインでも、初めて使うブラウザなら知らせる', async () => {
    const told: string[] = [];
    const { browser } = service({
      providers: { google },
      onNewDevice: ({ userId }) => Promise.resolve(void told.push(userId)),
    });
    const email = newEmail();
    const profile = { sub: randomUUID(), email, email_verified: true, hd: 'example.com' };
    const mine = browser();
    await signIn(mine, profile);
    await signIn(mine, profile);
    expect(told).toEqual([]);
    await signIn(browser(), profile);
    expect(told).toEqual([(await userOf(email))?.id]);
  });

  test('TC-GOO-03: 未確認のアドレスでは、既存の会員に入れず、新しい会員にもなれない', async () => {
    const { browser } = service({ providers: { google } });
    const email = newEmail();
    await browser().login(email);
    const attacker = browser();
    const profile = { sub: randomUUID(), email, email_verified: false, hd: 'example.com' };
    expect(await signIn(attacker, profile)).toBe(UNLINKED);
    expect(await attacker.me()).toBeNull();
    const unknown = newEmail();
    expect(await signIn(attacker, { ...profile, email: unknown })).toBe(UNLINKED);
    expect(await attacker.me()).toBeNull();
    expect(await userOf(unknown)).toBeUndefined();
  });

  test('TC-GOO-07: Google が持ち主を保証しないアドレスでは、確認済みと届いても、確認コードが合うまで会員に入れない', async () => {
    const { browser, sent } = service({ providers: { google } });
    const [email, mine] = [newEmail(), browser()];
    await browser().login(email);
    const profile = { sub: randomUUID(), email, email_verified: true };
    for (const one of [
      profile,
      { ...profile, hd: '' },
      { ...profile, email: `${randomUUID()}@notgmail.com` },
      { ...profile, email: `${randomUUID()}@gmail.com.example.com` },
      { ...profile, email: newEmail() },
    ]) {
      expect(await signIn(mine, one)).toBe(UNLINKED);
      expect(await mine.me()).toBeNull();
    }
    // 組織が管理しているアドレスと Gmail は、いまの持ち主だと分かる。
    const owner = { ...profile, sub: randomUUID(), hd: 'example.com' };
    expect(await signIn(browser(), owner)).toBe('/signed-in');
    const gmail = { sub: randomUUID(), email: `${randomUUID()}@GMAIL.com`, email_verified: true };
    expect(await signIn(browser(), gmail)).toBe('/signed-in');
    // 確認コードで確かめたら、その会員につながる。いちどつないだ人は、Google の番号で見分ける。
    expect(await signIn(mine, profile)).toBe(UNLINKED);
    expect((await mine.request('POST', '/auth/link/code', { email })).status).toBe(200);
    expect(sent.at(-1)).toMatchObject({ email, linking: 'google' });
    const linked = await mine.request('POST', '/auth/link', { otp: sent.at(-1)?.code });
    expect(linked.status).toBe(200);
    expect(await mine.me()).toMatchObject({ email });
    const again = browser();
    expect(await signIn(again, { ...profile, email: newEmail() })).toBe('/signed-in');
    expect(await again.me()).toMatchObject({ email });
  });

  test('TC-GOO-04: 別の人が始めたログインの続きは、自分のブラウザでは通らない', async () => {
    const { browser } = service({ providers: { google } });
    const [victim, attacker] = [browser(), browser()];
    const started = await attacker.request('POST', '/auth/sign-in/social', { provider: 'google' });
    const { url } = (await started.json()) as { url: string };
    const stolen = new URL(url).searchParams.get('state') ?? '';
    const profile = {
      sub: randomUUID(),
      email: newEmail(),
      email_verified: true,
      hd: 'example.com',
    };
    expect(await signIn(victim, profile, () => stolen)).not.toBe('/signed-in');
    expect(await victim.me()).toBeNull();
  });

  test('TC-GOO-05: 終わった後の行き先に、よそのサイトは指定できない', async () => {
    const { browser } = service({ providers: { google } });
    const response = await browser().request('POST', '/auth/sign-in/social', {
      ...{ provider: 'google', callbackURL: 'https://evil.example/' },
    });
    expect(response.status).toBe(403);
  });

  test('TC-GOO-06: 設定しなければ、Google の入口は動かない', async () => {
    const { browser } = service();
    const response = await browser().request('POST', '/auth/sign-in/social', {
      provider: 'google',
    });
    expect(response.ok).toBe(false);
  });
});

/** 退会の前の、確認コード。 */
import { randomUUID } from 'node:crypto';
import { eq, like, sql } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createApp } from '@game-api/api';
import { writeLoginCode } from '@game-api/core';
import { schema } from '@game-api/db';
import { SERVICE_URL, useHarness } from './support/harness.ts';
import { codeSender } from '../apps/server/src/screens.ts';
import { signInService } from './support/sign-in.ts';

const h = await useHarness();
const { users, verifications } = schema;
const wrong = (code: string) => (code === '000000' ? '111111' : '000000');
const find = (id: string) => h.db.query.users.findFirst({ where: eq(users.id, id) });

async function setup() {
  const s = signInService(h);
  const email = `${randomUUID()}@example.com`;
  const mine = s.browser();
  await mine.login(email);
  const id = (await h.db.query.users.findFirst({ where: eq(users.email, email) }))?.id ?? '';
  type Browser = typeof mine;
  const ask = async (b: Browser = mine) => {
    const { status } = await b.request('POST', '/app/me/leave/code');
    return status;
  };
  const enter = async (code: string | undefined, b: Browser = mine) => {
    const response = await b.request('POST', '/app/me/leave', { code });
    const text = await response.text();
    return [
      response.status,
      text && (JSON.parse(text) as { error: { message: string } }).error.message,
    ];
  };
  const isHere = async () => (await find(id))?.deletedAt === null;
  return { ...s, email, id, mine, ask, enter, isHere, last: () => s.sent.at(-1)?.code ?? '' };
}

/** だれかが、ほかの処理の押さえた行を待ち始めるまで。 */
const someoneWaits = () =>
  vi.waitFor(
    async () => {
      const { rows } = await h.ownerDb.execute(
        sql`select 1 from pg_stat_activity where wait_event_type = 'Lock' and datname = current_database()`,
      );
      expect(rows).not.toHaveLength(0);
    },
    { timeout: 10_000 },
  );
const expired = [400, '確認コードの有効期限が切れました。もう一度送ってください'];
const mistaken = [400, '確認コードが違います。メールをもう一度確認してください'];

describe('退会の前の確認コード', () => {
  afterEach(() => void vi.useRealTimers());

  test('TC-202-01: 登録したアドレスに届いた番号を入れると退会し、番号がなければ退会しない', async () => {
    const t = await setup();
    const loginCode = t.last();
    expect((await t.mine.request('DELETE', '/app/me')).status).toBe(404);
    for (const code of ['', '000000', loginCode]) expect(await t.enter(code)).toEqual(expired);
    expect(await t.isHere()).toBe(true);

    expect(await t.ask()).toBe(204);
    expect(t.sent.at(-1)).toMatchObject({ email: t.email, before: 'leaving' });
    expect(await t.enter(t.last())).toEqual([204, '']);
    expect(await t.isHere()).toBe(false);
    expect(await t.mine.me()).toBeNull();
    expect(await t.ask()).toBe(401);
  });

  test('TC-202-02: 番号は、ほかの操作には使えない', async () => {
    const t = await setup();
    const { email } = t;
    const other = t.browser();
    await other.post('email-otp/send-verification-otp', { email, type: 'sign-in' });
    const loginCode = t.last();
    await t.ask();
    const code = t.last();
    if (loginCode !== code) {
      expect((await other.post('sign-in/email-otp', { email, otp: code })).ok).toBe(false);
      expect(await t.enter(loginCode)).toEqual(mistaken);
    }
    // 間違えても、ほかの控えは消えない。
    expect((await other.post('sign-in/email-otp', { email, otp: loginCode })).status).toBe(200);
    expect(await t.isHere()).toBe(true);
  });

  test('TC-202-03: 番号は、頼んだログインだけで使え、3回間違えるか5分たつと使えない', async () => {
    const t = await setup();
    const other = t.browser();
    await other.login(t.email);
    await t.ask();
    expect(await t.enter(t.last(), other)).toEqual(expired);
    for (let i = 0; i < 3; i += 1) expect(await t.enter(wrong(t.last()))).toEqual(mistaken);
    expect(await t.enter(t.last())).toEqual([
      400,
      '3回間違えたため、この確認コードは使えなくなりました。もう一度送ってください',
    ]);

    const start = Date.now();
    await t.ask();
    const old = t.last();
    vi.useFakeTimers({ toFake: ['Date'], now: start + 6 * 60_000 });
    expect(await t.enter(old)).toEqual(expired);
    await t.ask();
    const first = t.last();
    await t.ask();
    if (first !== t.last()) expect(await t.enter(first)).toEqual(mistaken);
    expect(await t.isHere()).toBe(true);
    expect(await t.enter(t.last())).toEqual([204, '']);
  });

  test('TC-202-04: 送るのは、1つのログインで1日5通、会員で1日50通まで。ログインの番号とは別に数える', async () => {
    const t = await setup();
    const stranger = t.browser();
    const { email } = t;
    const askLogin = () =>
      stranger.post('email-otp/send-verification-otp', { email, type: 'sign-in' });
    while ((await askLogin()).ok);
    for (let i = 0; i < 5; i += 1) expect(await t.ask()).toBe(204);
    const { length } = t.sent;
    expect(await t.ask()).toBe(429);
    expect(t.sent).toHaveLength(length);

    await h.db
      .update(schema.rateLimits)
      .set({ count: 50 })
      .where(eq(schema.rateLimits.key, `rechecks-by-code:${t.id}`));
    await t.mine.login(email);
    expect(await t.ask()).toBe(429);
  });

  test('TC-202-05: 番号を送ったあとにアドレスが変わったら、その番号では退会しない', async () => {
    const t = await setup();
    await t.ask();
    await h.db
      .update(users)
      .set({ email: `new-${t.email}` })
      .where(eq(users.id, t.id));
    expect(await t.enter(t.last())).toEqual(expired);
    expect(await t.isHere()).toBe(true);
  });

  test('TC-202-06: 番号は読める形で残さず、同時に2回頼んでも退会は1回', async () => {
    const t = await setup();
    await t.ask();
    const [row] = await h.db
      .select()
      .from(verifications)
      .where(like(verifications.value, `%"${t.email}"%`));
    const { code } = JSON.parse(row?.value ?? '') as { code: object };
    expect(code).toEqual({
      ...{ email: t.email, misses: 0 },
      ...{ hash: expect.any(String) as string, expiresAt: expect.any(Number) as number },
    });
    expect(Object.values(code)).not.toContain(t.last());
    const answers = await Promise.all([t.enter(t.last()), t.enter(t.last())]);
    expect(answers.map(([status]) => status).sort()).toEqual([204, 401]);
    expect(JSON.stringify(await h.db.select().from(verifications))).not.toContain(t.email);
  });

  test('TC-202-09: 退会の途中で、同じアドレスのログインの番号が使われても、待ち合って止まらない', async () => {
    const t = await setup();
    const { email } = t;
    const other = t.browser();
    let entering: Promise<Response> | undefined;
    await h.core.deleteMe(t.id, async () => {
      await other.post('email-otp/send-verification-otp', { email, type: 'sign-in' });
      entering = other.post('sign-in/email-otp', { email, otp: t.last() });
      await someoneWaits();
      return null;
    });
    expect((await entering)?.status).toBeLessThan(500);
    expect(await t.isHere()).toBe(false);
  });

  test('TC-202-10: 番号を待つ間に「すべての端末でログアウト」が済んだら、退会しない', async () => {
    const t = await setup();
    await t.ask();
    const code = t.last();
    const leaving = await h.ownerDb.transaction(async (tx) => {
      await tx.select().from(users).where(eq(users.id, t.id)).for('update');
      const work = t.enter(code);
      await someoneWaits();
      await tx.delete(schema.userSessions).where(eq(schema.userSessions.userId, t.id));
      return { work };
    });
    expect(await leaving.work).toEqual(expired);
    expect(await t.isHere()).toBe(true);
  });

  test('TC-202-12: 退会すると、ほかの端末で頼んだ番号も、途中で頼んだ番号も残らない', async () => {
    const t = await setup();
    const other = t.browser();
    await other.login(t.email);
    await t.ask(other);
    let asking: Promise<number> | undefined;
    await h.core.deleteMe(t.id, async () => {
      asking = t.ask();
      await someoneWaits();
      return null;
    });
    const { length } = t.sent;
    expect(await asking).toBe(503);
    expect(t.sent).toHaveLength(length);
    const kept = await h.db.select().from(verifications);
    expect(kept.filter(({ value }) => value.includes(t.email))).toEqual([]);
  });

  test('TC-202-11: 確かめる部品がなければ、退会させない', async () => {
    const id = await h.newUser();
    const app = createApp({
      ...{ core: h.core, serviceOrigin: SERVICE_URL, countryOf: () => 'JP' },
      auth: { authenticate: () => id },
    });
    const post = (path: string) =>
      app.request(`${SERVICE_URL}/app/me/leave${path}`, {
        ...{ method: 'POST', body: JSON.stringify({ code: '' }) },
        headers: { origin: SERVICE_URL, 'content-type': 'application/json' },
      });
    expect((await post('/code')).status).toBe(503);
    expect((await post('')).status).toBe(400);
    expect((await find(id))?.deletedAt).toBeNull();
  });

  test('TC-202-08: メールには、退会のための番号だと書く。番号は件名に書かない', async () => {
    const input = { code: '482715', minutes: 5, origin: 'https://pay.test' };
    const sender = { serviceName: { ja: '見本', en: 'Sample' }, contact: 'help@pay.test' };
    for (const [lang, word] of [
      ['ja', '退会するため'],
      ['en', 'delet'],
    ] as const) {
      const { subject, text } = writeLoginCode({ ...input, before: 'leaving' }, sender, lang);
      expect(subject).toContain(word);
      expect(subject).not.toContain(input.code);
      expect(text).toContain(word);
      expect(text).toContain(input.code);
      expect(text).toContain(`${input.origin}/`);
      // 本番の送り方でも、同じメールになる。
      const mails: { subject: string }[] = [];
      const send = codeSender({ send: (mail) => Promise.resolve(void mails.push(mail)) }, 'x');
      await send({ ...input, email: 'a@example.com', lang, before: 'leaving' });
      expect(mails.map((mail) => mail.subject).join()).toContain(word);
    }
  });
});

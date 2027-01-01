/** 確認コードを送る回数。 */
import { randomUUID } from 'node:crypto';
import { eq, inArray, like } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import { defaultCodeLimits, type MemberAuthOptions } from '@game-api/auth';
import type { MeView } from '@game-api/contracts';
import { deleteExpiredLimits, schema, takeLimit } from '@game-api/db';
import { createService } from '@game-api/server';
import { SERVICE_URL, useHarness } from './support/harness.ts';
import { signInService } from './support/sign-in.ts';

const { orders, rateLimits, users } = schema;
const h = await useHarness();
const MARK = 'signed-in-before';
let addresses = 0;
/** 回数の行はテストの間に残るので、同じ接続元を2度使わない。 */
const nextIp = () => `203.0.113.${(addresses += 1)}`;
const newEmail = () => `${randomUUID()}@example.com`;
const limits = { ...defaultCodeLimits, marksPerEmail: 40 };

type Harness = typeof h;
const setup = (more: Partial<MemberAuthOptions> = {}, on: Harness = h) => {
  const s = signInService(on, undefined, undefined, undefined, { limits, ...more });
  type Browser = ReturnType<typeof s.browser>;
  const ask = (b: Browser, email: string) =>
    b.post('email-otp/send-verification-otp', { email, type: 'sign-in' });
  /** 断られるまで頼み、送った数を返す。 */
  const askAll = async (b: Browser, email: string) => {
    const before = s.sent.length;
    while ((await ask(b, email)).ok);
    return s.sent.length - before;
  };
  const markOf = (b: Browser) => b.cookies.get(MARK) ?? '';
  const withMark = (mark: string) => {
    const b = s.browser();
    b.cookies.set(MARK, mark);
    return b;
  };
  return { ...s, ask, askAll, markOf, withMark };
};
/** だれでも頼める分を、使い切ったことにする。 */
const spend = (on: Harness = h) =>
  on.db.update(rateLimits).set({ count: 1_000 }).where(like(rateLimits.key, 'email:%'));
const idOf = async (email: string, on: Harness = h) =>
  (await on.db.query.users.findFirst({ where: eq(users.email, email) }))?.id ?? '';

test('TC-211-12: 送る数は、設計のとおり', () => {
  expect(defaultCodeLimits).toEqual({
    ...{ marksPerEmail: 50, marksPerIp: 60 },
    ...{ rechecksPerMethod: 50, rechecksPerEmail: 200, rechecksPerIp: 60 },
    linksPerEmail: 5,
  });
});

describe('1つのアドレスに送る数', () => {
  test.each(['同じブラウザで', 'そのたびに新しいブラウザで'])(
    'TC-211-03: %s番号で入り直し続けても、1日に送る数は決まった数で止まる',
    async (way) => {
      const t = setup();
      const email = newEmail();
      let b = t.browser();
      await b.login(email);
      await spend();
      const count = t.sent.length;
      for (let times = 0; times < limits.marksPerEmail + 10; times += 1) {
        if (!(await t.ask(b, email)).ok) break;
        const mark = t.markOf(b);
        await b.post('sign-in/email-otp', { email, otp: t.sent.at(-1)?.code });
        if (way !== '同じブラウザで') b = t.withMark(t.markOf(b));
        expect(t.markOf(b)).not.toBe(mark);
      }
      expect(t.sent.length - count).toBe(limits.marksPerEmail);
    },
  );

  test('TC-211-13: 印を消して入り直し続けても、だれでも頼める分と合わせた数で止まる', async () => {
    const t = setup({ limits: { ...limits, marksPerEmail: 25 } });
    const email = newEmail();
    let b = t.browser();
    for (let isRefused = false; !isRefused;) {
      // 短い間の上限は、待てば戻る。
      await h.db.delete(rateLimits).where(like(rateLimits.key, 'email:600:%'));
      const fresh = t.browser();
      const asked = (await t.ask(fresh, email)).ok ? fresh : b;
      if (asked === b) isRefused = !(await t.ask(b, email)).ok;
      if (isRefused) break;
      await asked.post('sign-in/email-otp', { email, otp: t.sent.at(-1)?.code });
      b = asked;
    }
    expect(t.sent).toHaveLength(20 + 25);
  });

  test('TC-211-05: ほかの人が何度か入って、その分を使い切っても、本人の分は残る', async () => {
    const t = setup();
    const email = newEmail();
    const [mine, ...theirs] = [t.browser(), t.browser(), t.browser(), t.browser()];
    for (const b of [mine, ...theirs]) {
      await h.db.delete(rateLimits);
      await b.login(email);
    }
    await spend();
    for (const b of theirs) expect(await t.askAll(b, email)).toBe(10);
    expect(await t.askAll(mine, email)).toBe(10);
  });

  test('TC-217-02: 本人の分が残る回数は、設計のとおり', async () => {
    const left = async (times: number) => {
      const t = setup({ limits: defaultCodeLimits });
      const email = newEmail();
      const mine = t.browser();
      await mine.login(email);
      const marks: string[] = [];
      for (let time = 0; time < times; time += 1) {
        await h.db.delete(rateLimits);
        const theirs = t.browser();
        await theirs.login(email);
        marks.push(t.markOf(theirs));
        const response = await theirs.request('POST', '/app/me/sign-out-everywhere');
        expect(response.status).toBe(204);
        marks.push(t.markOf(theirs));
      }
      expect(new Set(marks).size).toBe(times * 2);
      await h.db.delete(rateLimits);
      await spend();
      for (const mark of marks) await t.askAll(t.withMark(mark), email);
      return t.askAll(mine, email);
    };
    expect(await left(2)).toBe(10);
    expect(await left(3)).toBe(0);
  });

  test('TC-211-06: 外してつなぎ直しても、その方法で送る数は続きから数える', async () => {
    const t = setup({ limits: { ...limits, rechecksPerEmail: 1_000, linksPerEmail: 1_000 } });
    const email = `${randomUUID()}@gmail.com`;
    const person = { sub: randomUUID(), email, email_verified: true };
    const count = t.sent.length;
    const b = t.browser();
    let isRefused = false;
    for (let times = 0; times < 60 && !isRefused; times += 1) {
      await b.come('google', person);
      isRefused = (await b.request('POST', '/app/me/unlink/code')).status === 429;
      const { linked } = (await (await b.request('GET', '/app/me')).json()) as MeView;
      const input = { link: linked[0]?.id, code: t.sent.at(-1)?.code };
      if (!isRefused) expect((await b.request('POST', '/app/me/unlink', input)).status).toBe(204);
    }
    expect(t.sent.length - count).toBe(50);
  });

  test('TC-211-14: 外したあとのログインで送る分も、入った方法の分に数え、確認コードで入った分は減らさない', async () => {
    const t = setup({ limits: { ...limits, rechecksPerMethod: 6 } });
    const email = `${randomUUID()}@gmail.com`;
    const person = { sub: randomUUID(), email, email_verified: true };
    const recheck = async (b: ReturnType<typeof t.browser>) =>
      (await b.request('POST', '/app/me/unlink/code')).status;
    const answers = [];
    for (let times = 0; times < 2; times += 1) {
      const b = t.browser();
      await b.come('google', person);
      answers.push(await recheck(b));
      const { linked } = (await (await b.request('GET', '/app/me')).json()) as MeView;
      const input = { link: linked[0]?.id, code: t.sent.at(-1)?.code };
      expect((await b.request('POST', '/app/me/unlink', input)).status).toBe(204);
      answers.push(await recheck(b), await recheck(b), await recheck(b));
    }
    expect(answers).toEqual([204, 204, 204, 204, 204, 204, 429, 429]);
    const owner = t.browser();
    await owner.login(email);
    expect(await recheck(owner)).toBe(204);
  });

  test('TC-211-07: 退会して同じアドレスで会員になり直しても、数は続きから数える', async () => {
    const t = setup({ limits: { ...limits, rechecksPerEmail: 7 } });
    const email = newEmail();
    const first = t.browser();
    await first.login(email);
    await spend();
    expect(await t.askAll(first, email)).toBe(10);
    await h.db.delete(rateLimits).where(like(rateLimits.key, 'email:%'));
    const before = await idOf(email);
    await first.request('POST', '/app/me/leave/code');
    const code = t.sent.at(-1)?.code;
    expect((await first.request('POST', '/app/me/leave', { code })).status).toBe(204);

    const recheck = async (b: typeof first) =>
      (await b.request('POST', '/app/me/unlink/code')).status;
    const second = t.browser();
    await second.login(email);
    expect(await idOf(email)).not.toBe(before);
    for (let times = 0; times < 5; times += 1) expect(await recheck(second)).toBe(204);
    const third = t.browser();
    await third.login(email);
    expect([await recheck(third), await recheck(third)]).toEqual([204, 429]);
    // 番号で入ったことのある印の分も、前の10通の続き。
    await spend();
    let sent = 0;
    for (const b of [second, third]) sent += await t.askAll(b, email);
    await h.db.delete(rateLimits).where(like(rateLimits.key, 'email:%'));
    const fourth = t.browser();
    await fourth.login(email);
    await spend();
    sent += await t.askAll(fourth, email);
    await h.db.delete(rateLimits).where(like(rateLimits.key, 'email:%'));
    const fifth = t.browser();
    await fifth.login(email);
    await spend();
    sent += await t.askAll(fifth, email);
    expect(sent).toBe(limits.marksPerEmail - 10);
  });
});

/** 購入を1件済ませる。手元の住所からなら、試しの購入になる。 */
async function buyAs(email: string, origin?: string) {
  const { game } = await h.newGame();
  const userId = await idOf(email);
  await h.db.update(users).set({ birthDate: '1990-01-01' }).where(eq(users.id, userId));
  return h.buy(await h.newPlayer(game.id, userId, origin), 'stage2');
}

describe('1つの接続元から送る数', () => {
  /** 同じ接続元にいる人たち。だれでも頼める分は、使い切っておく。 */
  async function crowd(marksPerIp: number, people: number) {
    const ip = nextIp();
    const t = setup({ limits: { ...limits, marksPerIp }, clientIp: () => ip });
    const all = [];
    for (let i = 0; i < people; i += 1) {
      const [b, email] = [t.browser(), newEmail()];
      await b.login(email);
      all.push({ email, ask: () => t.ask(b, email), askAll: () => t.askAll(b, email) });
    }
    await h.db.update(rateLimits).set({ count: 1_000 }).where(like(rateLimits.key, 'ip:%'));
    return all as [(typeof all)[0], (typeof all)[0], ...typeof all];
  }

  test('TC-211-08: 印で送る分にも上限がある。買ったことのある人には送り、返金したら限る', async () => {
    const [first, second, buyer] = await crowd(12, 3);
    expect((await first.askAll()) + (await second.askAll())).toBe(12);
    expect((await buyer?.ask())?.status).toBe(429);

    const order = await buyAs(buyer?.email ?? '');
    expect((await buyer?.ask())?.status).toBe(200);
    await h.refund(order.id, order.amount);
    expect((await buyer?.ask())?.status).toBe(429);
  });

  test('TC-211-15: 試しの購入だけの人と、返金を受け付けた人と、申し立てのある人は、買ったことのある人に数えない', async () => {
    const [noisy, buyer] = await crowd(10, 2);
    await noisy.askAll();
    await buyAs(buyer.email, 'http://localhost:3000');
    expect((await buyer.ask()).status).toBe(429);
    const order = await buyAs(buyer.email);
    const set = async (values: Partial<typeof orders.$inferInsert>) => {
      const usual = { refundRequestedAt: null, status: 'paid' as const };
      await h.db
        .update(orders)
        .set({ ...usual, ...values })
        .where(eq(orders.id, order.id));
      return (await buyer.ask()).status;
    };
    expect(await set({})).toBe(200);
    expect(await set({ refundRequestedAt: new Date() })).toBe(429);
    expect(await set({ status: 'disputed' })).toBe(429);
    expect(await set({})).toBe(200);
  });

  test('TC-211-16: 上限を超えた人が一度に頼んでも、ほかの処理を待たせない', async () => {
    const [noisy, other] = await crowd(1, 2);
    await noisy.askAll();
    const startedAt = Date.now();
    const answers = await Promise.all(Array.from({ length: 30 }, () => other.ask()));
    expect(new Set(answers.map(({ status }) => status))).toEqual(new Set([429]));
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  }, 60_000);

  test('TC-211-09: 接続元の上限で断られた分は、本人の回数に数えない', async () => {
    const [noisy, quiet] = await crowd(10, 2);
    expect(await noisy.askAll()).toBe(10);
    for (let i = 0; i < 12; i += 1) expect((await quiet.ask()).status).toBe(429);
    await h.db.delete(rateLimits).where(like(rateLimits.key, 'marks-ip:%'));
    expect(await quiet.askAll()).toBe(10);
  });
});

test('TC-211-11: ログインしたあとに送る分も、1つの接続元で限る。印で送る分とは別に数え、買ったことのある人には送る', async () => {
  const ip = nextIp();
  const t = setup({
    limits: { ...limits, marksPerIp: 10, rechecksPerIp: 7 },
    clientIp: () => ip,
  });
  const people: { b: ReturnType<typeof t.browser>; email: string }[] = [];
  for (let i = 0; i < 3; i += 1) {
    const [b, email] = [t.browser(), newEmail()];
    await b.login(email);
    people.push({ b, email });
  }
  const recheck = async (at: number) =>
    (await people[at]?.b.request('POST', '/app/me/unlink/code'))?.status;
  await spend();
  await h.db.update(rateLimits).set({ count: 1_000 }).where(like(rateLimits.key, 'marks-ip:%'));
  const answers = [];
  for (const at of [0, 0, 0, 0, 0, 1, 1, 1]) answers.push(await recheck(at));
  expect(answers).toEqual([204, 204, 204, 204, 204, 204, 204, 429]);
  expect(await recheck(2)).toBe(429);
  await buyAs(people[2]?.email ?? '');
  expect(await recheck(2)).toBe(204);
});

test('TC-211-17: 古い数え上げの片付けは、数えている途中の行を待たない', async () => {
  const keys = ['b', 'a'].map((name) => `${name}:${randomUUID()}`);
  const resetAt = new Date(0);
  await h.db.insert(rateLimits).values(keys.map((key) => ({ key, count: 1, resetAt })));
  const left = () => h.db.$count(rateLimits, inArray(rateLimits.key, keys));
  await h.db.transaction(async (tx) => {
    await takeLimit(tx, keys[0] ?? '', { max: 5, seconds: 60 });
    await deleteExpiredLimits(h.db);
    expect(await left()).toBe(1);
  });
});

test('TC-211-10: 本番の組み立ては、設定に書いた回数と、購入の記録を使う', async () => {
  const codes: { email: string; code: string }[] = [];
  const page = { terms: '/terms', privacy: '/privacy', seller: '/seller' };
  const { app } = await createService({
    ...{ db: h.db, core: h.core, serviceOrigin: SERVICE_URL, links: page },
    scripts: { sdk: '', window: '', console: '', account: '', ops: '' },
    ...{ approveOrigin: 'https://approve.test', authSecret: 'x'.repeat(32), termsVersion: '1' },
    codeLimits: { ...defaultCodeLimits, marksPerIp: 2 },
    clientIp: () => '198.51.100.7',
    sendCode: (mail) => Promise.resolve(void codes.push(mail)),
    countryOf: () => 'JP',
    onError: () => undefined,
  });
  const b = signInService(h, [], SERVICE_URL, app).browser();
  const email = newEmail();
  const ask = async () =>
    (await b.post('email-otp/send-verification-otp', { email, type: 'sign-in' })).status;
  await ask();
  await b.post('sign-in/email-otp', { email, otp: codes.at(-1)?.code });
  await spend();
  expect([await ask(), await ask(), await ask()]).toEqual([200, 200, 429]);
  const bought = vi.spyOn(h.core, 'hasBought').mockResolvedValue(true);
  expect(await ask()).toBe(200);
  // 同じ接続で調べる。別の接続を取ると、一度に頼まれたときに待ち合う。
  expect(bought.mock.calls).toEqual([[await idOf(email), expect.anything()]]);
  bought.mockRestore();
});

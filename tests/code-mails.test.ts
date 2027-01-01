/** 確認コードと新しい端末の知らせを、サービス全体で送る数。 */
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CODE_ATTEMPTS, defaultCodeLimits, type MemberAuthOptions } from '@game-api/auth';
import { MAILS_CROWDED } from '@game-api/contracts';
import { MailRejectedError, type OperatorAlert } from '@game-api/core';
import { deleteExpiredLimits, mailHour, noteRefusal, schema } from '@game-api/db';
import {
  coreFrom,
  createService,
  CODE_TROUBLE_LOGS,
  logCrowdedMails,
  MAILS_CROWDED_LOG,
  practiceRules,
  readSettings,
} from '@game-api/server';
import { en as windowTextEn } from '../apps/window/src/text-en.ts';
import { ja as windowText } from '../apps/window/src/text.ts';
import { temporaryHarness, useHarness } from './support/harness.ts';
import { signInService } from './support/sign-in.ts';
import { trial } from './support/trial.ts';

const { codeMails, mails, operatorAlerts, rateLimits, users } = schema;
const [MINUTE, HOUR] = [60_000, 60 * 60_000];
/** 送信の上限が1日30通なら、確認コードは1日24通、1時間に4通まで。 */
const [PER_DAY, PER_HOUR] = [24, 4];
const alerts: OperatorAlert[] = [];
const h = await useHarness({
  mailsPerDay: 30,
  onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
});
const newEmail = () => `${randomUUID()}@example.com`;
const hourOf = (at = Date.now()) => new Date(Math.floor(at / HOUR) * HOUR);

beforeEach(async () => {
  alerts.length = 0;
  h.sent.length = 0;
  await h.db.delete(codeMails);
  await h.db.delete(rateLimits);
});
afterEach(() => void vi.useRealTimers());
/** 数える1時間の境目を、途中でまたがないようにする。 */
const stopClock = () =>
  vi.useFakeTimers({ toFake: ['Date'], now: hourOf().getTime() + 5 * MINUTE });

const setup = (more: Partial<MemberAuthOptions> = {}) => {
  const s = signInService(h, undefined, undefined, undefined, {
    onNewDevice: h.core.postNewLogin,
    mailShare: h.core.mailShare,
    ...more,
  });
  type Browser = ReturnType<typeof s.browser>;
  const ask = (b: Browser, email: string) =>
    b.post('email-otp/send-verification-otp', { email, type: 'sign-in' });
  /** 断られるまで、知らない人から頼む。送った数を返す。 */
  const fill = async () => {
    const before = s.sent.length;
    while ((await ask(s.browser(), newEmail())).ok);
    return s.sent.length - before;
  };
  return { ...s, ask, fill };
};
/** 1日の分を、使い切ったことにする。いまの1時間には、まだ余りがある。 */
const spendDay = () =>
  h.db.insert(codeMails).values({ hour: hourOf(Date.now() - 2 * HOUR), count: PER_DAY });
const roomAgain = () => h.db.delete(codeMails);
const idOf = async (email: string) =>
  (await h.db.query.users.findFirst({ where: eq(users.email, email) }))?.id ?? '';
/** 生年月日を入れて、本当に買う。 */
async function buyAs(email: string) {
  await h.db.update(users).set({ birthDate: '1990-01-01' }).where(eq(users.email, email));
  const { game } = await h.newGame();
  await h.buy(await h.newPlayer(game.id, await idOf(email)), 'stage2');
}
const crowded = () => alerts.filter(({ kind }) => kind === 'mails_crowded');

describe('確認コード', () => {
  test('TC-213-01: いっぱいの間は、だれが頼んでも同じ文で断り、1通も送らない', async () => {
    const t = setup();
    const [buyer, member] = [newEmail(), newEmail()];
    const [mine, theirs] = [t.browser(), t.browser()];
    await mine.login(buyer);
    await theirs.login(member);
    await buyAs(buyer);
    await spendDay();
    const count = t.sent.length;
    const answers = [];
    for (const [b, email] of [
      [mine, buyer],
      [t.browser(), buyer],
      [theirs, member],
      [t.browser(), newEmail()],
    ] as const) {
      const response = await t.ask(b, email);
      answers.push([response.status, await response.json()]);
    }
    const refused = { code: 'MAILS_CROWDED', message: MAILS_CROWDED.ja };
    expect(answers).toEqual(Array.from({ length: 4 }, () => [429, refused]));
    expect(MAILS_CROWDED.ja).toBe(
      'いまメールが混み合っていて、確認コードを送れません。GoogleやLINEなどでログインするか、時間をおいてください',
    );
    for (const kind of ['unlink', 'leave']) {
      const response = await mine.request('POST', `/app/me/${kind}/code`);
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({
        error: { code: 'mails_crowded', message: MAILS_CROWDED.ja },
      });
    }
    expect(t.sent.length).toBe(count);
  });

  test('TC-213-02: いっぱいの間に頼んだ分は、1人ずつの回数に数えない', async () => {
    const t = setup();
    const email = newEmail();
    const b = t.browser();
    await b.login(email);
    await spendDay();
    for (let times = 0; times < 10; times += 1) {
      expect((await t.ask(b, email)).status).toBe(429);
      expect((await b.request('POST', '/app/me/leave/code')).status).toBe(429);
    }
    await roomAgain();
    expect((await t.ask(b, email)).status).toBe(200);
    expect((await b.request('POST', '/app/me/leave/code')).status).toBe(204);
  });

  test('TC-213-03: いっぱいになる前に届いた番号は、そのまま使える', async () => {
    const t = setup();
    const email = newEmail();
    const b = t.browser();
    await t.ask(b, email);
    await spendDay();
    expect((await t.ask(b, email)).status).toBe(429);
    const otp = t.sent.at(-1)?.code;
    expect((await b.post('sign-in/email-otp', { email, otp })).ok).toBe(true);
  });

  test('TC-213-04: 1人ずつの回数で断った分は、全体の数に数えない', async () => {
    stopClock();
    const t = setup();
    const email = newEmail();
    const b = t.browser();
    for (let times = 0; times < 3; times += 1) await t.ask(b, email);
    await h.db.update(rateLimits).set({ count: 1_000 });
    for (let times = 0; times < 5; times += 1)
      expect((await t.ask(t.browser(), email)).status).toBe(429);
    const [row] = await h.db.select().from(codeMails);
    expect(row?.count).toBe(3);
  });

  test('TC-213-05: 同時に頼まれても、1時間の分も、1日の分も超えない', async () => {
    stopClock();
    const t = setup();
    const askMany = () =>
      Promise.all(Array.from({ length: 12 }, () => t.ask(t.browser(), newEmail())));
    await askMany();
    expect(t.sent).toHaveLength(PER_HOUR);
    await roomAgain();
    await h.db
      .insert(codeMails)
      .values({ hour: hourOf(Date.now() - 2 * HOUR), count: PER_DAY - 2 });
    await askMany();
    expect(t.sent).toHaveLength(PER_HOUR + 2);
  });
});

describe('ほかのメール', () => {
  test('TC-213-06: いっぱいの間も、控えとつないだ知らせはすぐ届き、買える。新しい端末の知らせは、あとからも送らない', async () => {
    const t = setup();
    const email = newEmail();
    const b = t.browser();
    await b.login(email);
    const person = { id: randomUUID() };
    await b.come('line', person);
    await b.post('link/code', { email });
    const otp = t.sent.at(-1)?.code;
    await h.core.deliverMails();
    h.sent.length = 0;
    await spendDay();

    expect((await b.post('link', { otp })).ok).toBe(true);
    // 別のブラウザで入ると、いつもなら知らせが届く。
    expect((await t.browser().come('line', person)).to).toBe('/signed-in');
    await buyAs(email);
    await h.core.deliverMails();
    const kindsOf = async () =>
      (
        await h.db
          .select()
          .from(mails)
          .where(eq(mails.userId, await idOf(email)))
      )
        .map(({ letter, status }) => `${letter.kind} ${status}`)
        .sort();
    expect(await kindsOf()).toEqual(['linked sent', 'receipt sent']);
    await roomAgain();
    await h.core.deliverMails();
    expect(await kindsOf()).toEqual(['linked sent', 'receipt sent']);
    await t.browser().come('line', person);
    expect(await kindsOf()).toContain('new_login waiting');
    const [row] = await h.db.select().from(codeMails);
    expect(row?.count).toBe(1);
  });
});

describe('時間', () => {
  test('TC-213-07: 1時間の分を使い切ると、次の1時間にはまた送れる。1日の分は、日付が変わっても戻らず、24時間たつと戻る', async () => {
    // 途中で、日本の日付も、世界時の日付も変わる。
    const at = new Date('2027-03-01T13:10:00Z').getTime();
    vi.useFakeTimers({ toFake: ['Date'], now: at });
    const t = setup();
    for (let hour = 0; hour < 6; hour += 1) {
      vi.setSystemTime(at + hour * 2.5 * HOUR);
      expect(await t.fill()).toBe(PER_HOUR);
    }
    for (const hours of [15, 20, 23.9, 24.5]) {
      vi.setSystemTime(at + hours * HOUR);
      expect(await t.fill()).toBe(0);
    }
    vi.setSystemTime(at + 25 * HOUR);
    expect(await t.fill()).toBe(PER_HOUR);
  });

  test('TC-213-08: 1日の半分を超えたときに、1回だけ運営に知らせる。同じ送信の会社では送らない', async () => {
    const at = new Date('2027-03-03T00:05:00Z').getTime();
    vi.useFakeTimers({ toFake: ['Date'], now: at });
    const t = setup();
    const email = newEmail();
    const b = t.browser();
    for (let times = 0; times < PER_HOUR; times += 1) await t.ask(b, email);
    expect(crowded()).toEqual([]);
    for (let hour = 1; hour <= 4; hour += 1) {
      vi.setSystemTime(at + hour * HOUR);
      await h.db.delete(rateLimits);
      for (let times = 0; times < 3; times += 1) await t.ask(b, email);
    }
    expect(crowded()).toEqual([
      { kind: 'mails_crowded', state: 'half', count: PER_DAY / 2 + 1, max: PER_DAY },
    ]);

    // 運営のアドレスを決めていても、メールにはしない。
    const mailing = await temporaryHarness({ mailsPerDay: 30, operatorEmail: 'ops@pay.test' });
    for (let times = 0; times < PER_HOUR; times += 1) await mailing.core.mailShare.take();
    expect(await mailing.core.mailShare.take()).toBe(false);
    expect(await mailing.db.select().from(operatorAlerts)).toEqual([]);
  });

  test('TC-217-01: 確認コードを断っている間は、1時間に1回ずつ運営に知らせ、断らなくなると止まる', async () => {
    const at = new Date('2027-03-04T00:05:00Z').getTime();
    vi.useFakeTimers({ toFake: ['Date'], now: at });
    const t = setup();
    const b = t.browser();
    const refusing = (count: number) => [
      { kind: 'mails_crowded', state: 'refusing', count, max: PER_DAY },
    ];
    // 使い切っただけでは知らせない。断った1人目で知らせ、同じ1時間の間は繰り返さない。
    for (let times = 0; times < PER_HOUR; times += 1) await t.ask(b, newEmail());
    expect(crowded()).toEqual([]);
    await Promise.all(Array.from({ length: 10 }, () => t.ask(t.browser(), newEmail())));
    await h.core.mailShare.take();
    expect(crowded()).toEqual(refusing(PER_HOUR));

    // 次の1時間は送れる。1日の分がなくなれば、断っている間、1時間ごとに知らせる。
    alerts.length = 0;
    vi.setSystemTime(at + HOUR);
    expect((await t.ask(b, newEmail())).status).toBe(200);
    expect(crowded()).toEqual([]);
    await h.db.delete(codeMails);
    await h.db.insert(codeMails).values({ hour: hourOf(at), count: PER_DAY });
    for (let hour = 2; hour <= 5; hour += 1) {
      vi.setSystemTime(at + hour * HOUR);
      for (let times = 0; times < 3; times += 1) {
        expect((await t.ask(t.browser(), newEmail())).status).toBe(429);
      }
      expect(crowded()).toEqual(refusing(PER_DAY));
      alerts.length = 0;
    }

    vi.setSystemTime(at + 25 * HOUR);
    expect((await t.ask(b, newEmail())).status).toBe(200);
    expect(crowded()).toEqual([]);
  });

  test('TC-217-03: 断ったことを書くのは1時間に1回だけで、2回目からは、ほかの処理を待たない', async () => {
    const hour = mailHour();
    expect(await noteRefusal(h.db, hour)).toBe(0);
    await h.db.transaction(async (tx) => {
      await tx.select().from(codeMails).for('update');
      expect(await noteRefusal(h.db, hour)).toBeNull();
    });
    // 数えている間に次の1時間になっても、断った1時間のほうに書く。
    vi.useFakeTimers({ toFake: ['Date'], now: hour.getTime() + HOUR });
    expect(await noteRefusal(h.db, hour)).toBeNull();
    expect(await noteRefusal(h.db, mailHour())).toBe(0);
  });

  test('TC-220-03: 同時に断っても、知らせるのは1人目だけ', async () => {
    const hour = mailHour();
    await h.db.insert(codeMails).values({ hour, count: 5, refusedAt: null });
    let both: Promise<(number | null)[]> = Promise.resolve([]);
    await h.db.transaction(async (tx) => {
      await tx.select().from(codeMails).for('update');
      both = Promise.all([noteRefusal(h.db, hour), noteRefusal(h.db, hour)]);
      await vi.waitFor(async () => {
        const waiting = sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
        expect((await h.db.execute(waiting)).rows).toHaveLength(2);
      });
    });
    expect((await both).filter((count) => count !== null)).toEqual([5]);
  });

  test('TC-213-09: 数え終えた古い行は消し、まだ数える行は残す', async () => {
    const values = [0, 24, 26].map((ago) => ({
      hour: hourOf(Date.now() - ago * HOUR),
      count: 1,
      refusedAt: null,
    }));
    await h.db.insert(codeMails).values(values);
    await deleteExpiredLimits(h.db);
    expect(await h.db.select().from(codeMails).orderBy(codeMails.hour)).toEqual(
      values.slice(0, 2).reverse(),
    );
  });
});

test('TC-213-10: 本番の組み立ては、全体の数を使う', async () => {
  const sent: string[] = [];
  const page = { terms: '/terms', privacy: '/privacy', seller: '/seller' };
  const { app } = await createService({
    ...{ db: h.db, core: h.core, serviceOrigin: 'https://pay.test', links: page },
    scripts: { sdk: '', window: '', console: '', account: '', ops: '' },
    ...{ approveOrigin: 'https://approve.test', authSecret: 'x'.repeat(32), termsVersion: '1' },
    codeLimits: defaultCodeLimits,
    sendCode: ({ email }) => Promise.resolve(void sent.push(email)),
    countryOf: () => 'JP',
    onError: () => undefined,
  });
  const ask = async () => {
    const b = signInService(h, [], 'https://pay.test', app).browser();
    return (await b.post('email-otp/send-verification-otp', { email: newEmail(), type: 'sign-in' }))
      .status;
  };
  expect(await ask()).toBe(200);
  await spendDay();
  expect(await ask()).toBe(429);
  expect(sent).toHaveLength(1);
});

test('TC-213-14: 運営への知らせは、警報が拾う印を付けて、記録に1行で書く。ほかの知らせは書かない', async () => {
  stopClock();
  const error = vi.spyOn(console, 'error').mockReturnValue();
  await logCrowdedMails({ kind: 'mails_crowded', state: 'refusing', count: 4, max: 24 });
  await logCrowdedMails({ kind: 'mail_failed', mailId: 'x', letter: 'receipt' });
  expect(error.mock.calls).toEqual([[MAILS_CROWDED_LOG, 'refusing 4/24']]);

  error.mockClear();
  const SERVICE_RULES = JSON.stringify({ ...practiceRules, mailsPerDay: 30 });
  const { mailShare } = coreFrom(readSettings({ ...trial(), SERVICE_RULES }), h);
  for (let times = 0; times < PER_HOUR + 3; times += 1) await mailShare.take();
  expect(error.mock.calls).toEqual([[MAILS_CROWDED_LOG, 'refusing 4/24']]);
  error.mockRestore();
});

test('TC-247-01: 番号の間違いと、送信の失敗を、1回ずつ運営の警報に渡す。ほかの断りは数えず、アドレスは渡さない', async () => {
  const troubles: unknown[][] = [];
  const mailShare = { hasRoom: () => Promise.resolve(true), take: () => Promise.resolve(true) };
  // 知らせる先が壊れても、答えは変わらない。
  const onCodeTrouble = (...given: unknown[]) => {
    troubles.push(given);
    throw new Error('alarm');
  };
  const t = setup({ mailShare, onCodeTrouble });
  const b = t.browser();
  const email = newEmail();
  await b.login(email);
  expect(troubles).toEqual([]);

  const guest = t.browser();
  const other = newEmail();
  await t.ask(guest, other);
  const code = t.sent.at(-1)?.code ?? '';
  const wrong = code === '000000' ? '111111' : '000000';
  const enter = (otp: string) => guest.post('sign-in/email-otp', { email: other, otp });
  expect((await enter(wrong)).ok).toBe(false);
  expect(troubles).toEqual([['wrong']]);
  expect((await enter(code)).ok).toBe(true);
  // 使い終わった番号は、間違いではない。
  expect((await enter(code)).ok).toBe(false);
  expect(troubles).toEqual([['wrong']]);

  // 操作の前の番号も、同じに数える。
  expect((await b.request('POST', '/app/me/leave/code')).ok).toBe(true);
  expect((await b.request('POST', '/app/me/leave', { code: 'abcdef' })).status).toBe(400);
  expect(troubles).toEqual([['wrong'], ['wrong']]);

  // 試せる回数を使い切ったあとと、期限が切れたあとは、数えない。SSO をつなぐ番号は、同じに数える。
  troubles.length = 0;
  const last = t.browser();
  await t.ask(last, newEmail());
  for (let times = 0; times < 5; times += 1)
    await last.post('sign-in/email-otp', { otp: 'abcdef' });
  expect(troubles).toHaveLength(CODE_ATTEMPTS);
  troubles.length = 0;
  await t.ask(last, newEmail());
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + HOUR });
  await last.post('sign-in/email-otp', { otp: 'abcdef' });
  vi.useRealTimers();
  expect(troubles).toEqual([]);
  const linking = t.browser();
  await linking.come('line', { id: `U${randomUUID().replaceAll('-', '')}` });
  await linking.post('link/code', { email: newEmail() });
  await linking.post('link', { otp: 'abcdef' });
  expect(troubles).toEqual([['wrong']]);

  troubles.length = 0;
  t.outage.mail = true;
  expect((await t.ask(t.browser(), newEmail())).status).toBe(503);
  expect((await b.request('POST', '/app/me/leave/code')).ok).toBe(false);
  const failure = expect.any(Error) as Error;
  expect(troubles).toEqual([
    ['unsent', failure],
    ['unsent', failure],
  ]);
});

test('TC-247-02: 本番の組み立ては、つまずきを、印だけの1行で記録に書く。宛先がないアドレスは、送る側の故障に数えない', async () => {
  const mailing: { error: Error | null } = { error: null };
  const page = { terms: '/terms', privacy: '/privacy', seller: '/seller' };
  const { app } = await createService({
    ...{ db: h.db, core: h.core, serviceOrigin: 'https://pay.test', links: page },
    scripts: { sdk: '', window: '', console: '', account: '', ops: '' },
    ...{ approveOrigin: 'https://approve.test', authSecret: 'x'.repeat(32), termsVersion: '1' },
    codeLimits: defaultCodeLimits,
    sendCode: () => (mailing.error ? Promise.reject(mailing.error) : Promise.resolve()),
    countryOf: () => 'JP',
    onError: () => undefined,
  });
  const b = signInService(h, [], 'https://pay.test', app).browser();
  const ask = () =>
    b.post('email-otp/send-verification-otp', { email: newEmail(), type: 'sign-in' });
  const error = vi.spyOn(console, 'error').mockReturnValue();
  try {
    await ask();
    await b.post('sign-in/email-otp', { otp: 'abcdef' });
    expect(error.mock.calls).toEqual([[CODE_TROUBLE_LOGS.wrong]]);
    for (mailing.error of [new MailRejectedError('no such address'), new Error('down')])
      expect((await ask()).status).toBe(503);
    expect(error.mock.calls).toEqual([[CODE_TROUBLE_LOGS.wrong], [CODE_TROUBLE_LOGS.unsent]]);
  } finally {
    error.mockRestore();
  }
});

describe('SSO をつなぐ回数', () => {
  /** 全体の数には当てない。 */
  const mailShare = { hasRoom: () => Promise.resolve(true), take: () => Promise.resolve(true) };

  test('TC-213-11: 1つのアドレスで、1日に6回目からは、つながない。外すことはできる。退会して入り直しても続きから数える', async () => {
    const t = setup({ mailShare });
    const email = newEmail();
    const b = t.browser();
    await b.login(email);
    const person = { id: randomUUID() };
    const link = async () => {
      await b.come('line', person);
      await b.post('link/code', { email });
      return b.post('link', { otp: t.sent.at(-1)?.code });
    };
    const unlink = async () => {
      const me = (await (await b.request('GET', '/app/me')).json()) as {
        linked: { id: string }[];
      };
      await b.request('POST', '/app/me/unlink/code');
      const input = { link: me.linked[0]?.id, code: t.sent.at(-1)?.code };
      return (await b.request('POST', '/app/me/unlink', input)).status;
    };
    expect(defaultCodeLimits.linksPerEmail).toBe(5);
    for (let times = 0; times < 3; times += 1) {
      expect((await link()).status).toBe(200);
      expect(await unlink()).toBe(204);
    }
    await b.request('POST', '/app/me/leave/code');
    const code = t.sent.at(-1)?.code;
    expect((await b.request('POST', '/app/me/leave', { code })).status).toBe(204);
    expect((await link()).status).toBe(200);
    expect(await unlink()).toBe(204);
    expect((await link()).status).toBe(200);
    expect(await unlink()).toBe(204);
    expect(await t.reasonOf(await link())).toEqual([429, 'TOO_MANY_LINKS']);
    const row = await h.db.query.userAccounts.findFirst({
      where: eq(schema.userAccounts.accountId, person.id),
    });
    expect(row).toBeUndefined();
  });

  test('TC-213-12: 上限に届いたあとも、つないであるものは外せる', async () => {
    const t = setup({ mailShare, limits: { ...defaultCodeLimits, linksPerEmail: 1 } });
    const email = `${randomUUID()}@gmail.com`;
    const person = { sub: randomUUID(), email, email_verified: true };
    const b = t.browser();
    await b.login(email);
    expect((await b.come('google', person)).to).toBe('/signed-in');
    const me = (await (await b.request('GET', '/app/me')).json()) as { linked: { id: string }[] };
    expect(me.linked).toHaveLength(1);
    await b.request('POST', '/app/me/unlink/code');
    const input = { link: me.linked[0]?.id, code: t.sent.at(-1)?.code };
    expect((await b.request('POST', '/app/me/unlink', input)).status).toBe(204);
    // コードなしでつなげる Google も、同じ数に入る。
    expect((await b.come('google', person)).to).toContain('error=TOO_MANY_LINKS');
    const row = await h.db.query.userAccounts.findFirst({
      where: eq(schema.userAccounts.accountId, person.sub),
    });
    expect(row).toBeUndefined();
  });
});

test('TC-213-15: 断ったわけは、購入画面に、日本語でも英語でも出る', () => {
  for (const { login } of [windowText, windowTextEn]) {
    expect(login.errors.TOO_MANY_LINKS).toBeTruthy();
    expect(Object.values(MAILS_CROWDED)).toContain(login.errors.MAILS_CROWDED);
  }
});

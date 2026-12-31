/** 本物のメールサーバーへの送り方。相手は、手元に立てた偽のサーバーだけ。 */
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { codeSender } from '../apps/server/src/screens.ts';
import { createApp } from '@game-api/api';
import { createMemberAuth } from '@game-api/auth';
import { MailRejectedError, writeLoginCode, type OperatorAlert } from '@game-api/core';
import { schema } from '@game-api/db';
import { readSmtpSettings, SmtpMailer } from '@game-api/mail';
import { SERVICE_URL, temporaryHarness } from './support/harness.ts';
import { certificate, fakeSmtp, HANGUP, SILENCE } from './support/smtp.ts';

const USER = 'sender@pay.test';
const PASSWORD = 'p@ss word/秘密';
const base64 = (text: string) => Buffer.from(text).toString('base64');
const tls = certificate();

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type Options = Partial<ConstructorParameters<typeof SmtpMailer>[0]>;

async function setup(server: Parameters<typeof fakeSmtp>[0] = {}, options: Options = {}) {
  const smtp = await fakeSmtp({ tls, ...server });
  onTestFinished(smtp.close);
  const errors: string[] = [];
  const mailer = new SmtpMailer({
    ...{ host: '127.0.0.1', port: smtp.port, implicitTls: server.implicitTls ?? false },
    ...{ user: USER, password: PASSWORD, from: 'no-reply@pay.test' },
    ...{ ca: smtp.ca, onError: (reason) => errors.push(reason), ...options },
  });
  return { smtp, mailer, errors };
}

const letter = (values: Partial<Parameters<SmtpMailer['send']>[0]> = {}) => ({
  ...{
    id: randomUUID(),
    to: 'buyer@example.com',
    fromName: 'テスト',
    subject: '購入の控え',
    text: '本文\n',
  },
  ...values,
});
const failure = (sending: Promise<void>) =>
  sending.then(
    () => {
      throw new Error('送れてしまった');
    },
    (error: unknown) => error as Error,
  );
const header = (mail: { headers: [string, string][] } | undefined, name: string) =>
  mail?.headers.filter(([key]) => key === name).map(([, value]) => value) ?? [];

describe('送る', () => {
  test.each([
    ['途中から暗号化する相手(587)', false],
    ['最初から暗号化する相手(465)', true],
  ])('TC-6-01: %sに、日本語が文字化けせずに届く', async (_, implicitTls) => {
    const { smtp, mailer } = await setup({ implicitTls });
    const subject = `【テスト】${'「武器ガチャ（5回）」の控え🎮'.repeat(6)}`;
    const text = ['品: 剣🗡️', '.', '..点で始まる行', `${'長い行'.repeat(500)}`, '終わり', ''].join(
      '\n',
    );
    await mailer.send(letter({ subject, text }));
    expect(smtp.received).toHaveLength(1);
    const [mail] = smtp.received;
    expect(mail).toMatchObject({ from: 'no-reply@pay.test', to: ['buyer@example.com'], text });
    expect(header(mail, 'subject')).toEqual([subject]);
    expect(header(mail, 'from')).toEqual(['テスト <no-reply@pay.test>']);
    expect(header(mail, 'to')).toEqual(['buyer@example.com']);
    // 暗号化の前に、名前、パスワード、宛先を話していない。
    expect(smtp.overheard().filter((line) => !/^(EHLO|STARTTLS)/.test(line))).toEqual([]);
    expect(smtp.commands.map(({ line }) => line)).toContain(
      `AUTH PLAIN ${base64(`\0${USER}\0${PASSWORD}`)}`,
    );
  });

  test('TC-6-03: 同じ id なら Message-ID も同じで、違う id なら違う', async () => {
    const { smtp, mailer } = await setup();
    const mail = letter();
    await mailer.send(mail);
    await mailer.send(mail);
    await mailer.send(letter());
    const [first, again, other] = smtp.received.map((one) => header(one, 'message-id'));
    expect(first).toEqual([`<${mail.id}@pay.test>`]);
    expect(again).toEqual(first);
    expect(other).not.toEqual(first);
  });

  test('TC-6-04: 件名の改行で、見出しや宛先を足せない', async () => {
    const { smtp, mailer } = await setup();
    await mailer.send(
      letter({ subject: '控え\r\nBcc: other@example.com\nX-Added: 1\r\n\r\n偽の本文' }),
    );
    const [mail] = smtp.received;
    expect(mail?.to).toEqual(['buyer@example.com']);
    expect(mail?.text).toBe('本文\n');
    expect(header(mail, 'bcc')).toEqual([]);
    expect(header(mail, 'x-added')).toEqual([]);
    expect(header(mail, 'subject')[0]).toContain('控え');
  });

  test.each([
    'buyer@example.com\r\nBcc: other@example.com',
    'buyer@example.com>\r\nRCPT TO:<other@example.com',
    'buyer@example.com, other@example.com',
    'other@example.com <buyer@example.com>',
    '',
  ])('TC-6-05: 1つのアドレスでない宛先 %j には、何も送らない', async (to) => {
    const { smtp, mailer } = await setup();
    await failure(mailer.send(letter({ to })));
    expect(smtp.received).toEqual([]);
    expect(smtp.commands.filter(({ line }) => /^RCPT/i.test(line))).toEqual([]);
  });
});

describe('断られたとき', () => {
  test.each([
    '550 No Such User Here',
    '550 Unrouteable address: Unknown user',
    '550 Recipient address rejected: User unknown in virtual mailbox table',
    '550 The email account that you tried to reach does not exist',
    '553 Invalid recipient',
    // アドレスの中の言葉は、断ったわけとして読まない。
    '550 <spam-sender@example.com>: no such user',
    '550 5.1.1 User unknown',
    '550-5.1.1 The account does not exist.\r\n550 5.1.1 Check for typos',
    '550 5.1.2 Bad destination',
    '550 5.1.3 Bad syntax',
    '550 5.1.6 Mailbox has moved',
    '556 5.1.10 Domain does not accept mail',
    '550 5.2.1 Mailbox disabled',
    '554 5.1.1 Sender said: no such user',
    '550 5.1.1 Recipient address rejected: User unknown in relay recipient table',
    '550 5.1.10 RESOLVER.ADR.RecipientNotFound; Recipient not found by SMTP address lookup',
    '550 5.1.2 Domain not found in DNS',
  ])('TC-6-06: 「%s」は、宛先がないと伝える', async (reply) => {
    const { smtp, mailer } = await setup();
    smtp.replies.RCPT = reply;
    expect(await failure(mailer.send(letter()))).toBeInstanceOf(MailRejectedError);
    expect(smtp.received).toEqual([]);
  });

  test.each([
    ['RCPT', '451 Try again later'],
    ['RCPT', '450 4.1.1 Mailbox busy'],
    ['RCPT', '450 5.1.1 Not now'],
    ['RCPT', '421 Too many connections'],
    ['RCPT', '452 4.2.2 Mailbox full'],
    ['RCPT', '552 5.2.2 Mailbox full'],
    ['RCPT', '554 Transaction failed'],
    ['RCPT', '503 5.5.1 Bad sequence'],
    ['RCPT', '550 5.7.1 Relaying denied'],
    ['RCPT', '550 5.1.8 Sender domain not found'],
    ['RCPT', '550 5.1.10.1 Listed'],
    ['RCPT', '550 relay not permitted'],
    ['RCPT', '550 Sender verify failed'],
    ['RCPT', '550 Authentication required'],
    ['RCPT', '550-Your address is\r\n550 blocked by a blacklist'],
    ['RCPT', '550 Rejected as spam'],
    ['RCPT', '550 Administrative prohibition'],
    ['RCPT', '550 Access denied by policy'],
    // 番号は「宛先がない」と同じでも、こちらの送りすぎや利用停止、どちらとも言えないもの。
    ['RCPT', '550 Return address does not exist'],
    ['RCPT', '550 From address does not exist'],
    ['RCPT', '550 PTR record for your address not found'],
    ['RCPT', '550 Recipient unknown: temporary lookup failure'],
    ['RCPT', '550 5.1.1 Relay access denied'],
    ['RCPT', '550 5.1.2 Sender domain not found'],
    ['RCPT', '550 Outgoing mail from "sender@pay.test" has been suspended.'],
    ['RCPT', '550 Domain pay.test has exceeded the max emails per hour (100/100 (100%)) allowed.'],
    ['RCPT', '550 Daily sending quota exceeded'],
    ['RCPT', '550 Your account has been suspended'],
    ['RCPT', '550 Your account does not exist'],
    ['RCPT', '550 Message rejected'],
    ['RCPT', '550 Service unavailable'],
    ['RCPT', '550 You must check for new mail first'],
    ['RCPT', '550 Requested action not taken: mailbox unavailable'],
    ['RCPT', '551 User not local'],
    ['RCPT', '553 Mailbox name not allowed'],
    ['RCPT', '550 5.2.1 The user you are trying to contact is receiving mail too quickly'],
    ['RCPT', '553 sorry, that domain is not in my list of allowed rcpthosts'],
    ['greeting', '554 No service'],
    ['EHLO', '550 Bad name'],
    ['STARTTLS', '454 4.7.0 Not available'],
    ['AUTH', '535 5.7.8 Bad credentials'],
    ['AUTH', '550 5.1.1 Unknown user'],
    ['MAIL', '550 5.1.1 Unknown sender'],
    ['MAIL', '553 Sender not allowed'],
    ['DATA', '554 5.5.1 No valid recipients'],
    ['body', '550 5.7.1 Looks like spam'],
    ['body', '550 Message rejected'],
    ['body', '452 4.3.1 Out of storage'],
  ] as const)('TC-6-07: %s への「%s」は、受け取る人のせいにしない', async (step, reply) => {
    const { smtp, mailer } = await setup();
    smtp.replies[step] = reply;
    expect(await failure(mailer.send(letter()))).not.toBeInstanceOf(MailRejectedError);
    expect(smtp.received).toEqual([]);
    // 相手が直れば、同じ道具でそのまま送れる。
    smtp.replies[step] = undefined;
    await mailer.send(letter());
    expect(smtp.received).toHaveLength(1);
  });

  test('TC-6-08: まとめて送る相手でも、差出人の拒否を宛先のせいにしない', async () => {
    const { smtp, mailer } = await setup({
      extensions: ['STARTTLS', 'AUTH PLAIN', 'PIPELINING'],
    });
    smtp.replies.MAIL = '550 5.1.1 Unknown sender';
    smtp.replies.RCPT = '503 5.5.1 Need MAIL first';
    expect(await failure(mailer.send(letter()))).not.toBeInstanceOf(MailRejectedError);
    smtp.replies.MAIL = undefined;
    smtp.replies.RCPT = '550 5.1.1 User unknown';
    expect(await failure(mailer.send(letter()))).toBeInstanceOf(MailRejectedError);
  });

  test.each(['greeting', 'EHLO', 'STARTTLS', 'AUTH', 'MAIL', 'RCPT', 'DATA', 'body'] as const)(
    'TC-6-09: %s で切れたり、返事が来なかったりしたら、ふつうのエラーで終わる',
    async (step) => {
      const { smtp, mailer } = await setup();
      smtp.replies[step] = HANGUP;
      expect(await failure(mailer.send(letter()))).not.toBeInstanceOf(MailRejectedError);
      const hurried = await setup({}, { timeoutMs: 300 });
      hurried.smtp.replies[step] = SILENCE;
      const error = await failure(hurried.mailer.send(letter()));
      expect(error).not.toBeInstanceOf(MailRejectedError);
      expect(error.message).toContain('時間');
    },
  );

  test('TC-6-10: 動いていないサーバーには、つなげない', async () => {
    const { smtp, mailer } = await setup();
    await smtp.close();
    expect(await failure(mailer.send(letter()))).not.toBeInstanceOf(MailRejectedError);
  });
});

describe('暗号化', () => {
  test('TC-6-11: 暗号化できない相手には、名前もパスワードも宛先も話さない', async () => {
    const { smtp, mailer } = await setup({ extensions: ['AUTH PLAIN LOGIN'] });
    await failure(mailer.send(letter()));
    expect(smtp.received).toEqual([]);
    expect(smtp.overheard().filter((line) => !/^(EHLO|STARTTLS)/.test(line))).toEqual([]);
  });

  test('TC-6-12: 最初から暗号化するはずの相手が平文なら、送らない', async () => {
    const { smtp, mailer } = await setup({}, { implicitTls: true, timeoutMs: 2_000 });
    await failure(mailer.send(letter()));
    expect(smtp.received).toEqual([]);
    expect(smtp.commands).toEqual([]);
  });

  test.each([false, true])(
    'TC-6-13: 信じられない証明書や、別の名前の証明書なら送らない(最初から暗号化: %s)',
    async (implicitTls) => {
      // 環境変数で確認を切られていても、確かめる。
      // eslint-disable-next-line no-restricted-syntax -- 切られていても、確かめ続けることを見る
      vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
      const other = certificate('DNS:other.example');
      for (const { smtp, mailer } of [
        await setup({ implicitTls }, { ca: other.cert }),
        await setup({ implicitTls, tls: other }),
      ]) {
        await failure(mailer.send(letter()));
        expect(smtp.received).toEqual([]);
        expect(smtp.commands.filter(({ line }) => /^(AUTH|MAIL)/.test(line))).toEqual([]);
      }
    },
  );

  test('TC-6-14: ログインを受け付けない相手には、ログインせずに送ることはしない', async () => {
    const { smtp, mailer } = await setup({ extensions: ['STARTTLS'] });
    smtp.replies.AUTH = '502 5.5.1 Not implemented';
    await failure(mailer.send(letter()));
    expect(smtp.commands.filter(({ line }) => /^MAIL/.test(line))).toEqual([]);
  });
});

describe('設定', () => {
  const env = {
    ...{ SMTP_HOST: 'mail.pay.test', SMTP_PORT: '587', SMTP_USER: USER },
    ...{ SMTP_PASSWORD: PASSWORD, MAIL_FROM: 'no-reply@pay.test' },
  };

  test('TC-6-15: そろっていれば読み、465 だけを最初から暗号化する', () => {
    const settings = {
      ...{ host: 'mail.pay.test', port: 587, implicitTls: false },
      ...{ user: USER, password: PASSWORD, from: 'no-reply@pay.test' },
    };
    expect(readSmtpSettings(env)).toEqual(settings);
    expect(readSmtpSettings({ ...env, SMTP_PORT: ' 465 ' })).toEqual({
      ...settings,
      ...{ port: 465, implicitTls: true },
    });
    for (const port of [1, 464, 466, 65_535]) {
      expect(readSmtpSettings({ ...env, SMTP_PORT: `${port}` })).toEqual({ ...settings, port });
    }
  });

  test('TC-6-16: 1つもなければ null。空白だけの値は、ないのと同じ', () => {
    expect(readSmtpSettings({ OTHER: 'x' })).toBeNull();
    expect(
      readSmtpSettings({ SMTP_HOST: '', SMTP_PORT: ' ', SMTP_USER: undefined, MAIL_FROM: '' }),
    ).toBeNull();
  });

  test.each(Object.keys(env))('TC-6-17: %s だけがなければ、その名前だけを出して止まる', (name) => {
    let message = '';
    try {
      readSmtpSettings({ ...env, [name]: '' });
    } catch (error) {
      message = String(error);
    }
    expect(message).toContain(name);
    for (const [other, value] of Object.entries(env)) {
      if (other !== name) expect(message).not.toContain(other);
      expect(message).not.toContain(value);
    }
  });

  test.each([
    ['SMTP_PORT', '0'],
    ['SMTP_PORT', '65536'],
    ['SMTP_PORT', '58.7'],
    ['SMTP_PORT', '-1'],
    ['SMTP_PORT', 'smtps'],
    ['MAIL_FROM', 'pay.test'],
    ['MAIL_FROM', 'テスト <no-reply@pay.test>'],
    ['MAIL_FROM', 'a@pay.test, b@pay.test'],
    ['MAIL_FROM', 'a@pay.test\nBcc: b@pay.test'],
  ])('TC-6-18: %s が %j なら、値は出さずに止まる', (name, value) => {
    const read = () => readSmtpSettings({ ...env, [name]: value });
    expect(read).toThrow(name);
    expect(read).not.toThrow(value);
  });
});

describe('記録に残さない', () => {
  test('TC-6-19: 相手が言葉を返してきても、エラーにパスワードと本文は入らない', async () => {
    const { smtp, mailer, errors } = await setup();
    const secrets = [PASSWORD, base64(PASSWORD), base64(`\0${USER}\0${PASSWORD}`), '246810'];
    for (const step of ['AUTH', 'body'] as const) {
      for (const code of [500, 421]) {
        smtp.replies[step] = (line) => `${code} unknown: ${base64(PASSWORD)} ${line.trim()}`;
        const error = await failure(mailer.send(letter({ text: '246810' })));
        const shown = inspect(error, { depth: null, showHidden: true }) + JSON.stringify(error);
        expect(shown).toContain(`${code}`);
        for (const secret of secrets) expect(shown).not.toContain(secret);
      }
      smtp.replies[step] = undefined;
    }
    // わけは毎回出す。そこにも、秘密は入らない。
    expect(errors).toHaveLength(4);
    expect(errors.join()).toContain('メールを送れませんでした');
    for (const secret of [...secrets, 'buyer@example.com'])
      expect(errors.join()).not.toContain(secret);
    for (const secret of secrets) {
      expect(inspect(mailer, { depth: null, showHidden: true })).not.toContain(secret);
    }
  });

  test('TC-6-20: 確認コードが届いてログインでき、端末には出ない', async () => {
    const { smtp, mailer } = await setup();
    const h = await temporaryHarness({});
    const logged: unknown[][] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => void logged.push(args));
    }
    const auth = createMemberAuth({
      onLeave: undefined,
      ...{ db: h.db, serviceOrigin: SERVICE_URL, secret: 'test-only-secret-test-only-secret' },
      termsVersion: 'x',
      onNewDevice: () => Promise.resolve(),
      onLinked: () => Promise.resolve(),
      sendCode: codeSender(mailer, 'help@pay.test'),
    });
    const app = createApp({
      countryOf: () => 'JP',
      core: h.core,
      serviceOrigin: SERVICE_URL,
      auth,
    });
    let cookie = '';
    const request = async (path: string, body: object) => {
      const response = await app.request(`${SERVICE_URL}/auth/${path}`, {
        ...{ method: 'POST', body: JSON.stringify(body) },
        headers: { origin: SERVICE_URL, 'content-type': 'application/json', cookie },
      });
      cookie = response.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      return response;
    };
    const email = `${randomUUID()}@example.com`;
    await request('email-otp/send-verification-otp', { email, type: 'sign-in' });
    const [mail] = smtp.received;
    expect(mail?.to).toEqual([email]);
    // 本番と同じ組み立てで、番号を入れてよい画面の住所も載る。
    expect(mail?.text).toContain(`${SERVICE_URL}/ で始まる`);
    const otp = /\d{6}/.exec(mail?.text ?? '')?.[0] ?? '';
    expect((await request('sign-in/email-otp', { email, otp })).status).toBe(200);

    // 送れなかったときは部品がエラーを端末に出すので、そこにも混ざらないことを見る。
    let refused = '';
    smtp.replies.body = (text) => {
      refused = /\d{6}/.exec(text)?.[0] ?? '';
      return `550 rejected: ${text.replaceAll('\n', ' ')}`;
    };
    await request('email-otp/send-verification-otp', { email, type: 'sign-in' });
    expect(refused).toMatch(/^\d{6}$/);
    const shown = inspect(logged, { depth: null });
    expect(shown).toContain('550');
    for (const secret of [otp, refused, PASSWORD]) expect(shown).not.toContain(secret);
  });

  test('TC-6-21: 番号の文に、番号、使える時間、問い合わせ先が入り、件名には番号が出ない', () => {
    const { subject, text } = writeLoginCode(
      { code: '012345', minutes: 5, origin: 'https://pay.test' },
      { serviceName: { ja: 'テスト', en: 'Test' }, contact: 'help@pay.test' },
    );
    expect(subject).toBe('【テスト】確認コードのお知らせ');
    for (const part of [
      '012345',
      '5分',
      'https://pay.test/ で始まる',
      'お問い合わせ: help@pay.test',
    ]) {
      expect(text).toContain(part);
    }
  });

  test('TC-197-20: SSO をつなぐための番号のメールは、件名と本文で、何の番号かが分かる', () => {
    for (const [linking, name] of [
      ['line', 'LINE'],
      ['github', 'GitHub'],
      ['google', 'Google'],
    ] as const) {
      for (const [lang, said] of [
        ['ja', `${name}でのログインを、この会員につなぐための確認コードです`],
        ['en', `This code connects ${name} to your account`],
      ] as const) {
        const { subject, text } = writeLoginCode(
          { ...{ code: '012345', minutes: 5, origin: 'https://pay.test' }, linking },
          { serviceName: { ja: 'テスト', en: 'Test' }, contact: 'help@pay.test' },
          lang,
        );
        expect(subject).toContain(name);
        expect(subject).not.toContain('012345');
        for (const part of [said, '012345', 'https://pay.test/', 'help@pay.test'])
          expect(text).toContain(part);
      }
    }
  });
});

describe('送る予定とつないだとき', () => {
  async function connected() {
    const { smtp, mailer } = await setup();
    const alerts: OperatorAlert[] = [];
    const h = await temporaryHarness({
      mailer,
      onOperatorAlert: (alert) => Promise.resolve(void alerts.push(alert)),
    });
    const userId = await h.newUser();
    await h.db.insert(schema.mails).values({
      ...{ userId, key: randomUUID() },
      letter: { kind: 'sales_resumed', gameName: 'テストゲーム' },
    });
    const look = async () => ({
      mail: await h.db.query.mails.findFirst({ where: eq(schema.mails.userId, userId) }),
      user: await h.db.query.users.findFirst({ where: eq(schema.users.id, userId) }),
    });
    const hurry = () =>
      h.db
        .update(schema.mails)
        .set({ nextAttemptAt: new Date(0) })
        .where(eq(schema.mails.userId, userId));
    return { ...h, smtp, alerts, look, hurry };
  }

  test('TC-6-22: 宛先がなければ、その会員には送るのをやめる', async () => {
    const h = await connected();
    h.smtp.replies.RCPT = '550 5.1.1 User unknown';
    await h.core.deliverMails();
    const { mail, user } = await h.look();
    expect(mail?.status).toBe('failed');
    expect(user?.mailBlockedAt).not.toBeNull();
    expect(h.alerts).toHaveLength(1);
  });

  test('TC-6-23: 届いたのに返事の前に切れても、送り直しは同じメールだと分かる', async () => {
    const h = await connected();
    const seen: string[] = [];
    h.smtp.replies.AUTH = '535 5.7.8 Bad credentials';
    await h.core.deliverMails();
    expect(await h.look()).toMatchObject({
      mail: { status: 'waiting', attempts: 1 },
      user: { mailBlockedAt: null },
    });
    h.smtp.replies.AUTH = undefined;
    h.smtp.replies.body = HANGUP;
    await h.hurry();
    await h.core.deliverMails();
    expect((await h.look()).mail).toMatchObject({ status: 'waiting', attempts: 2 });
    h.smtp.replies.body = undefined;
    await h.hurry();
    expect(await h.core.deliverMails()).toBe(1);
    const { mail } = await h.look();
    expect(mail?.status).toBe('sent');
    seen.push(...h.smtp.received.flatMap((one) => header(one, 'message-id')));
    expect(seen).toEqual([`<${mail?.id}@pay.test>`]);
    expect(h.alerts).toEqual([]);
  });
});

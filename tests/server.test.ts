/** 本番用の起動。設定の点検、前に置くプロキシ、裏の仕事、止まり方を確かめる。 */
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { desc, eq, sql } from 'drizzle-orm';
import { JSDOM } from 'jsdom';
import { describe, expect, inject, onTestFinished, test, vi } from 'vitest';
import { SHARED_FOREVER } from '@game-api/api';
import { connect, schema } from '@game-api/db';
import { SDK_PATH, signInProviders } from '@game-api/contracts';
import { payoutPeriod, today } from '@game-api/core';
import {
  buildFiles,
  bundleScripts,
  clientIpFrom,
  countryFrom,
  coreFrom,
  createWeb,
  openDatabase,
  practiceRules,
  queueJobs,
  readPayoutSettings,
  readSettings,
  SIGN_IN_SETTINGS,
  rounds,
  runOnce,
  serveHealth,
  SettingsError,
  startJobs,
  sweep,
  type Env,
  type Job,
} from '@game-api/server';
import { emptyDatabase, testDatabase } from './support/database.ts';
import { catalog, payoutRules, sdkTag, temporaryHarness } from './support/harness.ts';
import { Passkey } from './support/passkey.ts';
import { ORIGIN, proofKey, random, signingKey, trial } from './support/trial.ts';

/** すべての数を、練習用とは違う値にする。 */
const ownRules = () => {
  const changed = (value: unknown): unknown => {
    if (typeof value === 'number') return value + 1;
    if (Array.isArray(value)) return value.map(changed);
    if (typeof value !== 'object' || value === null) return value;
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, changed(inner)]));
  };
  const rules = changed(practiceRules) as typeof practiceRules;
  return { ...rules, checks: { ...rules.checks, refunds: null } };
};

const problemsOf = (env: Env): string[] => {
  try {
    readSettings(env);
    return [];
  } catch (error) {
    if (error instanceof SettingsError) return error.problems;
    throw error;
  }
};
/** 3つの SSO の鍵。 */
const ssoSettings = (): Env =>
  Object.fromEntries(
    signInProviders.flatMap((provider) => {
      const { id, secret } = SIGN_IN_SETTINGS[provider];
      return [
        [id, `${provider}-client`],
        [secret, `${provider}-secret`],
      ];
    }),
  );
const live = (): Env => ({
  ...trial(),
  ...{ SERVICE_MODE: 'production', SERVICE_RULES: JSON.stringify(ownRules()) },
  ...{ STRIPE_SECRET_KEY: 'rk_live_secret', STRIPE_PUBLISHABLE_KEY: 'pk_live_public' },
  ...ssoSettings(),
});

describe('設定の点検', () => {
  test('TC-9-01: そろっていれば読める。1つでも足りなければ、その名前を出して起動しない', () => {
    const env = trial();
    expect(readSettings(env)).toMatchObject({
      ...{ mode: 'trial', origin: ORIGIN, port: 8787, providers: {}, rules: practiceRules },
      browser: { url: 'ws://browser:8787' },
      proxy: { ipHeader: 'cf-connecting-ip', countryHeader: 'cf-ipcountry' },
    });
    for (const name of Object.keys(env)) {
      const problems = problemsOf({ ...env, [name]: ' ' });
      expect(problems, name).not.toEqual([]);
      expect(problems.join('\n'), name).toContain(name);
    }
    // まとめて知らせる。1つずつ直しては起動し直す、とならないように。
    const all = problemsOf({}).join('\n');
    for (const name of Object.keys(env)) expect(all).toContain(name);
  });

  test('TC-161-25: 承認の画面は、サービスとは別の住所に置く。送金の鍵を、サーバーの設定に入れない', () => {
    const problems = (more: Env) => problemsOf({ ...trial(), ...more }).join('\n');
    expect(problems({ APPROVE_ORIGIN: ORIGIN })).toMatch(/^APPROVE_ORIGIN: サービスの住所とは別/);
    const FORMER_ORIGINS = 'https://approve.example.com';
    expect(problems({ FORMER_ORIGINS })).toMatch(/^APPROVE_ORIGIN: /);
    const told = problems({ STRIPE_PAYOUT_KEY: 'rk_test_do-not-show' });
    expect(told).toMatch(/^STRIPE_PAYOUT_KEY: payout にだけ/);
    expect(told).not.toContain('do-not-show');
  });

  test('TC-161-26: 振込のプログラムの設定は、足りないものをまとめて知らせ、本番では控えをファイルに置かせない', () => {
    const payout: Env = {
      ...{ STRIPE_PAYOUT_KEY: 'rk_test_payout', PAYOUT_APPROVERS: new Passkey().approverLine },
      ...{ REFUND_DAY_LIMIT: '1', LOSS_UNSIGNED_LIMIT: '2', LOSS_LIMIT: '3', PAYOUT_TABLE: 'book' },
      OPEN_LOSS_LIMIT: String(practiceRules.lossRule.total),
    };
    const settings = readSettings(trial());
    const read = (more: Env, mode = settings.mode) =>
      readPayoutSettings({ ...payout, ...more }, { ...settings, mode });
    expect(read({})).toMatchObject({
      ...{ stripe: { secretKey: 'rk_test_payout' }, book: { table: 'book' } },
      limits: { refundsPerDay: 1, unsignedLoss: 2, loss: 3 },
    });
    expect(read({ PAYOUT_TABLE: '', PAYOUT_BOOK: '/book.json' }).book).toEqual({
      file: '/book.json',
    });
    for (const name of Object.keys(payout)) expect(() => read({ [name]: '' }), name).toThrow(name);
    for (const LOSS_LIMIT of ['-1', '1.5', '多め'])
      expect(() => read({ LOSS_LIMIT })).toThrow('整数');
    // 購入を断る上限のほうが大きいと、正しい売上で振込が止まる。
    const { total, days, disputeFee } = practiceRules.lossRule;
    for (const SERVICE_RULES of ['practice', JSON.stringify(practiceRules)]) {
      const openLoss = (limit: number) => read({ SERVICE_RULES, OPEN_LOSS_LIMIT: `${limit}` });
      for (const limit of [total, total + 1])
        expect(openLoss(limit)).toMatchObject({ openLoss: { limit, days, disputeFee } });
      expect(() => openLoss(total - 1)).toThrow(
        'OPEN_LOSS_LIMIT: SERVICE_RULES.lossRule.total 以上',
      );
    }
    // サーバーと同じ鍵では、分けたことにならない。
    expect(() => read({ STRIPE_PAYOUT_KEY: settings.stripe.secretKey })).toThrow('別の鍵');
    expect(() => read({ PAYOUT_BOOK: '/book.json' })).toThrow('どちらか1つ');
    const live = { STRIPE_PAYOUT_KEY: 'rk_live_payout' };
    expect(read(live, 'production').book).toEqual({ table: 'book' });
    expect(() => read({ STRIPE_PAYOUT_KEY: 'sk_live_payout' }, 'production')).toThrow('rk_live_');
    expect(() => read({ ...live, PAYOUT_BOOK: '/book.json' }, 'production')).toThrow('DynamoDB');
  });

  test('TC-81-08: 前の住所は省ける。形が違うか、同じ住所が2つあれば起動しない', () => {
    const read = (FORMER_ORIGINS: string) => ({ ...trial(), FORMER_ORIGINS });
    expect(readSettings(trial()).formerOrigins).toEqual([]);
    const two = 'https://old.example.com, https://older.example.com';
    expect(readSettings(read(two)).formerOrigins).toEqual(two.split(', '));
    for (const wrong of ['http://old.example.com', 'https://old.example.com/', 'old.example.com']) {
      expect(problemsOf(read(wrong)), wrong).toEqual([expect.stringMatching(/^FORMER_ORIGINS: /)]);
    }
    expect(problemsOf(read(ORIGIN))).toHaveLength(1);
    expect(problemsOf(read('https://old.example.com,https://old.example.com'))).toHaveLength(1);
  });

  test('TC-107-11: 証明の鍵と再確認の間隔が正しくなければ起動しない。前の鍵に、秘密の鍵は入れさせない', () => {
    expect(readSettings(trial())).toMatchObject({ proofDays: 7, otherProofKeys: [] });
    expect(readSettings({ ...trial(), PROOF_DAYS: '30' }).proofDays).toBe(30);
    expect(readSettings(trial()).itemDataLimits).toEqual({ item: 1024, game: 102_400 });
    const own = { ...trial(), ITEM_DATA_BYTES: '10,20' };
    expect(readSettings(own).itemDataLimits).toEqual({ item: 10, game: 20 });
    for (const ITEM_DATA_BYTES of ['10', '20,10', '0,5', '1,2,3', '多め']) {
      expect(problemsOf({ ...trial(), ITEM_DATA_BYTES }), ITEM_DATA_BYTES).toEqual([
        expect.stringMatching(/^ITEM_DATA_BYTES: /),
      ]);
    }
    for (const PROOF_DAYS of ['0', '31', '1.5', '毎日']) {
      expect(problemsOf({ ...trial(), PROOF_DAYS })).toEqual([
        expect.stringMatching(/^PROOF_DAYS: /),
      ]);
    }
    expect(problemsOf({ ...trial(), PROOF_KEY: signingKey() })).toEqual([
      expect.stringMatching(/^PROOF_KEY: /),
    ]);
    const secret = proofKey();
    for (const OTHER_PROOF_KEYS of [secret, 'x']) {
      const problems = problemsOf({ ...trial(), OTHER_PROOF_KEYS });
      expect(problems).toEqual([expect.stringMatching(/^OTHER_PROOF_KEYS: /)]);
      expect(problems.join('')).not.toContain(secret);
    }
  });

  test('TC-89-04: 規約の版は、省けない。日付でなければ起動しない', () => {
    expect(readSettings(trial()).termsVersion).toBe('2027-01-31');
    for (const wrong of ['', '1', '2027/01/31', '2027-13-01', '2027-02-30']) {
      const problems = problemsOf({ ...trial(), TERMS_VERSION: wrong });
      expect(problems, wrong).toEqual([expect.stringMatching(/^TERMS_VERSION: /)]);
    }
  });

  test('TC-9-02: 形の違う値は、値を出さずに、名前と直し方だけを出す', () => {
    const bad: Env = {
      ...{ SERVICE_MODE: 'leak-mode', SERVICE_ORIGIN: 'http://leak-origin.example.com' },
      ...{ DATABASE_URL: 'mysql://leak/', SIGNING_KEY: 'leak-key' },
      ...{ AUTH_SECRET: 'leak-auth', PROXY_SECRET: `leak-${'a'.repeat(40)}` },
      ...{ CLIENT_IP_HEADER: 'leak header', COUNTRY_HEADER: 'leak:header' },
      ...{ STRIPE_SECRET_KEY: 'leak-sk', STRIPE_PUBLISHABLE_KEY: 'leak-pk' },
      ...{ STRIPE_WEBHOOK_SECRET: 'leak-hook', STRIPE_ACCOUNT_WEBHOOK_SECRET: 'leak-hook2' },
      ...{ SMTP_HOST: 'leak-smtp', SMTP_PORT: 'leak-port', SMTP_USER: 'leak-user' },
      ...{ SMTP_PASSWORD: 'leak-password', MAIL_FROM: 'leak@example.com' },
      ...{ SUPPORT_EMAIL: 'leak-support', OPERATOR_EMAIL: 'leak <leak@example.com>' },
      TERMS_VERSION: '2027-13-01-leak',
      ...{ TERMS_URL: 'javascript:leak', PRIVACY_URL: 'leak', SELLER_URL: 'http://leak/' },
      ...{
        REVIEWER: 'leak-ai',
        SITE_LIST: 'leak-list',
        BROWSER_URL: 'http://leak',
        BROWSER_SECRET: 'leak',
        PORT: 'leak',
        GOOGLE_CLIENT_ID: 'leak-id',
      },
      SERVICE_RULES: '{"leak": "leak-rule", ',
    };
    const problems = problemsOf(bad);
    expect(problems.join('\n')).not.toContain('leak');
    const told = problems.join('\n');
    for (const name of Object.keys(bad).filter((n) => !/^(SMTP_(HOST|USER|PASS)|MAIL)/.test(n))) {
      expect(told).toContain(name);
    }
    expect(problemsOf({ ...trial(), SIGNING_KEY: signingKey('x25519') })).toHaveLength(1);
    const same = random();
    const secrets = { AUTH_SECRET: same, PROXY_SECRET: random(), BROWSER_SECRET: same };
    expect(problemsOf({ ...trial(), ...secrets })).toEqual([
      expect.stringMatching(/^BROWSER_SECRET: ほかの鍵とは別/),
    ]);
    expect(problemsOf({ ...trial(), ...secrets, PROXY_SECRET: same })).toHaveLength(2);
    for (const origin of [
      ...['https://localhost', 'https://10.0.0.1', 'https://hub.example.com/', 'https://hub'],
      ...[
        'https://a.localhost',
        'https://hub.example.com/pay',
        `https://${['u', 'p'].join(':')}@hub.example.com`,
      ],
    ]) {
      expect(problemsOf({ ...trial(), SERVICE_ORIGIN: origin }), origin).toHaveLength(1);
    }
  });

  test('TC-190-06: SSO の鍵が1つでもなければ、本番として起動しない。試しの環境では省ける', () => {
    expect(readSettings({ ...trial(), ...ssoSettings() }).providers).toEqual(
      Object.fromEntries(
        signInProviders.map((one) => [
          one,
          { clientId: `${one}-client`, clientSecret: `${one}-secret` },
        ]),
      ),
    );
    for (const { id, secret } of Object.values(SIGN_IN_SETTINGS)) {
      const missing = { [id]: '', [secret]: '' };
      const told = (env: Env) => problemsOf(env).filter((problem) => problem.startsWith(id));
      expect(told({ ...live(), ...missing })).toEqual([expect.stringContaining('省けません')]);
      for (const name of [id, secret]) {
        expect(told({ ...live(), [name]: '' })).toEqual([expect.stringContaining('片方だけ')]);
      }
      expect(told(live())).toEqual([]);
      expect(problemsOf({ ...trial(), ...missing })).toEqual([]);
    }
  });

  test('TC-9-03: 不正対策の値は、足りない場所の名前まで出す。知らない名前も断る', () => {
    const { payoutHolds, mailsPerDay, ...rest } = ownRules();
    expect(mailsPerDay).toBeGreaterThan(0);
    const rules = {
      ...{ ...rest, extra: 1 },
      // 本人確認の途中の人を閉め出す短さと、書き忘れ。
      sellerRules: {
        ...rest.sellerRules,
        // 途中で下がる。
        monthlySalesSteps: [50_000, 40_000],
        ...{ idleMinutes: 4, openPercent: undefined },
      },
      // 初めての人の1日の分が、合計より大きい。
      lossRule: { ...rest.lossRule, newcomersPerDay: rest.lossRule.newcomers + 1 },
      checks: { ...rest.checks, perDay: '5', opensPerDay: 85 },
      limits: { ...rest.limits, ordersPerIp: [{ max: 0, seconds: 60 }] },
    };
    expect(payoutHolds).toHaveLength(2);
    const problems = problemsOf({ ...trial(), SERVICE_RULES: JSON.stringify(rules) });
    const names = problems.map((problem) => problem.split(':')[0]);
    expect(names.sort()).toEqual([
      'SERVICE_RULES',
      'SERVICE_RULES.checks.opensPerDay',
      'SERVICE_RULES.checks.perDay',
      'SERVICE_RULES.limits.ordersPerIp.0.max',
      'SERVICE_RULES.lossRule',
      'SERVICE_RULES.mailsPerDay',
      'SERVICE_RULES.payoutHolds',
      'SERVICE_RULES.sellerRules.idleMinutes',
      'SERVICE_RULES.sellerRules.monthlySalesSteps',
      'SERVICE_RULES.sellerRules.openPercent',
    ]);
    // AI の費用には、必ず上限を置く。
    const free = { ...ownRules(), checks: { ...ownRules().checks, monthlyBudget: null } };
    expect(problemsOf({ ...trial(), SERVICE_RULES: JSON.stringify(free) })).toHaveLength(1);
  });

  test('TC-213-13: 送信の上限を書かなければ、本番として起動しない', () => {
    const told = (change: object) =>
      problemsOf({ ...live(), SERVICE_RULES: JSON.stringify({ ...ownRules(), ...change }) });
    const isTold = expect.stringMatching(/^SERVICE_RULES\.mailsPerDay: /) as unknown;
    for (const mailsPerDay of [undefined, null, 0, 9])
      expect(told({ mailsPerDay })).toEqual([isTold, expect.anything(), expect.anything()]);
    expect(told({ mailsPerDay: 200 })).not.toContainEqual(isTold);
  });

  test('TC-9-04: 練習用の決済、AI、メール、値のままでは、本番として起動しない', () => {
    const told = (change: Env) => problemsOf({ ...live(), ...change });
    // 本物の AI と、危険なサイトの一覧がまだないので、ほかがそろっていても、本番では起動しない。
    const notYet: unknown[] = ['REVIEWER', 'SITE_LIST'].map((name): unknown =>
      expect.stringMatching(new RegExp(`^${name}: 練習用の`)),
    );
    expect(told({})).toEqual(notYet);
    expect(told({ STRIPE_SECRET_KEY: 'sk_test_x' })).toContainEqual(
      expect.stringMatching(/^STRIPE_SECRET_KEY: 本番用/),
    );
    // 何でもできる鍵では、送金と返金もできてしまう。
    expect(told({ STRIPE_SECRET_KEY: 'sk_live_x' })).toContainEqual(
      expect.stringMatching(/^STRIPE_SECRET_KEY: 本番用/),
    );
    expect(told({ STRIPE_PUBLISHABLE_KEY: 'pk_test_x' })).toHaveLength(3);
    expect(
      told({
        ...{ SMTP_HOST: '', SMTP_PORT: '', SMTP_USER: '', SMTP_PASSWORD: '', MAIL_FROM: '' },
      }),
    ).toContainEqual(expect.stringMatching(/^SMTP_HOST/));
    expect(told({ SERVICE_RULES: 'practice' })).toContainEqual(
      expect.stringMatching(/^SERVICE_RULES: /),
    );
    // 1つでも公開している値のままなら、その場所を出す。並び順を変えても見つける。
    const own = ownRules();
    const [limit, ...others] = own.payoutHolds;
    const copied = {
      ...own,
      autoRefundMax: practiceRules.autoRefundMax,
      cardRule: { ...own.cardRule, stopDays: practiceRules.cardRule.stopDays },
      sellerRules: { ...practiceRules.sellerRules, monthlySalesSteps: [10_000, 120_000, 200_000] },
      payoutHolds: [...others, { ...limit, sales: practiceRules.payoutHolds[0]?.sales }],
      checks: { ...own.checks, perDay: practiceRules.checks.perDay },
      // 日数と手数料は公開されている値なので、同じでよい。
      lossRule: {
        ...own.lossRule,
        total: practiceRules.lossRule.total,
        days: practiceRules.lossRule.days,
        disputeFee: practiceRules.lossRule.disputeFee,
      },
      limits: { ...own.limits, flagsPerIp: practiceRules.limits.flagsPerIp },
    };
    expect(told({ SERVICE_RULES: JSON.stringify(copied) })).toEqual([
      ...['monthlySalesSteps.1', 'stopSalesAfterReports', 'idleMinutes', 'openPercent'].map(
        (key): unknown => expect.stringContaining(`SERVICE_RULES.sellerRules.${key}: 公開している`),
      ),
      expect.stringMatching(/^SERVICE_RULES\.lossRule\.total: /),
      expect.stringMatching(/^SERVICE_RULES\.payoutHolds\.1\.sales: 公開している練習用の値/),
      expect.stringMatching(/^SERVICE_RULES\.checks\.perDay: /),
      expect.stringMatching(/^SERVICE_RULES\.autoRefundMax: /),
      expect.stringMatching(/^SERVICE_RULES\.cardRule\.stopDays: /),
      expect.stringMatching(/^SERVICE_RULES\.limits\.flagsPerIp\.0\.max: /),
      ...notYet,
    ]);
    const withRefunds = {
      ...own,
      checks: { ...own.checks, refunds: practiceRules.checks.refunds },
    };
    expect(told({ SERVICE_RULES: JSON.stringify(withRefunds) }).join('\n')).toContain(
      'SERVICE_RULES.checks.refunds: 自動の返金は',
    );
    // 書き間違いを、ゆるいほうの試しの環境とはみなさない。
    expect(told({ SERVICE_MODE: 'Trial' }).join('\n')).toContain('REVIEWER');
  });

  test('TC-9-05: 試しの環境では、本物のお金が動く鍵を断る', () => {
    const env = { ...trial(), STRIPE_SECRET_KEY: 'rk_live_x', STRIPE_PUBLISHABLE_KEY: 'pk_live_x' };
    expect(problemsOf(env).map((problem) => problem.split(':')[0])).toEqual([
      ...['STRIPE_SECRET_KEY', 'STRIPE_PUBLISHABLE_KEY'],
    ]);
  });
});

test('TC-111-14: サーバーは、設定した長さだけデータベースを待つ', async () => {
  const silent = createServer(() => undefined).listen(0, '127.0.0.1');
  await once(silent, 'listening');
  onTestFinished(() => void silent.close());
  const { port } = silent.address() as AddressInfo;
  const settings = readSettings({
    ...trial(),
    ...{ DATABASE_URL: `postgres://someone@127.0.0.1:${port}/none`, DATABASE_WAIT_SECONDS: '5' },
  });
  const { db, close } = openDatabase(settings);
  onTestFinished(close);
  const from = performance.now();
  await expect(db.execute('SELECT 1')).rejects.toThrow();
  expect(performance.now() - from).toBeLessThan(8_000);
}, 15_000);

test('TC-111-05: つながるのを待つ長さは設定で変えられ、使えない値では起動しない', () => {
  expect(readSettings(trial()).databaseWait).toBe(40);
  expect(readSettings({ ...trial(), DATABASE_WAIT_SECONDS: '90' }).databaseWait).toBe(90);
  for (const wrong of ['4', '121', '10.5', 'long', '-1'])
    expect(() => readSettings({ ...trial(), DATABASE_WAIT_SECONDS: wrong })).toThrow(
      'DATABASE_WAIT_SECONDS',
    );
});

const start = async (extra: Env = {}, isAwake = () => Promise.resolve(true)) => {
  const h = await temporaryHarness({});
  const settings = readSettings({ ...trial(), ...extra });
  const connection = { db: h.db, isAwake };
  const app = await createWeb({
    ...{ settings, connection, core: h.core },
    mailer: { send: vi.fn() },
  });
  const call = (path: string, headers: Record<string, string> = {}, init: RequestInit = {}) =>
    app.request(new URL(path, ORIGIN).href, { ...init, headers });
  return { h, call, secret: { 'x-proxy-secret': settings.proxy.secret } };
};

describe('画面と API', () => {
  test('TC-111-12: サーバーとして動かしても、データベースが眠っている間は待ってもらう', async () => {
    const isAwake = vi.fn(() => Promise.resolve(false));
    const { h, call, secret } = await start({}, isAwake);
    const { game } = await h.newGame();
    // ログインしていない人の分では、起動させない。
    expect((await call('/app/me', secret)).status).toBe(401);
    expect(isAwake).not.toHaveBeenCalled();
    expect((await call(`/app/games/${game.id}`, secret)).status).toBe(503);
    expect(isAwake).toHaveBeenCalledOnce();
  });

  test('TC-190-09: SSO の鍵を入れて動かすと、3つの画面のボタンと入口が開く。入れなければ、どちらも閉じたまま', async () => {
    const order = {
      '/pay': ['line', 'google', 'github'],
      '/account': ['line', 'google', 'github'],
      '/console': ['google', 'github', 'line'],
    };
    const places = {
      google: 'https://accounts.google.com/',
      line: 'https://access.line.me/',
      github: 'https://github.com/login/oauth/authorize',
    };
    for (const [extra, isOn] of [
      [ssoSettings(), true],
      [{}, false],
    ] as const) {
      const { call, secret } = await start(extra);
      for (const [page, providers] of Object.entries(order)) {
        const html = new JSDOM(await (await call(page, secret)).text()).window.document;
        const config = JSON.parse(html.documentElement.dataset.config ?? '') as unknown;
        expect(config, page).toMatchObject({ providers: isOn ? providers : [] });
      }
      const headers = { ...secret, origin: ORIGIN, 'content-type': 'application/json' };
      for (const provider of signInProviders) {
        const body = JSON.stringify({ provider, callbackURL: '/pay/signed-in' });
        const answer = await call('/auth/sign-in/social', headers, { method: 'POST', body });
        const text = await answer.text();
        expect(answer.ok, provider).toBe(isOn);
        expect(text.includes(places[provider])).toBe(isOn);
        expect(text.includes(`client_id=${provider}-client`)).toBe(isOn);
      }
    }
  });

  test('TC-9-06: 前のプロキシを通らない依頼は、どの入口でも断る。生きているかだけは答える', async () => {
    const { call, secret } = await start();
    for (const path of [
      '/console',
      '/ops',
      '/v1/sdk.js',
      '/webhooks/payments/stripe',
      '/app/me',
      '/x',
    ]) {
      expect((await call(path)).status, path).toBe(403);
      expect((await call(path, { 'x-proxy-secret': 'wrong' })).status, path).toBe(403);
    }
    expect((await call('/up')).status).toBe(200);
    expect((await call('/ready')).status).toBe(200);
    for (const path of ['/console', '/ops', '/account', '/v1/sdk.js']) {
      expect((await call(path, secret)).status, path).toBe(200);
    }
    expect(await (await call('/console', secret)).text()).toContain(`${ORIGIN}/terms`);
  });

  test('TC-146-03: 本番の起動でも、運営のログインを接続元ごとに数えて止める', async () => {
    const { call, secret } = await start();
    const login = async (ip: string) => {
      const headers = { ...secret, origin: ORIGIN, 'cf-connecting-ip': ip };
      return (await call('/ops/auth/login', headers, { method: 'POST', body: '{}' })).status;
    };
    // データベースはほかのテストと同じなので、回線はテストごとに変える。
    const line = `2001:db8:${randomBytes(2).toString('hex')}:${randomBytes(2).toString('hex')}`;
    const statuses: number[] = [];
    for (let i = 1; i <= 31; i += 1) statuses.push(await login(`${line}::${i}`));
    expect(statuses.slice(0, 30)).not.toContain(429);
    expect(statuses.at(-1)).toBe(429);
    expect(await login('2001:db9::1')).not.toBe(429);
  });

  test('TC-91-06: 生きているかの答えも、断った答えも、画面も、控えさせない', async () => {
    const { call, secret } = await start();
    const answers = [
      ...[await call('/up'), await call('/ready'), await call('/v1/sdk.js')],
      ...[await call('/ops', secret), await call(`/console/${'0'.repeat(16)}/console.js`, secret)],
    ];
    expect(answers.map(({ status }) => status)).toEqual([200, 200, 403, 200, 200]);
    for (const { headers } of answers) expect(headers.get('cache-control')).toBe('no-store');
    const shared = await call('/v1/sdk.js', secret);
    expect(shared.headers.get('cache-control')).toMatch(/^public, max-age=300,/);
  });

  test('TC-96-03: どの画面の部品も、中身から決まる版が住所に入り、長く控えられる', async () => {
    const { call, secret } = await start();
    for (const page of ['/pay', '/console', '/account', '/ops']) {
      const text = await (await call(page, secret)).text();
      const paths = [...text.matchAll(/(?:src|href)="(\/[^"]+\.(?:js|css))"/g)].map(([, at]) => at);
      expect(paths, page).toHaveLength(2);
      for (const path of paths as string[]) {
        const part = await call(path, secret);
        expect(part.status, path).toBe(200);
        expect(part.headers.get('cache-control'), path).toBe(SHARED_FOREVER);
        expect(part.headers.get('x-content-type-options'), path).toBe('nosniff');
        // 入れ替えの途中で、別の版の続きが届いたとき。
        const other = await call(path.replace(/[0-9a-f]{16}/, '0'.repeat(16)), secret);
        expect([other.status, other.headers.get('cache-control')], path).toEqual([200, 'no-store']);
      }
    }
  });

  test('TC-96-04: 出す前に作っておいたものを、組み立て直さずに、書いてある住所とヘッダーで出す', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'built-'));
    onTestFinished(() => rm(folder, { recursive: true, force: true }));
    const parts = await buildFiles(folder);
    const list = JSON.parse(await readFile(join(folder, 'files.json'), 'utf8')) as {
      files: { path: string; headers: Record<string, string> }[];
    };
    expect(list.files.map(({ path }) => path)).toEqual(parts.map(({ path }) => path));

    // 別の置き場所から配っても、サーバーが答えるのと同じになる。
    const { call, secret } = await start({ BUILT_DIR: folder });
    for (const { path, headers } of list.files) {
      const answer = await call(path, secret);
      expect(await answer.text(), path).toBe(await readFile(join(folder, 'files', path), 'utf8'));
      for (const [name, value] of Object.entries(headers)) {
        expect(answer.headers.get(name), `${path} ${name}`).toBe(value);
      }
    }

    // 作っておいたものだけを見ていて、いまのコードからは作らない。
    const [{ path = '' } = {}] = list.files;
    await writeFile(join(folder, 'files', path), '目印');
    await writeFile(join(folder, 'sdk.js'), '鍵は __PROOF_SETTINGS__');
    const marked = await start({ BUILT_DIR: folder });
    const read = async (at: string) => (await marked.call(at, marked.secret)).text();
    expect(await read(path)).toBe('目印');
    // SDK だけは、配るときに証明の公開鍵と日付を入れる。
    expect(await read(SDK_PATH)).toMatch(/^鍵は [\w+/]+=*$/);
    await expect(start({ BUILT_DIR: join(folder, 'missing') })).rejects.toThrow('ENOENT');
  });

  test('TC-105-01: 画面のスクリプトに、サーバーで入力を確かめる部品を混ぜない', async () => {
    const { window, ...others } = await bundleScripts();
    // 前は約500KBで、そのうち9割は画面で使わない部品だった。
    expect(Buffer.byteLength(window)).toBeLessThan(100_000);
    for (const [name, code] of Object.entries({ window, ...others })) {
      // どの zod の形にも、必ず入る名前。
      expect(code.includes('~standard'), name).toBe(false);
    }
  });

  test('TC-81-09: 設定に並べた前の住所では、組み込んだものだけを出し、操作も受ける', async () => {
    const former = 'https://old.example.com';
    const { call, secret } = await start({ FORMER_ORIGINS: former });
    const old = (path: string, init: RequestInit = {}) =>
      call(
        new URL(path, former).href,
        { ...secret, origin: former, 'content-type': 'application/json' },
        init,
      );
    expect((await old('/v1/sdk.js')).status).toBe(200);
    expect((await old('/pay')).status).toBe(200);
    expect((await old('/console')).headers.get('location')).toBe(`${ORIGIN}/console`);
    expect((await old('/app/me/sign-out-everywhere', { method: 'POST' })).status).toBe(401);
    // 窓の中のログインも、前の住所のまま進める。
    const code = await old('/auth/email-otp/send-verification-otp', {
      method: 'POST',
      body: JSON.stringify({ email: `${randomUUID()}@example.com`, type: 'sign-in' }),
    });
    expect(code.status).toBe(200);
  });

  test('TC-81-11: 設定に並べた前の住所で出した印を、いまの住所で動かしても受ける', async () => {
    const former = 'https://old.example.com';
    const env = trial();
    const { signingKey: key } = readSettings(env);
    const h = await temporaryHarness({ issuer: former, signingKey: key });
    h.setPages(async () => {
      const latest = await h.db.query.games.findFirst({ orderBy: desc(schema.games.createdAt) });
      return sdkTag(latest?.id ?? '', `${former}${SDK_PATH}`);
    });
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    const verify = (extra: Env) =>
      coreFrom(readSettings({ ...env, ...extra }), h).verifySession(player.token, player.origin);
    expect(await verify({ FORMER_ORIGINS: former })).toMatchObject({ gameId: game.id });
    await expect(verify({})).rejects.toMatchObject({ code: 'unauthorized' });
  });

  test('TC-9-07: 国と接続元は、プロキシが書いたものだけを使う。分からない国には売らない', async () => {
    const { h, call, secret } = await start();
    const { game } = await h.newGame();
    const requireSite = vi.spyOn(h.core, 'requireSite');
    const open = `/app/games/${game.id}?product=stage2&origin=https://game.example.com`;
    await call(open, { ...secret, 'cf-ipcountry': 'US' });
    await call(open, { ...secret, 'x-country': 'JP' });
    expect(requireSite.mock.calls.map(([, , , options]) => options?.country)).toEqual(['US', null]);
    const { proxy } = readSettings(trial());
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const read = (headers: Record<string, string>) => {
      const sent = new Request(ORIGIN, { headers });
      return [clientIpFrom(proxy)(sent), countryFrom(proxy)(sent)];
    };
    expect(read({ 'cf-connecting-ip': '203.0.113.7', 'cf-ipcountry': 'JP' })).toEqual([
      ...['203.0.113.7', 'JP'],
    ]);
    expect(read({ 'x-forwarded-for': '203.0.113.7', 'x-country': 'JP' })).toEqual([null, null]);
    expect(read({ 'cf-connecting-ip': '1.1.1.1, 203.0.113.7' })[0]).toBe('203.0.113.7');
    expect(read({ 'cf-connecting-ip': '2001:db8::1' })[0]).toBe('2001:db8:0:0::/64');
    expect(read({ 'cf-connecting-ip': '203.0.113.7:4321' })[0]).toBe('203.0.113.7');
    expect(read({ 'cf-connecting-ip': '[2001:db8::1]:4321' })[0]).toBe('2001:db8:0:0::/64');
    // 読めないことは、1回だけ記録に出す。値は出さない。
    const warn = vi.fn();
    const ipOf = clientIpFrom(proxy, warn);
    for (const ip of ['unknown', '999.1.1.1', '']) {
      expect(ipOf(new Request(ORIGIN, { headers: { 'cf-connecting-ip': ip } }))).toBeNull();
    }
    expect(warn.mock.calls).toEqual([[expect.stringContaining('CLIENT_IP_HEADER')]]);
    for (const country of ['XX', 'T1', 'jp', 'JPN', '']) {
      expect(read({ 'cf-ipcountry': country })[1], country).toBeNull();
    }
  });
});

describe('CloudFront の後ろ', () => {
  const env = {
    ...{
      CLIENT_IP_HEADER: 'CloudFront-Viewer-Address',
      COUNTRY_HEADER: 'CloudFront-Viewer-Country',
    },
    OPENED_HOST_HEADER: 'X-Opened-Host',
  };

  test('TC-112-01: 接続元の後ろに付く番号を外す。IPv6 でも、つなぐたびに別の人にはならない', () => {
    const { proxy } = readSettings({ ...trial(), ...env });
    const warn = vi.fn();
    const ipOf = (address: string) =>
      clientIpFrom(
        proxy,
        warn,
      )(new Request(ORIGIN, { headers: { 'cloudfront-viewer-address': address } }));
    expect(ipOf('198.51.100.10:46532')).toBe('198.51.100.10');
    for (const port of ['1234', '46532', '80'])
      expect(ipOf(`2001:db8::1:${port}`), port).toBe('2001:db8:0:0::/64');
    expect(ipOf('2001:db8:1:2:3:4:5:6:46532')).toBe('2001:db8:1:2::/64');
    expect(warn).not.toHaveBeenCalled();
    for (const broken of ['', '46532', ':46532', 'unknown:1']) expect(ipOf(broken)).toBeNull();
    const country = new Request(ORIGIN, { headers: { 'cloudfront-viewer-country': 'JP' } });
    expect(countryFrom(proxy)(country)).toBe('JP');
  });

  test('TC-112-02: Host が置き場所の住所に替わっても、開かれた住所で動く。合言葉のない依頼と、使うと決めていないヘッダーは信じない', async () => {
    const former = 'https://old.example.com';
    const inner = 'https://function.example.net';
    const opened = async (extra: Env, headers: Record<string, string>) => {
      const { call, secret } = await start({ FORMER_ORIGINS: former, ...extra });
      const response = await call(`${inner}/account?a=1`, { ...secret, ...headers });
      return [response.status, response.headers.get('location')];
    };
    const moved = [302, `${ORIGIN}/account?a=1`];
    expect(await opened(env, { 'x-opened-host': 'old.example.com' })).toEqual(moved);
    expect(await opened(env, { 'x-opened-host': new URL(ORIGIN).host })).toEqual([200, null]);
    for (const odd of ['old.example.com/x', 'a@old.example.com', 'old.example.com, b', ''])
      expect(await opened(env, { 'x-opened-host': odd }), odd).toEqual([200, null]);
    for (const unreadable of ['999.999.999.999', 'old.example.com:99999', 'xn--a'])
      expect(await opened(env, { 'x-opened-host': unreadable }), unreadable).toEqual([200, null]);
    expect(await opened({}, { 'x-opened-host': 'old.example.com' })).toEqual([200, null]);
    const spoofed = { 'x-opened-host': 'old.example.com', 'x-proxy-secret': 'wrong' };
    expect(await opened(env, spoofed)).toEqual([403, null]);
  });

  test('TC-112-03: 住所を戻しても、送られた中身は変わらない', async () => {
    const former = 'https://old.example.com';
    const { h, call, secret } = await start({ FORMER_ORIGINS: former, ...env });
    const { developer, game } = await h.newGame();
    const { secretKey } = await h.core.createSecretKey(developer, game.id);
    const response = await call(
      `https://function.example.net/v1/games/${game.id}/sites`,
      {
        ...{
          ...secret,
          authorization: `Bearer ${secretKey}`,
          'x-opened-host': new URL(ORIGIN).host,
        },
        'content-type': 'application/json',
      },
      { method: 'PUT', body: JSON.stringify({ sites: ['https://game.example.com/play'] }) },
    );
    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).toContain('https://game.example.com');
  });

  test('TC-112-04: 住所のヘッダーは省ける。名前の形が違うか、ほかと同じ名前なら起動しない', () => {
    expect(readSettings(trial()).proxy.hostHeader).toBeNull();
    expect(problemsOf({ ...trial(), OPENED_HOST_HEADER: 'x opened' })).toEqual([
      expect.stringMatching(/^OPENED_HOST_HEADER: /),
    ]);
    const { CLIENT_IP_HEADER, COUNTRY_HEADER } = trial();
    for (const taken of ['X-Proxy-Secret', CLIENT_IP_HEADER, COUNTRY_HEADER])
      expect(problemsOf({ ...trial(), OPENED_HOST_HEADER: taken }), taken).toEqual([
        expect.stringMatching(/^OPENED_HOST_HEADER: .*別のヘッダー/),
      ]);
    expect(problemsOf({ ...trial(), CLIENT_IP_HEADER: '' })).toEqual([
      expect.stringMatching(/^CLIENT_IP_HEADER: /),
    ]);
  });

  test('TC-112-05: 配信網の関数が書いた接続元を、番号のない IPv4 と IPv6 で読む', () => {
    const { proxy } = readSettings({ ...trial(), ...env, CLIENT_IP_HEADER: 'x-client-ip' });
    const ipOf = (address: string) =>
      clientIpFrom(proxy)(new Request(ORIGIN, { headers: { 'x-client-ip': address } }));
    expect(ipOf('198.51.100.10')).toBe('198.51.100.10');
    expect(ipOf('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(ipOf('2001:db8:1:2:3:4:5:1234')).toBe('2001:db8:1:2::/64');
  });

  test('TC-146-01: IPv6 は回線ごとに1つの接続元として読む。書き方が違っても同じになる', () => {
    const { proxy } = readSettings({ ...trial(), ...env, CLIENT_IP_HEADER: 'x-client-ip' });
    const ipOf = (address: string) =>
      clientIpFrom(proxy)(new Request(ORIGIN, { headers: { 'x-client-ip': address } }));
    const same = ['2001:db8:0:7::1', '2001:DB8::7:0:0:0:9', '2001:0db8:0000:0007:ffff:1:2:3'];
    for (const address of same) expect(ipOf(address), address).toBe('2001:db8:0:7::/64');
    for (const other of ['2001:db8:0:8::1', '2001:db8:1:7::1', '2001:db9:0:7::1'])
      expect(ipOf(other), other).not.toBe('2001:db8:0:7::/64');
    expect(ipOf('::1')).toBe('0:0:0:0::/64');
    expect(ipOf('1:2:3:4:5:6:7::')).toBe('1:2:3:4::/64');
    expect(ipOf('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    for (const mapped of ['::ffff:203.0.113.7', '::FFFF:cb00:7107', '0:0:0:0:0:ffff:203.0.113.7'])
      expect(ipOf(mapped), mapped).toBe('203.0.113.7');
    // ::ffff で始まっても、IPv4 の形ではないもの。
    expect(ipOf('::ffff:0:203.0.113.7')).toBe('0:0:0:0::/64');
  });
});

describe('裏の仕事', () => {
  /** ワーカーを1つ増やす。データベースは同じで、つなぎは別。 */
  const connectAgain = async () => {
    const connection = connect(await testDatabase(inject('postgres')));
    onTestFinished(connection.close);
    return connection.db;
  };
  const payoutsOf = (jobs: Job[]) => {
    const job = jobs.find(({ name }) => name === 'payouts');
    if (!job) throw new Error('精算の仕事がありません');
    return () => job.run({ signal: new AbortController().signal, onStep: () => undefined });
  };

  test('TC-9-08: 月末の精算は、ワーカーが2つ同時に動いても、1回分しか振込の予定を作らない', async () => {
    const terms = {
      ...payoutRules,
      terms: { other: { minimum: 1, cost: { fixed: 0, percent: 0 } } },
    };
    const h = await temporaryHarness({ payoutRules: terms });
    const { developer, game } = await h.newGame();
    const { id } = await h.buy(await h.newPlayer(game.id), 'stage2');
    const { orders, payouts } = schema;
    await h.db
      .update(orders)
      .set({ paidAt: new Date('2027-03-10T00:00:00+09:00') })
      .where(eq(orders.id, id));
    const settle = vi.spyOn(h.core, 'settlePayouts');
    let now = new Date('2027-04-29T12:00:00+09:00');
    const again = await connectAgain();
    const workers = [h.db, again].map((db) =>
      payoutsOf(rounds({ core: h.core, db, revoker: undefined, now: () => now })),
    );
    const both = () => Promise.all(workers.map((run) => run()));
    const drafts = () => h.db.$count(payouts, eq(payouts.developerId, developer.developerId));

    // 4月29日では、まだ3月の分を払わない。
    expect((await both()).sort()).toEqual([false, true]);
    expect(await drafts()).toBe(0);
    now = new Date('2027-04-30T00:05:00+09:00');
    expect((await both()).sort()).toEqual([false, true]);
    expect(await drafts()).toBe(1);
    expect(settle).toHaveBeenCalledTimes(2);
    // その月は、もう動かない。
    now = new Date('2027-05-02T12:00:00+09:00');
    expect(await both()).toEqual([false, false]);
    expect(settle).toHaveBeenCalledTimes(2);
    now = new Date('2027-05-31T12:00:00+09:00');
    expect((await both()).sort()).toEqual([false, true]);
  });

  test('TC-9-09: 精算の区切りは、月の最後の日に進む。月末に止まっていても、次に動いた日に同じ分を片付ける', () => {
    const at = (time: string) => today(payoutPeriod(new Date(time)));
    expect(at('2027-01-30T23:59:59+09:00')).toBe('2026-12-01');
    expect(at('2027-01-31T00:00:00+09:00')).toBe('2027-01-01');
    expect(at('2027-02-27T23:59:59+09:00')).toBe('2027-01-01');
    expect(at('2027-02-28T00:00:00+09:00')).toBe('2027-02-01');
    expect(at('2028-02-28T12:00:00+09:00')).toBe('2028-01-01');
    expect(at('2028-02-29T12:00:00+09:00')).toBe('2028-02-01');
  });

  test('TC-9-10: 1回だけの仕事は、失敗すればやり直し、済めば二度としない', async () => {
    const h = await temporaryHarness({});
    const job = randomUUID();
    const run = vi.fn().mockRejectedValueOnce(new Error('途中で落ちた')).mockResolvedValue(null);
    await expect(runOnce(h.db, job, '2027-01-01', run)).rejects.toThrow('途中で落ちた');
    expect(await runOnce(h.db, job, '2027-01-01', run)).toBe(true);
    expect(await runOnce(h.db, job, '2027-01-01', run)).toBe(false);
    expect(await runOnce(h.db, job, '2027-01-02', run)).toBe(true);
    expect(run).toHaveBeenCalledTimes(3);

    // ほかのワーカーが長くかけている間は、待ち続けずに、次の回に任せる。
    const gate = Promise.withResolvers<null>();
    const slow = runOnce(h.db, job, '2027-01-03', () => gate.promise);
    await sleep(100);
    expect(await runOnce(await connectAgain(), job, '2027-01-03', run)).toBe(false);
    gate.resolve(null);
    expect(await slow).toBe(true);
    expect(run).toHaveBeenCalledTimes(3);
  });

  test('TC-9-11: 1つの仕事がつまずいても、ほかも次の回も動く。止める合図のあとは、いまの仕事だけを終える', async () => {
    const failed = vi.fn().mockRejectedValue(new Error('失敗'));
    const gate = Promise.withResolvers<null>();
    let isDone = false;
    const long = vi.fn(async () => {
      await gate.promise;
      isDone = true;
    });
    const onError = vi.fn();
    const worker = startJobs(
      [
        { name: 'failing', every: 5, run: failed },
        { name: 'long', every: 5, run: long },
      ],
      onError,
    );
    await vi.waitFor(() => expect(failed.mock.calls.length).toBeGreaterThan(2));
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 'failing');
    expect(worker.stuck()).toEqual([]);
    const stopped = worker.stop();
    const before = failed.mock.calls.length;
    await sleep(50);
    expect(isDone).toBe(false);
    gate.resolve(null);
    await stopped;
    expect(isDone).toBe(true);
    expect(long).toHaveBeenCalledTimes(1);
    expect(failed.mock.calls.length).toBeLessThanOrEqual(before + 1);
  });

  test('TC-9-12: 1時間のあいだ1つも進まない仕事は、固まったものとして、入口で 503 と名前を返す', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    let step = () => {};
    const worker = startJobs(
      [
        {
          ...{ name: 'hung', every: 1_000 },
          run: ({ onStep }) => {
            step = onStep;
            return new Promise(() => {});
          },
        },
      ],
      vi.fn(),
    );
    const server = serveHealth(worker, 0);
    onTestFinished(() => void server.close());
    await once(server, 'listening');
    const look = async () => {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}/up`);
      return [response.status, await response.text()];
    };
    vi.setSystemTime(Date.now() + 59 * 60_000);
    expect(await look()).toEqual([200, 'ok']);
    // 長くかかっていても、進んでいれば固まっていない。
    step();
    vi.setSystemTime(Date.now() + 59 * 60_000);
    expect(await look()).toEqual([200, 'ok']);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect(await look()).toEqual([503, 'stuck: hung']);
  });

  test('TC-9-13: 止める合図のあとは、残りのメールを送らない。次に動いたときに送る', async () => {
    const stopping = new AbortController();
    const sent: string[] = [];
    const h = await temporaryHarness({
      mailer: {
        send: ({ subject }) => {
          sent.push(subject);
          stopping.abort();
          return Promise.resolve();
        },
      },
    });
    const { game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    await h.buy(player, 'gacha', { draws: 1 });
    await h.buy(player, 'gacha', { draws: 1 });
    expect(await h.core.deliverMails({ signal: stopping.signal })).toBe(1);
    expect(sent).toHaveLength(1);
    expect(await h.core.deliverMails()).toBeGreaterThan(0);
    expect(await h.core.deliverMails()).toBe(0);
  });

  test('TC-9-19: 決まった仕事が、決まった間隔で並んでいる', async () => {
    const h = await temporaryHarness({});
    const everyOf = (jobs: Job[]) =>
      Object.fromEntries(jobs.map(({ name, every }) => [name, every / 1_000]));
    expect(everyOf(queueJobs(h.core))).toEqual({
      ...{ queue: 1, 'queue:mails': 1, 'queue:checks': 1, 'queue:checkouts': 1 },
      ...{ 'queue:marks': 1, 'queue:cards': 1, 'queue:saved_cards': 1, 'queue:guides': 1 },
    });
    expect(everyOf(rounds({ core: h.core, db: h.db, revoker: undefined }))).toEqual({
      ...{ errands: 600, recovery: 300, holds: 600, pages: 3_600, sites: 3_600 },
      ...{ limits: 3_600, pictures: 21_600, 'saved-cards': 3_600, audit: 600, payouts: 600 },
    });
    // よそのサービスを待つ仕事は、精算のあとに置く。
    const revoker = { retry: () => Promise.resolve() };
    const last = rounds({ core: h.core, db: h.db, revoker }).at(-1);
    expect([last?.name, last?.every]).toEqual(['revocations', 3_600_000]);
  });

  test('TC-98-08: 見回りは、1つの命令で1回ずつ動く。1つがつまずいても残りは動き、止める合図のあとは次を始めない', async () => {
    const h = await temporaryHarness({});
    const ran: string[] = [];
    const stopping = new AbortController();
    const jobs = rounds({ core: h.core, db: h.db, revoker: undefined }).map(({ name, every }) => ({
      ...{ name, every },
      run: () => {
        ran.push(name);
        return name === 'recovery' ? Promise.reject(new Error('失敗')) : Promise.resolve();
      },
    }));
    const onError = vi.fn();
    expect(await sweep(jobs, stopping.signal, onError)).toEqual(['recovery']);
    expect(ran).toEqual(jobs.map(({ name }) => name));
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(Error), 'recovery');
    stopping.abort();
    expect(await sweep(jobs, stopping.signal, onError)).toEqual([]);
    expect(ran).toHaveLength(jobs.length);
    // 中身も、何もない所で最後まで動く。
    const real = rounds({ core: h.core, db: h.db, revoker: undefined });
    expect(await sweep(real, new AbortController().signal, onError)).toEqual([]);
  });

  test('TC-9-20: データベースの接続が切れても、プロセスは落ちず、次からまた使える。記録に、接続の中身は出ない', async () => {
    const url = await testDatabase(inject('postgres'));
    const connection = connect(url);
    const other = connect(url);
    onTestFinished(connection.close);
    onTestFinished(other.close);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    onTestFinished(() => void log.mockRestore());
    const pid = async (db: Pick<typeof connection.db, 'execute'>) =>
      (await db.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0]?.pid;
    const cut = (target: number | undefined) =>
      other.db.execute(sql`select pg_terminate_backend(${target}::int)`);

    // 空いている間に切れる。
    await cut(await pid(connection.db));
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    // 1回だけの仕事の間に切れる。仕事のつなぎは別なので、印だけが残らない。
    const job = randomUUID();
    const lost = connection.db.transaction(async (tx) => {
      await cut(await pid(tx));
      await sleep(100);
    });
    await expect(lost).rejects.toThrow();
    expect(await runOnce(connection.db, job, '2027-01-01', () => Promise.resolve())).toBe(true);
    for (const call of log.mock.calls) {
      expect(call).toEqual([expect.stringMatching(/^データベースの接続が切れました: \w+$/)]);
    }
  });
});

/** 外の住所を引けなくする。決済会社にも、メールサーバーにも、テストからはつながない。 */
const OFFLINE = `--import=data:text/javascript,${encodeURIComponent(`
  import dns from 'node:dns';
  import { syncBuiltinESMExports } from 'node:module';
  import { isIP } from 'node:net';
  const { lookup } = dns;
  dns.lookup = (host, options, done) =>
    isIP(host) ? lookup(host, options, done) : (done ?? options)(new Error('offline: ' + host));
  syncBuiltinESMExports();
`)}`;

describe('起動と終わり', () => {
  const freePort = async () => {
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    server.close();
    return port;
  };
  const run = (args: string[], env: Env) => {
    const main = fileURLToPath(new URL('../apps/server/src/main.ts', import.meta.url));
    const child = spawn(process.execPath, [main, ...args], {
      env: { PATH: process.env.PATH, NODE_OPTIONS: OFFLINE, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    onTestFinished(() => void child.kill('SIGKILL'));
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', (text: string) => (output += text));
    }
    const exited = once(child, 'exit').then(([code]) => code as number | null);
    return { child, exited, output: () => output };
  };
  const env = async (): Promise<Env> => ({
    ...trial(),
    ...{ DATABASE_URL: await testDatabase(inject('postgres')), PORT: String(await freePort()) },
  });

  test('TC-9-14: 設定が足りなければ、名前だけを出して 1 で終わる。入れた鍵は出さない', async () => {
    const { SIGNING_KEY, AUTH_SECRET } = trial();
    for (const role of ['web', 'worker', 'migrate']) {
      const { exited, output } = run([role], {
        SIGNING_KEY,
        AUTH_SECRET,
        STRIPE_SECRET_KEY: 'x9x9',
      });
      expect(await exited).toBe(1);
      expect(output()).toContain('DATABASE_URL: 入っていません');
      for (const value of [SIGNING_KEY, AUTH_SECRET, 'x9x9']) expect(output()).not.toContain(value);
      expect(output()).not.toContain('    at ');
    }
  }, 30_000);

  test('TC-109-19: 品の鍵を読めない合言葉なら、migrate が 1 で終わり、直し方を出す', async () => {
    const { owner, server } = await emptyDatabase(inject('postgres'));
    const settings = { ...(await env()), DATABASE_URL: server };
    const owned = { ...settings, DATABASE_OWNER_URL: owner };
    const { exited, output } = run(['migrate'], owned);
    expect(await exited, output()).toBe(0);
    const connection = connect(server);
    onTestFinished(connection.close);
    const before = randomBytes(32).toString('base64url');
    const { db } = connection;
    const { core } = await temporaryHarness({ db, itemSecret: before });
    const [user] = await db.insert(schema.users).values({ email: 'a@example.com' }).returning();
    const { id: developerId } = await core.registerDeveloper(user?.id ?? '', '開発者');
    const developer = { developerId };
    const game = await core.createGame(developer, { name: 'ゲーム' });
    await core.putCatalog(developer, game.id, catalog);
    await core.takeItemKeys(developer, game.id, ['stage2']);
    const wrong = run(['migrate'], owned);
    expect(await wrong.exited).toBe(1);
    expect(wrong.output()).toContain('ITEM_SECRET: 残してある鍵を読めません');
    const moved = run(['migrate'], { ...owned, FORMER_ITEM_SECRETS: before });
    expect(await moved.exited, moved.output()).toBe(0);
  }, 60_000);

  test('TC-175-09: recover は、初めは見せるだけ。名前と数を入れると立て直し、出た1行を入れると migrate が通る', async () => {
    const { owner, server } = await emptyDatabase(inject('postgres'));
    const lost = randomBytes(32).toString('base64url');
    const connection = connect(server);
    onTestFinished(connection.close);
    const { db } = connection;
    const { core } = await temporaryHarness({ db, itemSecret: lost });
    const [user] = await db.insert(schema.users).values({ email: 'a@example.com' }).returning();
    const { id: developerId } = await core.registerDeveloper(user?.id ?? '', '開発者');
    const developer = { developerId };
    const game = await core.createGame(developer, { name: 'ゲーム' });
    await core.putCatalog(developer, game.id, catalog);
    await core.takeItemKeys(developer, game.id, ['stage2', 'sword']);
    await db
      .insert(schema.operators)
      .values([{ name: '山田 花' }, { name: '同じ' }, { name: '同じ' }]);
    const settings: Env = { ...(await env()), DATABASE_URL: server };
    const owned = { ...settings, DATABASE_OWNER_URL: owner };
    const recover = async (args: string[], more: Env = {}) => {
      const { exited, output } = run(['recover', ...args], { ...settings, ...more });
      return { code: await exited, text: output() };
    };
    const known = await recover([], { FORMER_ITEM_SECRETS: lost });
    expect([known.code, known.text]).toEqual([0, expect.stringContaining('立て直しは要りません')]);

    const shown = await recover([]);
    expect(shown.code).toBe(0);
    expect(shown.text).toContain('番号を確かめられないゲーム: 1件');
    expect(shown.text).toContain('recover <あなたの名前> 2');
    const rows = () => db.select().from(schema.items).orderBy(schema.items.id);
    const before = await rows();
    for (const [args, why] of [
      [['山田 花'], '取り替える鍵の数を入れてください'],
      [['だれか', '2'], '運営の人の中にありません'],
      [['同じ', '2'], '複数います'],
      [['山田 花', '3'], '取り替える鍵は、いま2個です'],
    ] as const) {
      const { code, text } = await recover([...args]);
      expect([code, text]).toEqual([1, expect.stringContaining(why)]);
    }
    expect(await rows()).toEqual(before);

    const { code, text } = await recover(['山田 花', '2']);
    expect(code, text).toBe(0);
    const FORMER_GAMES = /^FORMER_GAMES=(.+)$/m.exec(text)?.[1];
    expect(FORMER_GAMES).toHaveLength(8);
    expect(text).toContain('鍵を2個作り直し');
    expect(text).not.toContain(settings.ITEM_SECRET);
    const migrate = run(['migrate'], owned);
    expect(await migrate.exited).toBe(1);
    expect(migrate.output()).toContain('`recover` を動かします');
    const ready = run(['migrate'], { ...owned, FORMER_GAMES });
    expect(await ready.exited, ready.output()).toBe(0);
    const cut = run(['migrate'], { ...owned, FORMER_GAMES: FORMER_GAMES?.slice(1) });
    expect(await cut.exited).toBe(1);
    expect(cut.output()).toContain('FORMER_GAMES: ');
  }, 90_000);

  test('TC-98-11: sweep は、つまずいた仕事があっても残りを動かし、名前を出して 1 で終わる', async () => {
    const settings = await env();
    const { exited, output } = run(['sweep'], settings);
    expect(await exited).toBe(1);
    // 決済会社につながらないので、取り直しだけがつまずく。
    expect(output()).toContain('見回りでつまずいた仕事: recovery');
    const connection = connect(settings.DATABASE_URL ?? '');
    onTestFinished(connection.close);
    const { jobRuns, queuedJobs } = schema;
    const kinds = (await connection.db.select().from(queuedJobs)).map(({ job }) => job.kind);
    expect(kinds).toEqual(expect.arrayContaining(['mails', 'checks', 'checkouts']));
    const done = (await connection.db.select().from(jobRuns)).map(({ job }) => job);
    expect(done).toEqual(expect.arrayContaining(['audit', 'payouts']));
  }, 40_000);

  test('TC-9-15: 画面を出し、止める合図のあとは、答えの途中の依頼を最後まで返してから 0 で終わる', async () => {
    const settings = await env();
    const { child, exited, output } = run(['web'], settings);
    await vi.waitFor(() => expect(output()).toContain('web: trial'), { timeout: 20_000 });
    const port = Number(settings.PORT);
    const at = `http://127.0.0.1:${port}`;
    expect((await fetch(`${at}/ready`)).status).toBe(200);
    expect((await fetch(`${at}/console`)).status).toBe(403);

    const slow = request(`${at}/webhooks/payments/stripe`, {
      ...{
        method: 'POST',
        headers: { 'x-proxy-secret': settings.PROXY_SECRET, 'content-length': 4 },
      },
    });
    const answer = once(slow, 'response');
    slow.write('{"');
    await sleep(300);
    child.kill('SIGTERM');
    await sleep(300);
    // 新しくはつながらない。
    await expect(fetch(`${at}/up`)).rejects.toThrow();
    slow.end('"}');
    const [response] = (await answer) as [{ statusCode: number; resume: () => void }];
    response.resume();
    expect(response.statusCode).toBe(400);
    expect(await exited).toBe(0);
  }, 30_000);

  test('TC-9-16: ワーカーは、生きているかを答え、止める合図で 0 で終わる', async () => {
    const settings: Env = { ...(await env()), BROWSER_URL: 'ws://127.0.0.1:1' };
    const { child, exited, output } = run(['worker'], settings);
    await vi.waitFor(() => expect(output()).toContain('worker: trial'), { timeout: 20_000 });
    const at = `http://127.0.0.1:${settings.PORT}`;
    expect(await (await fetch(`${at}/up`)).text()).toBe('ok');
    expect((await fetch(`${at}/`)).status).toBe(404);
    // ブラウザにつながらないことは、最初の確認を待たずに分かる。
    await vi.waitFor(() => expect(output()).toContain('[browser]'), { timeout: 20_000 });
    // 決済会社につながらなくても、ほかの仕事は続ける。わけに、鍵は入らない。
    await vi.waitFor(() => expect(output()).toContain('[recovery]'), { timeout: 20_000 });
    expect(output()).toContain('offline: api.stripe.com');
    for (const name of ['STRIPE_SECRET_KEY', 'BROWSER_SECRET', 'AUTH_SECRET', 'SMTP_PASSWORD']) {
      expect(output()).not.toContain(settings[name]);
    }
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
  }, 30_000);

  test('TC-9-17: keys が作る値で起動でき、invite は1回だけ開ける URL を出す', async () => {
    const keys = run(['keys'], {});
    expect(await keys.exited).toBe(0);
    const made = Object.fromEntries(
      keys
        .output()
        .trim()
        .split('\n')
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    ) as Env;
    expect(Object.keys(made)).toEqual([
      'SIGNING_KEY',
      'PROOF_KEY',
      'AUTH_SECRET',
      'PROXY_SECRET',
      'BROWSER_SECRET',
      'ITEM_SECRET',
    ]);
    const settings = { ...(await env()), ...made };
    expect(problemsOf(settings)).toEqual([]);
    const invite = run(['invite', '運営', '一号'], settings);
    expect(await invite.exited).toBe(0);
    expect(invite.output()).toMatch(/^https:\/\/hub\.example\.com\/ops#\/invite\/[\w-]{43}\n/);
    // 証明の鍵を入れ替えるときは、公開してよい半分だけを残す。
    const half = run(['public-key'], settings);
    expect(await half.exited).toBe(0);
    const left = { ...settings, PROOF_KEY: proofKey(), OTHER_PROOF_KEYS: half.output().trim() };
    expect(readSettings(left).otherProofKeys.map(({ type }) => type)).toEqual(['public']);
    const nobody = run(['invite'], settings);
    expect(await nobody.exited).toBe(1);
  }, 60_000);

  test('TC-116-03: 運営の人はコマンドで外す。同じ名前の人がいれば、だれも外さずに番号を聞く', async () => {
    const settings = await env();
    const command = async (...args: string[]) => {
      const { exited, output } = run(args, settings);
      return { code: await exited, said: output() };
    };
    const name = `山田 ${randomUUID().slice(0, 8)}`;
    const me = `田中 ${randomUUID().slice(0, 8)}`;
    await Promise.all([command('invite', name), command('invite', name), command('invite', me)]);
    const [unclear, unsigned, unknown, stranger] = await Promise.all([
      command('remove', name, me),
      command('remove', name),
      command('remove', 'いない人', me),
      command('remove', me, '知らない人'),
    ]);
    expect([unclear, unsigned, unknown, stranger].map(({ code }) => code)).toEqual([1, 1, 1, 1]);
    expect(stranger.said).toContain('「知らない人」が、運営の人の中にありません');
    expect(unclear.said).toContain('2人います');
    expect(unsigned.said).toContain('あなたの名前');
    expect(unknown.said).toContain('「いない人」という運営の人はいません');
    const [first = ''] = unclear.said.match(/[0-9a-f-]{36}/) ?? [];
    const removed = await command('remove', first.toUpperCase(), me);
    expect(removed).toMatchObject({ code: 0 });
    expect(removed.said).toContain(`${name} さんを運営から外しました`);
    // 残った1人は、名前だけで外せる。
    expect((await command('remove', name, me)).code).toBe(0);
  }, 60_000);

  test('TC-9-21: ブラウザの入れ物は、鍵を渡されたら起動しない。合言葉の違う相手は断る', async () => {
    const BROWSER_SECRET = random();
    const { DATABASE_URL, STRIPE_SECRET_KEY } = trial();
    const wrong = run(['browser'], {
      ...{ BROWSER_SECRET, DATABASE_URL, STRIPE_SECRET_KEY, SOME_NEW_API_KEY: 'later' },
    });
    expect(await wrong.exited).toBe(1);
    expect(wrong.output()).toContain('DATABASE_URL: ブラウザの入れ物には渡さないで');
    expect(wrong.output()).toContain('STRIPE_SECRET_KEY: ');
    // あとで増えた鍵にも、名前で気づく。
    expect(wrong.output()).toContain('SOME_NEW_API_KEY: ');
    expect(wrong.output()).not.toContain('later');

    const PORT = String(await freePort());
    const settings = { BROWSER_SECRET, PORT, CHROMIUM_PATH: '/nowhere/chromium' };
    const { child, exited, output } = run(['browser'], settings);
    await vi.waitFor(() => expect(output()).toContain('browser: '), { timeout: 20_000 });
    expect((await fetch(`http://127.0.0.1:${PORT}/up`)).status).toBe(200);
    const upgrade = async (secret?: string) => {
      const call = request(`http://127.0.0.1:${PORT}/`, {
        headers: {
          ...{ connection: 'upgrade', upgrade: 'websocket' },
          ...(secret === undefined ? {} : { 'x-browser-secret': secret }),
        },
      });
      call.end();
      const [response] = (await once(call, 'response')) as [{ statusCode: number }];
      return response.statusCode;
    };
    expect(await upgrade()).toBe(403);
    expect(await upgrade('')).toBe(403);
    expect(await upgrade(random())).toBe(403);
    // 合言葉は合っていて、ブラウザが立ち上がらないとき。わけは記録に出し、次も受ける。
    for (let i = 0; i < 6; i += 1) expect(await upgrade(BROWSER_SECRET)).toBe(503);
    expect(output().match(/Failed to launch/g)?.length).toBeGreaterThanOrEqual(6);
    expect(output()).not.toContain(BROWSER_SECRET);
    expect((await fetch(`http://127.0.0.1:${PORT}/up`)).status).toBe(200);
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
  }, 30_000);
});

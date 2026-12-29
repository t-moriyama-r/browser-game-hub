/** 手元で一通り動かす。データベース、API、購入画面、見本のゲームを起動する。 */
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { serve } from '@hono/node-server';
import { build } from 'esbuild';
import { Hono } from 'hono';
import { createApp } from '@game-api/api';
import { CODE_MINUTES, createMemberAuth } from '@game-api/auth';
import { PracticeReviewer } from '@game-api/checks';
import { ChromiumRunner } from '@game-api/checks/chromium';
import { PracticeRunner } from '@game-api/checks/practice';
import type { CatalogInput } from '@game-api/contracts';
import { createCore, generateSigningKey, writeLoginCode } from '@game-api/core';
import { connect, migrateDatabase, schema, withoutValues } from '@game-api/db';
import { readSmtpSettings, SmtpMailer } from '@game-api/mail';
import { FakePaymentProvider, FakePayoutProvider, StripePaymentProvider } from '@game-api/payments';
import { SDK_GLOBAL, SERVICE_NAME } from '@game-api/sdk/service';
import { accountPages, consolePages } from '@game-api/console';
import { operatorPages } from '@game-api/ops';
import { createOperatorAuth } from '@game-api/auth/operators';
import { windowPages, type WindowConfig } from '@game-api/window';
import { startPostgres } from './postgres.ts';

const SERVICE_PORT = 8787;
const GAME_PORT = 8788;
const serviceOrigin = `http://localhost:${SERVICE_PORT}`;
/** 開発者が自分のサイトに置いたゲームの代わり。どれも、購入画面とは別のオリジンになる。 */
const SAMPLES = [
  { folder: 'gacha-game', host: 'game.localhost', name: '見本のゲーム', headers: {} },
  {
    ...{ folder: 'goldfish', host: 'goldfish.localhost', name: 'もぐもぐ金魚' },
    // 小窓との通信を切る設定のサイト。ページごと購入画面へ移る流れを試せる。
    headers: { 'cross-origin-opener-policy': 'same-origin' },
  },
];
const originOf = ({ host }: { host: string }) => `http://${host}:${GAME_PORT}`;

// .env.example を写しただけの空の値は、書いていないのと同じに扱う。
const setting = (name: string) => process.env[name]?.trim() || undefined;
const supportEmail = setting('SUPPORT_EMAIL');
const contact = supportEmail ?? '（問い合わせ先は未定）';
// 接続先がそろっていれば、本物のメールを送る。なければ、この画面に出す。
const smtp = readSmtpSettings(process.env);
const smtpMailer = smtp && new SmtpMailer({ ...smtp, fromName: SERVICE_NAME });
/** 見本の開発者のアドレスは仮のものなので、メールサーバーにつないでも、この画面に出す。 */
const mailerFor = (to: string) => (to.endsWith('@example.com') ? null : smtpMailer);

const root = new URL('../', import.meta.url);
const text = (path: string) => readFile(new URL(path, root), 'utf8');

// テスト用の鍵を渡すと、疑似の決済の代わりに Stripe のテスト環境で払える。
const { STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY, STRIPE_WEBHOOK_SECRET } = process.env;
const stripe =
  STRIPE_SECRET_KEY && STRIPE_PUBLISHABLE_KEY && STRIPE_WEBHOOK_SECRET
    ? new StripePaymentProvider({
        secretKey: STRIPE_SECRET_KEY,
        publishableKey: STRIPE_PUBLISHABLE_KEY,
        webhookSecret: STRIPE_WEBHOOK_SECRET,
      })
    : null;
if (STRIPE_SECRET_KEY && !/^(sk|rk)_test_/.test(STRIPE_SECRET_KEY)) {
  throw new Error('開発では、Stripe のテスト用の鍵だけを使ってください');
}
// Chromium の場所を渡すと、本番と同じ、隔離したブラウザで品を確かめる。なければ、文字だけを見る代わりを使う。
const { CHROMIUM_PATH, CHROMIUM_NO_SANDBOX } = process.env;
const runner = CHROMIUM_PATH
  ? new ChromiumRunner({
      ...{ globalName: SDK_GLOBAL, executablePath: CHROMIUM_PATH },
      sandbox: CHROMIUM_NO_SANDBOX !== '1',
    })
  : new PracticeRunner({ globalName: SDK_GLOBAL });
const postgres = await startPostgres();
const { db, close } = connect(postgres.url);
await migrateDatabase(db);

const provider = new FakePaymentProvider({ secret: 'dev-only', minimumAmount: 50 });
const core = createCore({
  db,
  providers: stripe ? [stripe, provider] : [provider],
  issuer: serviceOrigin,
  signingKey: await generateSigningKey(),
  mailer: {
    send: (mail) => {
      const real = mailerFor(mail.to);
      if (real) return real.send(mail);
      console.log(`\nメール ${mail.to}\n${mail.subject}\n${mail.text}`);
      return Promise.resolve();
    },
  },
  support: {
    serviceName: SERVICE_NAME,
    contact,
    consoleUrl: `${serviceOrigin}/console`,
    accountUrl: `${serviceOrigin}/account`,
    opsUrl: `${serviceOrigin}/ops`,
  },
  // 仮のアドレスは画面に出すときだけ使い、本物のメールは送らない。
  operatorEmail:
    setting('OPERATOR_EMAIL') ?? supportEmail ?? (smtpMailer ? null : 'operator@example.com'),
  payoutProviders: [new FakePayoutProvider({ secret: 'dev-only' })],
  sellerRules: { newDeveloperMonthlySales: 30_000, stopSalesAfterReports: 2 },
  // どちらも仮の値。国外の実費は、Wise に確かめるまで国内と同じにしておく。
  payoutRules: {
    servicePercent: 20,
    // Stripe の国内のカードの料率。返金しても戻らない。
    paymentFeePercent: 3.6,
    terms: {
      JP: { minimum: 5_000, cost: { fixed: 450, percent: 0.25 } },
      other: { minimum: 10_000, cost: { fixed: 450, percent: 0.25 } },
    },
  },
  // 手元で試すための値。本番の値は、設定から渡す。
  payoutHolds: [
    { per: 'game', minutes: 10, sales: 20, amount: 10_000 },
    { per: 'member', minutes: 10, sales: 5, amount: 5_000 },
  ],
  // AI は、決まりごとだけの代わりを使う。回数と費用は、設計案に書いた仮の値。
  checks: {
    reviewer: new PracticeReviewer(),
    runner,
    // 本番では1分。手元では、待たずに試せるように短くする。
    gatherMs: 5_000,
    ...{ perDay: 5, idleDays: 30, monthlyBudget: null, reporters: 2, falseReports: 3 },
    // 動かないと確かめた品を、人を待たずに返す範囲。どれも設計案に書いた仮の値。
    refunds: { perOrder: 1_500, perMember: { count: 3, days: 30 }, perGame: 10, perDay: 10_000 },
    includeLocalhost: true,
  },
  purchaseGuard: () => ({ allowed: true }),
  // Stripe のテスト用の鍵を渡したときだけ、手元の購入もカードの画面まで通す。
  chargeOnLocalhost: stripe !== null,
  minimumAge: 18,
  monthlyLimit: 10_000,
  allowConsumables: false,
});

const [owner] = await db
  .insert(schema.users)
  .values({ email: 'developer@example.com', emailVerified: true })
  .returning();
if (!owner) throw new Error('owner was not created');
const { id: developerId } = await core.registerDeveloper(owner.id, '見本の開発者');
const samples = await Promise.all(
  SAMPLES.map(async (sample) => {
    const { id } = await core.createGame({ developerId }, { name: sample.name });
    await core.putSites({ developerId }, id, { sites: [`${originOf(sample)}/`] });
    const catalog = await text(`examples/${sample.folder}/catalog.json`);
    await core.putCatalog({ developerId }, id, JSON.parse(catalog) as CatalogInput);
    return { ...sample, id, origin: originOf(sample) };
  }),
);
await core.startSelling({ developerId }, 'JP');

const bundle = async (entry: string) => {
  const result = await build({
    entryPoints: [new URL(entry, root).pathname],
    ...{ bundle: true, write: false, minify: true, format: 'iife', target: 'es2022' },
  });
  return result.outputFiles[0]?.text ?? '';
};
const sdk = await bundle('packages/sdk/src/browser.ts');
const windowScript = await bundle('apps/window/src/browser.ts');
const consoleScript = await bundle('apps/console/src/browser.ts');

const accountScript = await bundle('apps/console/src/account-browser.ts');
const opsScript = await bundle('apps/ops/src/browser.ts');

const service = new Hono();
service.get('/', (c) => c.redirect(samples[0]?.origin ?? '/console'));
const auth = createMemberAuth({
  ...{ db, serviceOrigin, secret: randomBytes(32).toString('hex') },
  sendCode: ({ email, code, lang }) => {
    const real = mailerFor(email);
    if (real) {
      const sender = { serviceName: SERVICE_NAME, contact };
      const mail = writeLoginCode({ code, minutes: CODE_MINUTES }, sender, lang);
      return real.send({ id: randomUUID(), to: email, ...mail });
    }
    console.log(`ログインの番号 ${code} (${email})`);
    return Promise.resolve();
  },
});
const api = createApp({ countryOf: () => 'JP', core, auth, serviceOrigin });
const config: WindowConfig = {
  ...{ serviceName: SERVICE_NAME, google: false },
  // まだページがない。公開するときに、本物の住所を入れる。
  links: { terms: '/not-yet', privacy: '/not-yet', seller: '/not-yet' },
};
service.route('/', windowPages({ sdk, script: windowScript, config }));
service.route('/', consolePages({ script: consoleScript, config }));
service.route('/', accountPages({ script: accountScript, config }));
const operatorAuth = createOperatorAuth({ db, serviceOrigin, serviceName: SERVICE_NAME });
const invite = await operatorAuth.invite({ name: '見本の運営' });
service.route(
  '/',
  operatorPages({
    ...{ core, auth: operatorAuth, serviceOrigin, serviceName: SERVICE_NAME, script: opsScript },
  }),
);
service.route('/', api);

const games = new Hono();
games.get('/:file{[a-z]*(\\.(js|css))?}', async (c) => {
  const sample = samples.find(({ host }) => host === new URL(c.req.url).hostname);
  if (!sample) return c.notFound();
  const { file } = c.req.param();
  const body = await text(`examples/${sample.folder}/${file || 'index.html'}`).catch(() => null);
  if (body === null) return c.notFound();
  const type = file.endsWith('.js') ? 'text/javascript' : file ? 'text/css' : 'text/html';
  return c.body(body.replaceAll('YOUR_GAME_ID', sample.id), 200, {
    ...sample.headers,
    'content-type': `${type}; charset=utf-8`,
  });
});

/** 会員のアドレスなどは、記録に出さない。 */
const report = (error: unknown) => console.error(withoutValues(error));

// 本番では、ワーカーが同じことをする。
const mailTimer = setInterval(() => void core.deliverMails().catch(report), 3_000);

// 1つずつ片付ける。前の回が終わるまで、次は始めない。
let checking: Promise<unknown> | null = null;
const checkTimer = setInterval(() => {
  checking ??= core
    .runChecks()
    .catch(report)
    .finally(() => (checking = null));
}, 3_000);
// 本番では1日1回。直したことがすぐ分かるように、手元では何度も見に行く。
const watchTimer = setInterval(() => void core.watchPages({ restMs: 0 }).catch(report), 60_000);
let closing: Promise<unknown> | null = null;
const checkoutTimer = setInterval(() => {
  closing ??= core
    .closeStoppedCheckouts()
    .catch(report)
    .finally(() => (closing = null));
}, 60_000);

// 届かなかった決済の通知を、数分おきに取り直す。
const recoverTimer = setInterval(() => void core.recoverPayments().catch(report), 5 * 60_000);

const holdTimer = setInterval(() => void core.holdSales().catch(report), 10 * 60_000);

// 本番では1日1回。
const auditTimer = setInterval(() => void core.auditLedger().catch(report), 10 * 60_000);

const servers = [
  serve({ fetch: service.fetch, port: SERVICE_PORT, hostname: '127.0.0.1' }),
  serve({ fetch: games.fetch, port: GAME_PORT, hostname: '127.0.0.1' }),
];
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  for (const timer of [
    mailTimer,
    checkTimer,
    watchTimer,
    checkoutTimer,
    recoverTimer,
    holdTimer,
    auditTimer,
  ])
    clearInterval(timer);
  for (const server of servers) server.close();
  void close().finally(() => {
    postgres.stop();
    process.exit();
  });
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

// ほかで使われている番号なら、データベースを残さずに止まる。
try {
  await Promise.all(servers.map((server) => once(server, 'listening')));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
  stop();
  await new Promise(() => undefined);
}
console.log(
  [
    ...samples.map(({ name, origin }) => `${name.padEnd(8, '　')}${origin}`),
    `管理画面       ${serviceOrigin}/console`,
    `マイページ     ${serviceOrigin}/account`,
    `運営の画面     ${serviceOrigin}/ops#/invite/${invite} (1時間のうちに1回だけ)`,
    ...samples.flatMap(({ name, id }) => [
      `AIに貼る説明   ${serviceOrigin}/v1/games/${id}/guide.md (${name})`,
      `提供割合       ${serviceOrigin}/games/${id}/odds (${name})`,
    ]),
    `品の確認       ${runner.name}`,
    `メール         ${smtpMailer ? '本物のメールを送る' : 'この画面に出す'}`,
    `決済           ${stripe ? 'Stripe のテスト環境' : 'テスト購入(お金は動かない)'}`,
  ].join('\n'),
);

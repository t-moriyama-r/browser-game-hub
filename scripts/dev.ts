/** 手元で一通り動かす。データベース、API、購入画面、見本のゲームを起動する。 */
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { APPROVE_HEADERS, withServiceOrigin } from '@game-api/approve';
import { PracticeReviewer, PracticeSiteList } from '@game-api/checks';
import { ChromiumRunner } from '@game-api/checks/chromium';
import { PracticeRunner } from '@game-api/checks/practice';
import type { CatalogInput } from '@game-api/contracts';
import { createCore, generateProofKey, generateSigningKey } from '@game-api/core';
import { connect, migrateDatabase, schema, withoutValues } from '@game-api/db';
import { readSmtpSettings, SmtpMailer } from '@game-api/mail';
import { FakePaymentProvider, FakePayoutProvider, StripePaymentProvider } from '@game-api/payments';
import { SDK_GLOBAL, SERVICE_NAMES } from '@game-api/sdk/service';
import {
  bundleApproval,
  codeSender,
  createService,
  signInKeys,
  practiceRules,
  queueJobs,
  rounds,
  startJobs,
} from '@game-api/server';
import { startPostgres } from './postgres.ts';

const SERVICE_PORT = 8787;
const GAME_PORT = 8788;
const APPROVE_PORT = 8789;
const serviceOrigin = `http://localhost:${SERVICE_PORT}`;
const approveOrigin = `http://localhost:${APPROVE_PORT}`;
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
const smtpMailer = smtp && new SmtpMailer(smtp);
/** 見本の開発者のアドレスは仮のものなので、メールサーバーにつないでも、この画面に出す。 */
const mailerFor = (to: string) => (to.endsWith('@example.com') ? null : smtpMailer);

/** 鍵が2つともそろった SSO だけ、ボタンを出す。 */
const { keys: providers } = signInKeys(setting);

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
      globalName: SDK_GLOBAL,
      browser: { executablePath: CHROMIUM_PATH, sandbox: CHROMIUM_NO_SANDBOX !== '1' },
    })
  : new PracticeRunner({ globalName: SDK_GLOBAL });
const postgres = await startPostgres();
const { db, close } = connect(postgres.url);
await migrateDatabase(db);

/** 確認の写真は、止めると消える。 */
const pictures = new Map<string, Uint8Array>();
const rules = practiceRules;
/** まだ規約がないので、手元だけの名前にする。 */
const TERMS_VERSION = 'dev';
const provider = new FakePaymentProvider({ secret: 'dev-only', minimumAmount: 50 });
const core = createCore({
  db,
  providers: stripe ? [stripe, provider] : [provider],
  issuer: serviceOrigin,
  signingKey: await generateSigningKey(),
  proofKey: await generateProofKey(),
  itemSecret: randomBytes(32).toString('base64url'),
  mailer: {
    send: (mail) => {
      const real = mailerFor(mail.to);
      if (real) return real.send(mail);
      console.log(`\nメール ${mail.to}\n${mail.subject}\n${mail.text}`);
      return Promise.resolve();
    },
  },
  support: {
    serviceName: SERVICE_NAMES,
    contact,
    consoleUrl: `${serviceOrigin}/console`,
    accountUrl: `${serviceOrigin}/account`,
    opsUrl: `${serviceOrigin}/ops`,
  },
  // 仮のアドレスは画面に出すときだけ使い、本物のメールは送らない。
  operatorEmail:
    setting('OPERATOR_EMAIL') ?? supportEmail ?? (smtpMailer ? null : 'operator@example.com'),
  payoutProviders: [new FakePayoutProvider({ secret: 'dev-only' })],
  // AI は、決まりごとだけの代わりを使う。回数、額、費用は、どれも仮の値。
  ...rules,
  termsVersion: TERMS_VERSION,
  checks: {
    ...rules.checks,
    ...{ reviewer: new PracticeReviewer(), runner },
    pictures: {
      put: (key, jpeg) => Promise.resolve(void pictures.set(key, jpeg)),
      keep: (from, to) =>
        Promise.resolve(void pictures.set(to, pictures.get(from) ?? new Uint8Array())),
    },
    archive: {
      get: (key) => Promise.resolve(pictures.get(key) ?? null),
      remove: (key) => Promise.resolve(void pictures.delete(key)),
    },
    // 本番では、書いてある分だけ待つ。手元では、待たずに試せるように短くする。
    gatherMs: 5_000,
    includeLocalhost: true,
  },
  siteList: new PracticeSiteList(),
  purchaseGuard: () => ({ allowed: true }),
  // Stripe のテスト用の鍵を渡したときだけ、手元の購入もカードの画面まで通す。
  chargeOnLocalhost: stripe !== null,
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
    const { url: guide } = await core.viewGuide(developerId, id);
    return { ...sample, id, guide, origin: originOf(sample) };
  }),
);
await core.startSelling({ developerId }, 'JP');

// 本番と同じ組み立てを使い、送り先と接続元だけを手元のものにする。
const { app, operatorAuth } = await createService({
  ...{ db, core, serviceOrigin, approveOrigin, authSecret: randomBytes(32).toString('hex') },
  providers,
  sendCode: (input) => {
    const real = mailerFor(input.email);
    if (real) return codeSender(real, contact)(input);
    console.log(`確認コード ${input.code} (${input.email})`);
    return Promise.resolve();
  },
  codeLimits: rules.codes,
  // まだページがない。公開するときに、本物の住所を入れる。
  termsVersion: TERMS_VERSION,
  links: { terms: '/not-yet', privacy: '/not-yet', seller: '/not-yet' },
  countryOf: () => 'JP',
  onError: (error) => report(error),
});
const service = new Hono();
service.get('/', (c) => c.redirect(samples[0]?.origin ?? '/console'));
service.route('/', app);
const invite = await operatorAuth.invite({ name: '見本の運営' });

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

// 運営が承認する画面。本番と同じく、サーバーとは別の住所で、動かないファイルだけを配る。
const approval = await bundleApproval();
const approve = new Hono();
approve.get('/:name?', (c) => {
  const { name = 'index.html' } = c.req.param();
  if (!Object.hasOwn(approval, name)) return c.notFound();
  const { type, body } = approval[name as keyof typeof approval];
  return c.body(withServiceOrigin(body, serviceOrigin), 200, {
    ...APPROVE_HEADERS,
    'content-type': type,
  });
});

/** 会員のアドレスなどは、記録に出さない。 */
const report = (error: unknown) => console.error(withoutValues(error));

// 本番のワーカーと同じ仕事を動かす。
const jobs = startJobs(
  [
    ...queueJobs(core, report),
    // 本番では1日1回。直したことがすぐ分かるように、手元では何度も見に行く。
    { name: 'watch', every: 60_000, run: (step) => core.watchPages({ restMs: 0, ...step }) },
    // 月末の精算は、手元では動かさない。
    ...rounds({ core, db, revoker: undefined }).filter(
      ({ name }) => !['pages', 'payouts'].includes(name),
    ),
  ],
  report,
);

const servers = [
  serve({ fetch: service.fetch, port: SERVICE_PORT, hostname: '127.0.0.1' }),
  serve({ fetch: games.fetch, port: GAME_PORT, hostname: '127.0.0.1' }),
  serve({ fetch: approve.fetch, port: APPROVE_PORT, hostname: '127.0.0.1' }),
];
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  for (const server of servers) server.close();
  void jobs
    .stop()
    .then(close)
    .finally(() => {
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
    `承認の画面     ${approveOrigin} (手元では、承認しても振込と返金は動かない)`,
    ...samples.flatMap(({ name, id, guide }) => [
      `AIに渡す説明   ${guide} (${name})`,
      `提供割合       ${serviceOrigin}/games/${id}/odds (${name})`,
    ]),
    `品の確認       ${runner.name}`,
    `メール         ${smtpMailer ? '本物のメールを送る' : 'この画面に出す'}`,
    `決済           ${stripe ? 'Stripe のテスト環境' : 'テスト購入(お金は動かない)'}`,
  ].join('\n'),
);

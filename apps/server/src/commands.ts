import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { createOperatorAuth } from '@game-api/auth/operators';
import { PracticeReviewer } from '@game-api/checks';
import { ChromiumRunner } from '@game-api/checks/chromium';
import { createCore, generateSigningKey, type Core } from '@game-api/core';
import { connect, migrateDatabase, type Connection } from '@game-api/db';
import { SmtpMailer } from '@game-api/mail';
import { StripePaymentProvider, StripePayoutProvider } from '@game-api/payments';
import { SDK_GLOBAL, SERVICE_NAME } from '@game-api/sdk/service';
import { report } from './report.ts';
import { readSettings, SettingsError, type Env, type Settings } from './settings.ts';
import { createWeb } from './web.ts';
import { jobsOf, serveHealth, startJobs } from './worker.ts';

const USAGE = [
  '使い方: node apps/server/src/main.ts <役>',
  '  web            画面と API を出す',
  '  worker         メール、品の確認、見回り、月末の精算を回す',
  '  migrate        データベースの形を、このコードに合わせる',
  '  invite <名前>  運営の人を招待する URL を、1つ作る',
  '  settle         月末の精算を、いますぐもう一度動かす',
  '  keys           SIGNING_KEY、AUTH_SECRET、PROXY_SECRET に入れる値を作る',
].join('\n');

/** 止める合図のあと、途中の処理を待つ時間。多くの置き場所は、30秒で強く止める。 */
const STOP_WITHIN = 25_000;

const mailerFor = ({ smtp }: Settings) => new SmtpMailer({ ...smtp, fromName: SERVICE_NAME });

const runnerFor = ({ chromiumPath }: Settings) =>
  new ChromiumRunner({ globalName: SDK_GLOBAL, executablePath: chromiumPath });

/** 設定から、課金の土台を組み立てる。 */
export function coreFrom(settings: Settings, { db }: Connection): Core {
  const { origin, rules, supportEmail, operatorEmail, signingKey, stripe } = settings;
  const { checks, ...rest } = rules;
  return createCore({
    ...{ db, issuer: origin, signingKey, operatorEmail, ...rest },
    providers: [new StripePaymentProvider(stripe)],
    payoutProviders: [new StripePayoutProvider(stripe)],
    mailer: mailerFor(settings),
    support: {
      ...{ serviceName: SERVICE_NAME, contact: supportEmail },
      consoleUrl: `${origin}/console`,
      accountUrl: `${origin}/account`,
      opsUrl: `${origin}/ops`,
    },
    checks: {
      ...checks,
      reviewer: new PracticeReviewer(),
      runner: runnerFor(settings),
    },
    purchaseGuard: () => ({ allowed: true }),
    // 前払式支払手段の扱いが決まるまで、使うと減る品は売らない。
    allowConsumables: false,
  });
}

/** 止める合図を1回だけ待つ。 */
const stopSignal = () =>
  new Promise<void>((resolve) => {
    for (const name of ['SIGTERM', 'SIGINT'] as const) process.once(name, () => resolve());
  });

/** 途中の処理を待って終わる。待ちきれなければ、残りは次に動いたものがやり直す。 */
async function finish(work: Promise<unknown>): Promise<void> {
  const isDone = await Promise.race([
    work.then(() => true),
    sleep(STOP_WITHIN, false, { ref: false }),
  ]);
  if (!isDone) console.error('途中の処理を待ちきれずに止まりました');
  process.exit(isDone ? 0 : 1);
}

async function web(settings: Settings): Promise<void> {
  const connection = connect(settings.databaseUrl);
  const core = coreFrom(settings, connection);
  const app = await createWeb({ settings, db: connection.db, core, mailer: mailerFor(settings) });
  const server = serve({ fetch: app.fetch, port: settings.port });
  await once(server, 'listening');
  console.log(`web: ${settings.mode} ポート${settings.port}`);
  await stopSignal();
  // 新しい依頼は受けず、答えの途中のものは最後まで返す。
  const closed = once(server, 'close');
  server.close();
  // プロキシがつないだままにしている分も、答え終わったものから切る。
  const idle = 'closeIdleConnections' in server ? () => server.closeIdleConnections() : () => {};
  const sweeper = setInterval(idle, 200);
  await finish(closed.then(() => clearInterval(sweeper)).then(connection.close));
}

async function worker(settings: Settings): Promise<void> {
  const connection = connect(settings.databaseUrl);
  const running = startJobs(
    jobsOf({ core: coreFrom(settings, connection), db: connection.db }),
    report,
  );
  const health = serveHealth(running, settings.port);
  await once(health, 'listening');
  console.log(`worker: ${settings.mode} ポート${settings.port}`);
  // 立ち上がらなくても、メールと精算は止めない。品の確認は、人が見るまで待つ。
  void runnerFor(settings)
    .probe()
    .then(() => console.log('worker: ブラウザを立ち上げられる'))
    .catch((error: unknown) => report(error, 'browser'));
  await stopSignal();
  health.close();
  await finish(running.stop().then(connection.close));
}

/** 1回で終わる仕事。 */
async function withDatabase(settings: Settings, run: (connection: Connection) => Promise<void>) {
  const connection = connect(settings.databaseUrl);
  try {
    await run(connection);
  } finally {
    await connection.close();
  }
}

export async function runCommand([role, ...rest]: string[], env: Env): Promise<void> {
  switch (role) {
    case 'web':
      return web(readSettings(env));
    case 'worker':
      return worker(readSettings(env));
    case 'migrate':
      return withDatabase(readSettings(env), ({ db }) => migrateDatabase(db));
    case 'invite': {
      const name = rest.join(' ').trim();
      if (!name) throw new SettingsError(['invite のあとに、招待する人の名前を入れてください']);
      const settings = readSettings(env);
      const { origin: serviceOrigin } = settings;
      return withDatabase(settings, async ({ db }) => {
        const auth = createOperatorAuth({ db, serviceOrigin, serviceName: SERVICE_NAME });
        const token = await auth.invite({ name });
        console.log(`${serviceOrigin}/ops#/invite/${token}\n1時間のうちに1回だけ開けます`);
      });
    }
    case 'settle': {
      const settings = readSettings(env);
      return withDatabase(settings, async (connection) => {
        const payouts = await coreFrom(settings, connection).settlePayouts();
        console.log(`振込の予定を${payouts.length}件作りました。送るには、運営の画面で承認します`);
      });
    }
    case 'keys': {
      const signingKey = await generateSigningKey();
      const secret = () => randomBytes(32).toString('base64url');
      console.log(
        [
          `SIGNING_KEY=${signingKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')}`,
          `AUTH_SECRET=${secret()}`,
          `PROXY_SECRET=${secret()}`,
        ].join('\n'),
      );
      return;
    }
    default:
      throw new SettingsError([`役を1つ選んでください\n${USAGE}`]);
  }
}

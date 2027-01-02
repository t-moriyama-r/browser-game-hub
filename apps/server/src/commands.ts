import { createPublicKey, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { sql } from 'drizzle-orm';
import { createOperatorAuth } from '@game-api/auth/operators';
import {
  dynamoMarks,
  dynamoStore,
  rdsPassword,
  retryFailedMessages,
  s3GuideFiles,
  s3PictureArchive,
  s3PictureHolds,
  s3Pictures,
  sqsQueue,
  startMicrovm,
} from '@game-api/aws';
import { PracticeReviewer, PracticeSiteList, type Runner } from '@game-api/checks';
import { createBrowserHost } from '@game-api/checks/browser-host';
import { createSingleUseHost } from '@game-api/checks/single-use-host';
import { BROWSER_SECRET_HEADER, ChromiumRunner } from '@game-api/checks/chromium';
import {
  createCore,
  generateProofKey,
  generateSigningKey,
  readPayoutWork,
  ServiceError,
  writePayoutRun,
  writeRefunds,
  type Core,
} from '@game-api/core';
import {
  connect,
  isDeadlock,
  migrateDatabase,
  prepareServerRole,
  ServerRoleError,
  type Connection,
} from '@game-api/db';
import { SmtpMailer } from '@game-api/mail';
import {
  canMoveMoney,
  StripePaymentProvider,
  StripePayoutProvider,
  StripePayoutSender,
} from '@game-api/payments';
import { fileStore, openBook, runPayouts, type RunResult } from '@game-api/payouts';
import { SDK_GLOBAL, SERVICE_NAME, SERVICE_NAMES } from '@game-api/sdk/service';
import { logCrowdedMails, report } from './report.ts';
import {
  proofKeyFrom,
  isRandom,
  PORT_HINT,
  readOwner,
  readPayoutSettings,
  readPort,
  readSettings,
  SettingsError,
  withoutOwner,
  withoutPayoutKey,
  type Env,
  type Settings,
} from './settings.ts';
import { buildLambda } from './lambda-build.ts';
import { buildFiles } from './scripts.ts';
import { createWeb } from './web.ts';
import { queueJobs, revokerFrom, rounds, serveHealth, startJobs, sweep } from './worker.ts';

const USAGE = [
  '使い方: node apps/server/src/main.ts <役>',
  '  web            画面と API を出す',
  '  worker         メール、品の確認、見回り、月末の精算を回す',
  '  browser        品を確かめるブラウザを動かす。鍵を渡さず、別の入れ物で動かす',
  '  migrate        データベースの形をこのコードに合わせ、サーバーの利用者の権限を決め直す',
  '  invite <名前>  運営の人を招待する URL を、1つ作る',
  '  remove <外す人> <あなたの名前>  運営の人を外す。同じ名前の人がいれば、番号で指定する',
  '  recover        ITEM_SECRET を控えごと失くしたときに、何が変わるかを見せる。何も変えない',
  '  recover <あなたの名前> <取り替える鍵の数>  鍵を取り替え、FORMER_GAMES に入れる値を出す',
  '  settle         月末の精算を、いますぐもう一度動かす',
  '  sweep          見回りの仕事を、1回ずつ動かして終わる。日に何度か動かす',
  '  payout         会社の記録と台帳を照合し、承認の済んだ振込を送る。毎日1回、ほかの役とは別に動かす',
  '  build <場所>   画面の部品と SDK を、出す前に作っておく。設定は要らない',
  '  build-lambda <場所>  Lambda に置くひとそろいを作る。設定は要らない',
  '  requeue        何度やり直してもだめで、あきらめた通知を、もう一度列に戻す',
  '  public-key     PROOF_KEY の、公開してよい半分を出す。鍵を入れ替えるときに OTHER_PROOF_KEYS に入れる',
  '  keys           SIGNING_KEY、PROOF_KEY、AUTH_SECRET、PROXY_SECRET、BROWSER_SECRET、ITEM_SECRET に入れる値を作る',
].join('\n');

/** 止める合図のあと、途中の処理を待つ時間。多くの置き場所は、30秒で強く止める。 */
const STOP_WITHIN = 25_000;

export const mailerFor = ({ smtp }: Settings) => new SmtpMailer(smtp);

/** 機械の写しの中で開けるポート。外から届くのは browser だけで、hooks には AWS だけが合図を送る。 */
export const BROWSER_PORTS = { browser: 8080, hooks: 9000 };
/** 1つの確認では、ゲームを動かす回が2回ある。列の仕事をする関数が止められる15分より前に、ふつうは2回とも終わる長さにする。 */
const RENTED_RUN_MS = 6 * 60_000;
/** 機械を捨てそこねたときに、AWS が止めるまでの長さ(分)。始まってつなぐまでの分を足しておく。 */
const BROWSER_MINUTES = 9;

/** 確認のたびに、AWS から機械を1つ借りる。合言葉も、そのたびに作る。 */
export const rentBrowser =
  (from: { image: string; egress: string }, start = startMicrovm) =>
  async () => {
    const secret = randomBytes(32).toString('base64url');
    const { host, headers, discard } = await start({
      ...{ ...from, port: BROWSER_PORTS.browser, payload: secret, minutes: BROWSER_MINUTES },
    });
    return {
      ...{ endpoint: `wss://${host}`, discard },
      headers: { ...headers, [BROWSER_SECRET_HEADER]: secret },
    };
  };

function runnerFor({ browser }: Settings): ChromiumRunner | null {
  if (!browser) return null;
  const globalName = SDK_GLOBAL;
  if ('image' in browser)
    return new ChromiumRunner({
      ...{ globalName, timeoutMs: RENTED_RUN_MS },
      browser: { borrow: rentBrowser(browser), onError: (error) => report(error, 'browser') },
    });
  const { url: endpoint, secret } = browser;
  return new ChromiumRunner({ globalName, browser: { endpoint, secret } });
}

/** 確認のほうは、つまずいたことしか残さない。借りられなかったわけや、設定の書き忘れが分かるように、ここで記録する。 */
export const reportingRunner = (runner: Runner | null, onError = report): Runner => ({
  name: runner?.name ?? 'none',
  run: async (request) => {
    try {
      if (!runner) throw new SettingsError(['BROWSER_IMAGE: 入っていません']);
      return await runner.run(request);
    } catch (error) {
      // ゲームの作者が決めた文が混ざることがある。1行にまとめ、長すぎるものは切る。
      const why = String(error instanceof Error ? error.message : error);
      onError(new Error(why.replace(/\s+/g, ' ').slice(0, 1_000)), 'browser');
      throw error;
    }
  },
});

/** 設定から、課金の土台を組み立てる。 */
export function coreFrom(settings: Settings, { db }: Pick<Connection, 'db'>): Core {
  const { origin, formerOrigins, rules, supportEmail, operatorEmail, stripe } = settings;
  const { itemDataLimits } = settings;
  const { signingKey, proofKey, otherProofKeys, proofDays, itemSecret } = settings;
  const { formerItemSecrets, formerGames } = settings;
  const { checks, payoutReturnsPerDay, ...rest } = rules;
  void payoutReturnsPerDay;
  const { queue, marksTable, picturesBucket, guides } = settings.aws;
  return createCore({
    queue: queue && sqsQueue(queue),
    marks: marksTable === null ? null : dynamoMarks(marksTable),
    guideFiles: guides && { files: s3GuideFiles(guides.bucket), revision: guides.revision },
    ...{ db, issuer: origin, formerOrigins, operatorEmail, ...rest },
    ...{ signingKey, proofKey, otherProofKeys, proofDays, itemSecret, formerItemSecrets },
    ...{ formerGames, itemDataLimits },
    termsVersion: settings.termsVersion,
    providers: [new StripePaymentProvider(stripe)],
    payoutProviders: [new StripePayoutProvider(stripe)],
    mailer: mailerFor(settings),
    onOperatorAlert: logCrowdedMails,
    support: {
      ...{ serviceName: SERVICE_NAMES, contact: supportEmail },
      consoleUrl: `${origin}/console`,
      accountUrl: `${origin}/account`,
      opsUrl: `${origin}/ops`,
    },
    siteList: new PracticeSiteList(),
    checks: {
      ...checks,
      reviewer: new PracticeReviewer(),
      runner: reportingRunner(runnerFor(settings)),
      // どの関数にも同じ口を渡す。書けるか、見られるか、消せるかは、AWS の許しで決まる。
      ...(picturesBucket && {
        ...{ pictures: s3Pictures(picturesBucket), archive: s3PictureArchive(picturesBucket) },
        holds: s3PictureHolds(picturesBucket),
      }),
    },
    purchaseGuard: () => ({ allowed: true }),
    // 前払式支払手段の扱いが決まるまで、使うと減る品は売らない。
    allowConsumables: false,
  });
}

/** 止める合図を待つ。起動の途中に届いた分も受け、2回目からは、もう止まりかけているので何もしない。 */
const stopSignal = () =>
  new Promise<void>((resolve) => {
    for (const name of ['SIGTERM', 'SIGINT'] as const) process.on(name, () => resolve());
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

export const openDatabase = ({ databaseUrl, databaseWait, aws }: Settings) =>
  connect(databaseUrl, {
    waitSeconds: databaseWait,
    ...(aws.login ? { password: rdsPassword(databaseUrl) } : {}),
  });

async function web(settings: Settings): Promise<void> {
  const stopping = stopSignal();
  const connection = openDatabase(settings);
  const core = coreFrom(settings, connection);
  const app = await createWeb({ settings, connection, core, mailer: mailerFor(settings) });
  const server = serve({
    ...{ fetch: app.fetch, port: settings.port },
    // 送り終わらない依頼を、いつまでも抱えない。
    serverOptions: {
      ...{ headersTimeout: 10_000, requestTimeout: 30_000 },
      connectionsCheckingInterval: 5_000,
    },
  });
  await once(server, 'listening');
  console.log(`web: ${settings.mode} ポート${settings.port}`);
  await stopping;
  // 新しい依頼は受けず、答えの途中のものは最後まで返す。
  const closed = once(server, 'close');
  server.close();
  // プロキシがつないだままにしている分も、答え終わったものから切る。
  const idle = 'closeIdleConnections' in server ? () => server.closeIdleConnections() : () => {};
  const sweeper = setInterval(idle, 200);
  await finish(closed.then(() => clearInterval(sweeper)).then(connection.close));
}

/** 値を間違えたまま始めると、買った人が品を受け取れない。 */
export async function requireItemSecret(core: Core): Promise<void> {
  if (await core.checkItemSecret()) return;
  throw new SettingsError([
    'ITEM_SECRET: 残してある鍵を読めません。鍵やゲームの番号を作ったときと、値が違います。前の値に戻すか、前の値を FORMER_ITEM_SECRETS に入れてください。どこにも残っていなければ `recover` を動かします',
  ]);
}

async function worker(settings: Settings): Promise<void> {
  // ここが片付けるのは、データベースの列だけ。外の列に入った仕事が、だれにも片付けられなくなる。
  if (settings.aws.queue)
    throw new SettingsError([
      'QUEUE_URL: 外の列を使うときは、worker を動かさず、Lambda に片付けさせてください',
    ]);
  const stopping = stopSignal();
  const connection = openDatabase(settings);
  const core = coreFrom(settings, connection);
  const { db } = connection;
  const revoker = revokerFrom(settings, db, report);
  const running = startJobs(
    [...queueJobs(core, (error) => report(error, 'queue')), ...rounds({ core, db, revoker })],
    report,
  );
  const health = serveHealth(running, settings.port);
  await once(health, 'listening');
  console.log(`worker: ${settings.mode} ポート${settings.port}`);
  // 立ち上がらなくても、メールと精算は止めない。品の確認は、人が見るまで待つ。
  void runnerFor(settings)
    ?.probe()
    .then(() => console.log('worker: ブラウザを使える'))
    .catch((error: unknown) => report(error, 'browser'));
  void requireItemSecret(core).catch((error: unknown) => report(error, 'item-secret'));
  await stopping;
  health.close();
  await finish(running.stop().then(connection.close));
}

/** 他人のゲームを動かすので、鍵を渡されていたら起動しない。あとで増える鍵も、名前の形で見つける。 */
const SECRET_NAME = /SECRET|KEY|PASSWORD|TOKEN|DATABASE|RULES/;

async function browser(env: Env): Promise<void> {
  const stopping = stopSignal();
  const secret = env.BROWSER_SECRET?.trim() ?? '';
  const port = readPort(env);
  // 入っていれば、1回だけ貸して機械ごと捨てる置き方。合言葉は、始まったときに合図の口から受け取る。
  const hooks = env.BROWSER_HOOKS_PORT?.trim() ?? '';
  const hooksPort = hooks ? readPort({ PORT: hooks }) : 0;
  const sandbox = env.CHROMIUM_NO_SANDBOX !== '1';
  const problems = [
    ...(hooks
      ? secret
        ? ['BROWSER_SECRET: BROWSER_HOOKS_PORT を入れたときは、消してください']
        : []
      : isRandom(secret)
        ? []
        : ['BROWSER_SECRET: `keys` で作った、長い乱数を入れてください']),
    ...(hooks && (!hooksPort || hooksPort === port)
      ? ['BROWSER_HOOKS_PORT: PORT とは別の、1から65535までの数字を入れてください']
      : []),
    // 守りを切ったまま写しを作ると、置き場所で動くかを確かめたことにならない。
    ...(hooks && !sandbox
      ? ['CHROMIUM_NO_SANDBOX: BROWSER_HOOKS_PORT を入れたときは、消してください']
      : []),
    ...(port ? [] : [PORT_HINT]),
    ...Object.keys(env)
      .filter((name) => name !== 'BROWSER_SECRET' && SECRET_NAME.test(name) && env[name])
      .map((name) => `${name}: ブラウザの入れ物には渡さないでください`),
  ];
  if (problems.length > 0) throw new SettingsError(problems);
  const executablePath = env.CHROMIUM_PATH?.trim() || '/usr/bin/chromium';
  if (!sandbox)
    console.error('警告: Chromium の閉じ込めを切っています。手元で試すときだけにしてください');
  const options = { executablePath, sandbox, onError: report };
  const listen = async (server: Server, at: number) => {
    server.listen(at);
    await once(server, 'listening');
  };
  if (hooks) {
    const host = createSingleUseHost(options);
    await listen(host.browser, port);
    await listen(host.hooks, hooksPort);
  } else await listen(createBrowserHost({ ...options, secret }), port);
  console.log(`browser: ポート${port}`);
  await stopping;
  // 途中の確認は、ワーカーがあとでやり直す。
  process.exit(0);
}

const refuse = (...problems: string[]): never => {
  throw new SettingsError(problems, 'コマンドを実行できませんでした');
};

/** 1回で終わる仕事。 */
async function withDatabase<T>(
  settings: Settings,
  run: (connection: Connection) => Promise<T>,
): Promise<T> {
  const connection = openDatabase(settings);
  try {
    return await run(connection);
  } finally {
    await connection.close();
  }
}

/** 接続先の書き方によっては、読んだ名前とは別の人で入ることがある。 */
async function requireRole({ db }: Connection, role: string): Promise<void> {
  const { rows } = await db.execute<{ who: string }>(sql`select current_user as who`);
  if (rows[0]?.who !== role)
    refuse(`DATABASE_URL: ${role} として入れません。名前は、合言葉の前にだけ書いてください`);
}

/** 試しの環境で、分けずに動かす。前に分けていれば、持ち主の接続先を渡し忘れている。 */
async function migrateAsServer({ db }: Connection): Promise<void> {
  const { rows } = await db.execute<{ can: boolean }>(
    sql`select has_schema_privilege('public', 'CREATE') as can`,
  );
  if (!rows[0]?.can)
    refuse('DATABASE_OWNER_URL: 入っていません。DATABASE_URL の利用者は、表の形を変えられません');
  await migrateDatabase(db);
}

/** 表の形を持ち主として合わせ、サーバーの利用者に要ることだけを許す。そのあと、サーバーの利用者として確かめる。 */
async function migrateAll(env: Env): Promise<void> {
  const settings = readSettings(withoutOwner(env));
  const owner = readOwner(env, settings);
  if (owner)
    await withDatabase({ ...settings, databaseUrl: owner.databaseUrl }, async ({ db }) => {
      await migrateDatabase(db);
      await prepareServerRole(db, { role: owner.serverRole, isAws: settings.aws.login }).catch(
        (error: unknown) => {
          if (error instanceof ServerRoleError) return refuse(error.message);
          throw error;
        },
      );
    });
  await withDatabase(settings, async (connection) => {
    if (owner) await requireRole(connection, owner.serverRole);
    else await migrateAsServer(connection);
    await requireItemSecret(coreFrom(settings, connection));
  });
}

/**
 * 振込のプログラム。会社の記録と台帳を照合し、頼まれた返金と、承認の確かめられた振込を行う。
 * 画面と API とは別に動かし、送金の鍵と控えは、ここにだけ渡す。
 */
export async function payOut(
  env: Env,
  { signal, now }: { signal?: AbortSignal; now?: () => Date } = {},
): Promise<RunResult> {
  const settings = readSettings(withoutOwner(withoutPayoutKey(env)));
  const own = readPayoutSettings(env, settings);
  const { approveOrigin, rules, operatorEmail, supportEmail } = settings;
  const store = 'table' in own.book ? dynamoStore(own.book.table) : fileStore(own.book.file);
  const sender = new StripePayoutSender(own.stripe);
  return runPayouts({
    // 会社に問い合わせる間は、データベースにつないだままにしない。
    readWork: () => withDatabase(settings, ({ db }) => readPayoutWork(db, sender.name)),
    writeRun: (run) => withDatabase(settings, ({ db }) => writePayoutRun(db, run)),
    writeRefunds: (news) => withDatabase(settings, ({ db }) => writeRefunds(db, news)),
    ...{ book: openBook(store), sender, approveOrigin, approvers: own.approvers },
    serverCanSend: () => canMoveMoney(settings.stripe),
    mailer: mailerFor(settings),
    mail: { fromName: SERVICE_NAME, operator: operatorEmail, contact: supportEmail },
    ...{ rules: rules.payoutRules, limits: own.limits },
    openLoss: { ...rules.lossRule, limit: own.limits.openLoss },
    returnsPerDay: rules.payoutReturnsPerDay,
    ...(signal ? { signal } : {}),
    ...(now ? { now } : {}),
  });
}

/** ITEM_SECRET を控えごと失くしたあとの立て直し。引数がなければ、何が変わるかを見せるだけにする。 */
async function recover(args: string[], env: Env, print: (text: string) => void): Promise<void> {
  const [who = '', count = ''] = args.map((text) => text.trim());
  if (args.length > 0 && (args.length !== 2 || !who || !/^\d+$/.test(count)))
    refuse(
      'recover のあとに、あなたの名前と、取り替える鍵の数を入れてください。空白を含む名前は "" で囲みます。何も入れなければ、何が変わるかだけを見せます',
    );
  const settings = readSettings(withoutOwner(env));
  await withDatabase(settings, async (connection) => {
    const core = coreFrom(settings, connection);
    const lost = await core.findLostSecret();
    if (!lost) return print('鍵もゲームの番号も確かめられます。立て直しは要りません');
    if (args.length === 0) {
      const { games, itemKeys, restorable, products, cards } = lost;
      print(
        [
          'いまの ITEM_SECRET と FORMER_ITEM_SECRETS では、次のものを確かめられません。まだ何も変えていません',
          `- 番号を確かめられないゲーム: ${games}件`,
          `- 取り替える品の鍵: ${itemKeys}個${restorable > 0 ? `(うち${restorable}個は、前に作り直す前の鍵に戻します)` : ''}`,
          `- 見分けられない、止めてあるカード: ${cards}枚`,
          'サイトがいまも動いているなら、ここに入れた ITEM_SECRET か FORMER_ITEM_SECRETS が、動いているものと違います。続けずに、設定を直してください',
          '前の値がどこかに残っていれば、FORMER_ITEM_SECRETS に入れてから、もう一度これを動かしてください。先に探してください',
          'どちらでもなければ、データベースの控えを取ってから次を動かします',
          `  recover <あなたの名前> ${itemKeys}`,
          products > 0
            ? `動かすと、守ったファイルのある商品${products}件の販売が止まり、開発者にファイルの作り直しをメールで頼みます。運営のアドレスにも、入れた名前と数を知らせます`
            : '動かしても、いま売っている商品は止まりません。運営のアドレスに、入れた名前と数を知らせます',
        ].join('\n'),
      );
      return;
    }
    const auth = createOperatorAuth({
      ...{ db: connection.db, serviceOrigin: settings.origin, serviceName: SERVICE_NAME },
    });
    const [operator, ...others] = await auth.find(who);
    if (!operator) return refuse(`あなたの名前「${who}」が、運営の人の中にありません`);
    if (others.length > 0)
      return refuse(`「${who}」という運営の人が複数います。名前の代わりに番号を入れてください`);
    const reason = 'ITEM_SECRET を控えごと失くした';
    const done = await core
      .replaceLostSecret({ operatorId: operator.operatorId, reason }, Number(count))
      .catch((error: unknown) => {
        if (error instanceof ServiceError) return refuse(error.words.ja);
        if (isDeadlock(error))
          return refuse('ほかの処理とぶつかり、何も変えずに止まりました。もう一度動かしてください');
        throw error;
      });
    const { itemKeys, restorable, products, cards, formerGames } = done;
    print(
      [
        `鍵を${itemKeys - restorable}個作り直し、${restorable}個を元に戻しました。商品${products}件の販売を止めました`,
        ...(cards > 0
          ? [
              `止めてあるカード${cards}枚を見分けられません。決済会社に聞き直すまで、カードでの購入はすべて断ります。sweep を動かすと、すぐに聞き直します`,
            ]
          : []),
        ...(formerGames
          ? [
              '次の1行を ITEM_SECRET と同じ所に入れて、置き直してください。置き直すまで、前からあるゲームは止まったままです',
              `FORMER_GAMES=${formerGames}`,
            ]
          : ['ゲームの番号はすべて確かめられるので、FORMER_GAMES は要りません']),
      ].join('\n'),
    );
  });
}

/** print は、頼んだ人に見せる答えの出し先。招待の URL も含むので、Lambda では記録に残さない。 */
export async function runCommand(
  [role, ...rest]: string[],
  env: Env,
  print: (text: string) => void = console.log,
): Promise<void> {
  switch (role) {
    case 'web':
      return web(readSettings(env));
    case 'worker':
      return worker(readSettings(env));
    case 'browser':
      return browser(env);
    case 'migrate':
      return migrateAll(env);
    case 'invite': {
      const name = rest.join(' ').trim();
      if (!name) refuse('invite のあとに、招待する人の名前を入れてください');
      const settings = readSettings(withoutOwner(env));
      const { origin: serviceOrigin } = settings;
      return withDatabase(settings, async ({ db }) => {
        const auth = createOperatorAuth({ db, serviceOrigin, serviceName: SERVICE_NAME });
        const token = await auth.invite({ name });
        print(`${serviceOrigin}/ops#/invite/${token}\n1時間のうちに1回だけ開けます`);
      });
    }
    case 'remove': {
      const [who = '', by = ''] = rest.map((name) => name.trim());
      if (!who || !by || rest.length > 2) {
        refuse(
          'remove のあとに、外す人の名前か番号と、あなたの名前を入れてください。空白を含む名前は "" で囲みます',
        );
      }
      const settings = readSettings(withoutOwner(env));
      const { origin: serviceOrigin } = settings;
      return withDatabase(settings, async ({ db }) => {
        const auth = createOperatorAuth({ db, serviceOrigin, serviceName: SERVICE_NAME });
        const [operator, ...others] = await auth.find(who);
        if (!operator) return refuse(`「${who}」という運営の人はいません`);
        // 引数の数や順番を間違えたときに、別の人を外さないようにする。
        if ((await auth.find(by)).length === 0)
          refuse(`あなたの名前「${by}」が、運営の人の中にありません`);
        if (others.length > 0) {
          const list = [operator, ...others].map(
            ({ operatorId, createdAt }) =>
              `${operatorId}（招待した日時: ${createdAt.toISOString()}）`,
          );
          refuse(
            `「${who}」という運営の人が${list.length}人います。名前の代わりに番号を入れてください`,
            ...list,
          );
        }
        await auth.remove(operator.operatorId, by);
        print(`${operator.name} さんを運営から外しました。ログイン中の端末も使えません`);
      });
    }
    case 'recover':
      return recover(rest, env, print);
    case 'settle': {
      const settings = readSettings(withoutOwner(env));
      return withDatabase(settings, async (connection) => {
        const payouts = await coreFrom(settings, connection).settlePayouts();
        print(`振込の予定を${payouts.length}件作りました。送るには、運営の画面で承認します`);
      });
    }
    case 'sweep': {
      const settings = readSettings(env);
      const stopping = new AbortController();
      void stopSignal().then(() => stopping.abort());
      return withDatabase(settings, async (connection) => {
        const { db } = connection;
        const revoker = revokerFrom(settings, db, report);
        const jobs = rounds({ core: coreFrom(settings, connection), db, revoker });
        const failed = await sweep(jobs, stopping.signal, report);
        if (failed.length > 0) throw new Error(`見回りでつまずいた仕事: ${failed.join(', ')}`);
        print('見回りが終わりました');
      });
    }
    case 'requeue': {
      const settings = readSettings(withoutOwner(env));
      const { queue } = settings.aws;
      if (queue) {
        await retryFailedMessages(queue.failedArn);
        print('あきらめた分を、もとの列に戻し始めました。少しずつ、あらためて片付けます');
        return;
      }
      return withDatabase(settings, async (connection) => {
        const count = await coreFrom(settings, connection).retryFailedJobs();
        print(`${count}件を列に戻しました。ワーカーが、あらためて片付けます`);
      });
    }
    case 'payout': {
      const { stopped, refunded, sent, held } = await payOut(env);
      for (const why of stopped) print(`すべての振込を止めています: ${why}`);
      for (const order of refunded) print(`返金を頼みました: 注文 ${order}`);
      for (const id of sent) print(`送りました: ${id}`);
      for (const { payoutId, why } of held) print(`送りませんでした: ${payoutId} ${why}`);
      if (stopped.length + sent.length + held.length === 0) print('送る振込はありません');
      return;
    }
    case 'build': {
      const [folder] = rest;
      if (!folder) throw new SettingsError(['build のあとに、置き場所のフォルダを入れてください']);
      const parts = await buildFiles(folder);
      print(parts.map(({ path }) => path).join('\n'));
      return;
    }
    case 'build-lambda': {
      const [folder] = rest;
      if (!folder)
        throw new SettingsError(['build-lambda のあとに、置き場所のフォルダを入れてください']);
      return buildLambda(folder);
    }
    case 'public-key': {
      // 次に使う鍵の分も出せるように、ほかの設定は見ない。
      const proofKey = proofKeyFrom(env);
      print(createPublicKey(proofKey).export({ format: 'der', type: 'spki' }).toString('base64'));
      return;
    }
    case 'keys': {
      const signingKey = await generateSigningKey();
      const proofKey = await generateProofKey();
      const secret = () => randomBytes(32).toString('base64url');
      print(
        [
          `SIGNING_KEY=${signingKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')}`,
          `PROOF_KEY=${proofKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')}`,
          `AUTH_SECRET=${secret()}`,
          `PROXY_SECRET=${secret()}`,
          `BROWSER_SECRET=${secret()}`,
          `ITEM_SECRET=${secret()}`,
        ].join('\n'),
      );
      return;
    }
    default:
      throw new SettingsError([`役を1つ選んでください\n${USAGE}`]);
  }
}

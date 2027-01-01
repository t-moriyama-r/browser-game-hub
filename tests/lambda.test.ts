/** 頼まれたときだけ動く形(Lambda)。本番に置くものと同じまとめ方で作り、AWS につながずに動かす。 */
import { fork } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, afterEach, describe, expect, inject, onTestFinished, test, vi } from 'vitest';
import { newGameId } from '@game-api/core';
import { connect, schema } from '@game-api/db';
import {
  buildLambda,
  createHandlers,
  lambdaEnv,
  payoutEnv,
  readSettings,
  requestFrom,
  resultFrom,
  runCommand,
  type Env,
  type UrlEvent,
  type UrlResult,
} from '@game-api/server';
import { databaseAt, execute, testDatabase } from './support/database.ts';
import { AWS_ENV, fakeAws } from './support/fake-aws.ts';
import { stayInside } from './support/inside.ts';
import { trial } from './support/trial.ts';

/** 送り先は、初めに使ったときに決まる。このファイルのテストで1つを使う。 */
const aws = await fakeAws(afterAll);
afterAll(stayInside());
afterEach(() => {
  aws.calls.length = 0;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const ACCOUNT = 'https://sqs.ap-northeast-1.amazonaws.com/123456789012';
const ARN = 'arn:aws:sqs:ap-northeast-1:123456789012';
const QUEUES: Env = {
  ...{ QUEUE_URL: `${ACCOUNT}/jobs`, CHECKS_QUEUE_URL: `${ACCOUNT}/checks` },
  ...{ FAILED_QUEUE_ARN: `${ARN}:failed`, MARKS_TABLE: 'marks' },
  PICTURES_BUCKET: 'pictures',
};

const urlEvent = (
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): UrlEvent => {
  const [rawPath = '', rawQueryString = ''] = path.split('?');
  return {
    ...{ rawPath, rawQueryString, headers, isBase64Encoded: false },
    requestContext: { domainName: 'abc.lambda-url.example.com', http: { method } },
    ...(body === undefined ? {} : { body }),
  };
};
const textOf = ({ body }: UrlResult) => Buffer.from(body, 'base64').toString();
const messages = (...bodies: string[]) => ({
  Records: bodies.map((body, i) => ({
    ...{ messageId: `m${i}`, receiptHandle: `h${i}`, body, eventSourceARN: `${ARN}:jobs` },
    attributes: { ApproximateReceiveCount: '1' },
  })),
});
const context = (remaining = 60_000) => ({ getRemainingTimeInMillis: () => remaining });

describe('関数 URL の依頼と答え', () => {
  test('TC-113-09: Cookie、本文、画像、同じ名前のヘッダーを、変えずに渡す', async () => {
    const picture = Buffer.from([0, 255, 128, 10]);
    const app = new Hono();
    app.post('/a/:name', async (c) => {
      c.header('set-cookie', 'one=1; Path=/', { append: true });
      c.header('set-cookie', 'two=2; Expires=Wed, 21 Oct 2027 07:28:00 GMT', { append: true });
      const { searchParams } = new URL(c.req.url);
      return c.json({
        ...{ name: c.req.param('name'), q: searchParams.getAll('q') },
        ...{ cookie: c.req.header('cookie'), body: [...new Uint8Array(await c.req.arrayBuffer())] },
      });
    });
    app.get('/picture', (c) => c.body(picture, 200, { 'content-type': 'image/png' }));
    const send = async (event: UrlEvent) => {
      const request = requestFrom(event);
      if (!request) throw new Error('読めない依頼です');
      return resultFrom(await app.fetch(request));
    };
    const posted = await send({
      ...urlEvent('POST', `/a/${encodeURIComponent('品/1')}?q=1&q=%E5%93%81`),
      ...{ cookies: ['s=x', 't=y'], body: picture.toString('base64'), isBase64Encoded: true },
    });
    expect(JSON.parse(textOf(posted))).toEqual({
      ...{ name: '品/1', q: ['1', '品'], cookie: 's=x; t=y', body: [...picture] },
    });
    // 1つにつなげると、日付の中のコンマで壊れる。
    expect(posted.cookies).toHaveLength(2);
    expect(posted.headers['set-cookie']).toBeUndefined();
    const got = await send(urlEvent('GET', '/picture'));
    expect([...Buffer.from(got.body, 'base64')]).toEqual([...picture]);
    expect(got.headers['content-type']).toBe('image/png');
    expect(textOf(await send(urlEvent('HEAD', '/picture')))).toBe('');
    // 読めない依頼で、関数ごと落ちない。
    expect(requestFrom(urlEvent('TRACE', '/'))).toBeNull();
    expect(requestFrom(urlEvent('GET', '/', { 'bad name': 'x' }))).toBeNull();
  });
});

describe('設定', () => {
  const secretServer = async (answers: [number, string][]) => {
    const asked: { url: string | undefined; token: unknown }[] = [];
    const server = createServer((request, response) => {
      asked.push({ url: request.url, token: request.headers['x-aws-parameters-secrets-token'] });
      const [status, text] = answers[Math.min(asked.length, answers.length) - 1] ?? [500, ''];
      response.writeHead(status).end(text);
    }).listen(0, 'localhost');
    await once(server, 'listening');
    onTestFinished(() => void server.close());
    return { asked, port: String((server.address() as AddressInfo).port) };
  };

  test('TC-113-10: 鍵は、秘密の置き場所から1回で読む。環境変数があれば、そちらを使う', async () => {
    const secret = { AUTH_SECRET: 'from-secret', PORT: '1', SERVICE_RULES: { a: 1 } };
    const { asked, port } = await secretServer([
      [400, 'not ready to serve traffic, please wait'],
      [200, JSON.stringify({ SecretString: JSON.stringify(secret) })],
    ]);
    const env = {
      ...{ SETTINGS_SECRET: 'arn:aws:x/y', PORT: '2', AWS_SESSION_TOKEN: 'session' },
      PARAMETERS_SECRETS_EXTENSION_HTTP_PORT: port,
    };
    expect(await lambdaEnv(env)).toMatchObject({
      ...{ AUTH_SECRET: 'from-secret', PORT: '2', SERVICE_RULES: '{"a":1}' },
    });
    expect(asked).toHaveLength(2);
    const url = '/secretsmanager/get?secretId=arn%3Aaws%3Ax%2Fy';
    expect(asked[1]).toEqual({ url, token: 'session' });
    expect(await lambdaEnv({ PORT: '3' })).toEqual({ PORT: '3' });
  });

  test('TC-161-39: 送金の鍵は、振込の関数だけが、Parameter Store から読む', async () => {
    const { asked, port } = await secretServer([
      [200, JSON.stringify({ SecretString: JSON.stringify({ AUTH_SECRET: 'x' }) })],
      [200, JSON.stringify({ Parameter: { Value: 'rk_test_from-store' } })],
    ]);
    const env = {
      ...{ SETTINGS_SECRET: 'arn', PAYOUT_KEY_PARAMETER: '/hub/key', AWS_SESSION_TOKEN: 'session' },
      PARAMETERS_SECRETS_EXTENSION_HTTP_PORT: port,
    };
    const read = await payoutEnv(env);
    expect(read).toMatchObject({ AUTH_SECRET: 'x', STRIPE_PAYOUT_KEY: 'rk_test_from-store' });
    expect(asked[1]).toEqual({
      url: '/systemsmanager/parameters/get?name=%2Fhub%2Fkey&withDecryption=true',
      token: 'session',
    });
    // ほかの関数の読み方では、頼みもしない。
    expect(await lambdaEnv({ PAYOUT_KEY_PARAMETER: '/hub/key' })).not.toHaveProperty(
      'STRIPE_PAYOUT_KEY',
    );
    const broken = await secretServer([[403, '{"message":"top-secret"}']]);
    const alone = {
      ...{ PAYOUT_KEY_PARAMETER: '/hub/key' },
      PARAMETERS_SECRETS_EXTENSION_HTTP_PORT: broken.port,
    };
    const told = await payoutEnv(alone).then(String, String);
    expect(told).toContain('STRIPE_PAYOUT_KEY');
    expect(told).not.toContain('top-secret');
  });

  test('TC-161-56: 置いた関数のうち、振込だけが、送金の鍵を読みに行く', async () => {
    const { asked, port } = await secretServer([[403, '']]);
    vi.stubEnv('PAYOUT_KEY_PARAMETER', '/hub/key');
    vi.stubEnv('PARAMETERS_SECRETS_EXTENSION_HTTP_PORT', port);
    onTestFinished(() => void vi.unstubAllEnvs());
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const context = { getRemainingTimeInMillis: () => 60_000 };
    const { payout, sweep } = await import('../apps/server/src/lambda-main.ts');
    await expect(sweep({}, context)).rejects.toThrow();
    expect(asked).toEqual([]);
    await expect(payout({}, context)).rejects.toThrow();
    expect(asked[0]?.url).toContain('name=%2Fhub%2Fkey');
  });

  test('TC-113-11: 秘密を読めないときは、中身を出さずに、直す所を知らせる', async () => {
    const read = async (status: number, text: string) => {
      const { port } = await secretServer([[status, text]]);
      const env = { SETTINGS_SECRET: 'x', PARAMETERS_SECRETS_EXTENSION_HTTP_PORT: port };
      return lambdaEnv(env).then(
        () => '',
        (error: unknown) => String(error),
      );
    };
    const broken = await read(200, JSON.stringify({ SecretString: 'top-secret-value' }));
    expect(broken).toContain('SETTINGS_SECRET');
    expect(broken).not.toContain('top-secret');
    expect(await read(403, '{}')).toContain('403');
  });

  test('TC-113-12: AWS の部品は省ける。半端に入れたり、合言葉を残したりすると起動しない', () => {
    const problems = (extra: Env) => {
      try {
        readSettings({ ...trial(), ...extra });
        return '';
      } catch (error) {
        return String(error);
      }
    };
    expect(readSettings(trial()).aws).toEqual({
      ...{ login: false, queue: null, marksTable: null, picturesBucket: null, guides: null },
    });
    const DATABASE_URL = 'postgres://app@db.example.com/hub?sslmode=verify-full';
    expect(
      readSettings({ ...trial(), ...QUEUES, DATABASE_LOGIN: 'aws', DATABASE_URL }).aws,
    ).toEqual({
      ...{ login: true, marksTable: 'marks', picturesBucket: 'pictures', guides: null },
      queue: { jobs: `${ACCOUNT}/jobs`, checks: `${ACCOUNT}/checks`, failedArn: `${ARN}:failed` },
    });
    const guides = { GUIDES_BUCKET: 'guides', GUIDES_REVISION: 'v1' };
    expect(readSettings({ ...trial(), ...guides }).aws.guides).toEqual({
      ...{ bucket: 'guides', revision: 'v1' },
    });
    expect(problems({ GUIDES_BUCKET: 'guides' })).toContain('GUIDES_REVISION');
    for (const name of ['QUEUE_URL', 'CHECKS_QUEUE_URL', 'FAILED_QUEUE_ARN'])
      expect(problems({ ...QUEUES, [name]: '' }), name).toContain('QUEUE_URL');
    expect(problems({ ...QUEUES, CHECKS_QUEUE_URL: `${ACCOUNT}/jobs` })).toContain('別々');
    expect(problems({ DATABASE_LOGIN: 'iam' })).toContain('DATABASE_LOGIN');
    for (const url of [
      `postgres://${['app', 'old-password'].join(':')}@db.example.com/hub?sslmode=verify-full`,
      'postgres://app@db.example.com/hub?sslmode=require',
      'postgres://db.example.com/hub?sslmode=verify-full',
    ]) {
      const told = problems({ DATABASE_LOGIN: 'aws', DATABASE_URL: url });
      expect(told, url).toContain('DATABASE_URL');
      expect(told).not.toContain('old-password');
    }
  });

  test('TC-113-13: 外の列を使う設定では、動かしたままのワーカーは起動しない', async () => {
    await expect(runCommand(['worker'], { ...trial(), ...QUEUES })).rejects.toThrow('QUEUE_URL');
  });
});

describe('入口', () => {
  const start = async (extra: Env = {}) => {
    for (const [name, value] of Object.entries(AWS_ENV)) vi.stubEnv(name, value);
    vi.stubEnv('AWS_ENDPOINT_URL', aws.endpoint);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const DATABASE_URL = await testDatabase(inject('postgres'));
    const env: Env = { ...trial(), ...QUEUES, DATABASE_URL, ...extra };
    const records = () => logged.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
    return { env, records, secret: { 'x-proxy-secret': env.PROXY_SECRET ?? '' } };
  };

  test('TC-113-14: 設定が誤っている間は、わけを記録にだけ書く。直せば、次の依頼から動く', async () => {
    const { env, records, secret } = await start();
    let now: Env = { ...env, PROXY_SECRET: 'short' };
    const { web, jobs } = createHandlers(() => Promise.resolve(now));
    const broken = await web(urlEvent('GET', '/console', secret));
    expect([broken.statusCode, textOf(broken)]).toEqual([500, 'Internal Server Error']);
    expect(broken.headers['cache-control']).toBe('no-store');
    expect(records()).toContain('PROXY_SECRET');
    await expect(jobs(messages('{}'), context())).rejects.toThrow('すぐ前の記録');
    now = env;
    expect((await web(urlEvent('GET', '/console', secret))).statusCode).toBe(200);
    expect((await web(urlEvent('GET', '/console'))).statusCode).toBe(403);
    expect((await web(urlEvent('TRACE', '/console', secret))).statusCode).toBe(400);
    // 見に来る点検がないので、だれでも起こせる入口は置かない。
    expect((await web(urlEvent('GET', '/ready'))).statusCode).toBe(403);
    expect((await web(urlEvent('GET', '/ready', secret))).statusCode).toBe(404);
  });

  test('TC-113-15: しばらく止まっていたあとは、残っていた接続を使わない', async () => {
    const { env, secret } = await start();
    const { web } = createHandlers(() => Promise.resolve(env));
    const name = `lambda-${randomUUID().slice(0, 8)}`;
    env.DATABASE_URL = `${env.DATABASE_URL ?? ''}?application_name=${name}`;
    const watcher = connect(await testDatabase(inject('postgres')));
    onTestFinished(watcher.close);
    const sessions = async () => {
      const { rows } = await watcher.db.execute<{ pid: number }>(
        sql`select pid from pg_stat_activity where application_name = ${name} order by pid`,
      );
      return rows.map(({ pid }) => pid);
    };
    const gameId = newGameId({ itemSecret: env.ITEM_SECRET ?? '' });
    const ask = () => web(urlEvent('GET', `/v1/games/${gameId}/name`, secret));
    expect((await ask()).statusCode).toBe(404);
    const first = await sessions();
    expect(first).toHaveLength(1);
    await ask();
    expect(await sessions()).toEqual(first);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31_000 });
    onTestFinished(() => void vi.useRealTimers());
    await ask();
    await vi.waitFor(async () => expect(await sessions()).toHaveLength(1));
    expect(await sessions()).not.toEqual(first);
  });

  test('TC-204-20: LINE の鍵があれば、見回りで、残っている取り消しも片付ける', async () => {
    const { env } = await start({ LINE_CLIENT_ID: 'line', LINE_CLIENT_SECRET: 'line-secret' });
    const { db, close } = connect(env.DATABASE_URL ?? '');
    onTestFinished(close);
    const { lineRevocations } = schema;
    await db.insert(lineRevocations).values({ sealed: 'x', expiresAt: new Date(0) });
    const { sweep } = createHandlers(() => Promise.resolve(env));
    await expect(sweep({}, context())).rejects.toThrow();
    expect(await db.$count(lineRevocations)).toBe(0);
  });

  test('TC-113-16: 止められる前に、新しい仕事を始めるのをやめる。残りは、また頼む', async () => {
    const { env, records } = await start();
    const { jobs, sweep } = createHandlers(() => Promise.resolve(env));
    // もう時間がない。
    await sweep({}, context(0));
    const kinds = () =>
      aws
        .inputs('SendMessage')
        .map((i) => (JSON.parse(String(i.MessageBody)) as { kind: string }).kind);
    expect(kinds()).not.toContain('checks');
    // 決済会社には、つながらない。つまずいたことを伝えるが、残りの見回りは終える。
    await expect(sweep({}, context())).rejects.toThrow('sweep でつまずきました');
    expect(records()).toMatch(/見回りでつまずいた仕事: recovery$/);
    expect(new Set(kinds())).toEqual(
      new Set(['mails', 'checks', 'checkouts', 'marks', 'saved_cards', 'guides']),
    );
    aws.calls.length = 0;
    const at = new Date().toISOString();
    await jobs(messages(JSON.stringify({ kind: 'marks', at })), context(0));
    expect(kinds()).toContain('marks');
  });

  test('TC-113-17: 運営の人が呼ぶ仕事は、答えを呼んだ人にだけ返す。決めたもののほかは動かさない', async () => {
    const { env, records } = await start();
    const said = vi.spyOn(console, 'log');
    const { command } = createHandlers(() => Promise.resolve(env));
    const invited = await command({ args: ['invite', `運営${randomUUID()}`] });
    expect(invited).toMatchObject({ ok: true });
    const token = /#\/invite\/(\S+)/.exec(invited.output)?.[1] ?? '';
    expect(token.length).toBeGreaterThan(20);
    expect(records()).not.toContain(token);
    expect(said).not.toHaveBeenCalled();
    const recovered = await command({ args: ['recover'] });
    expect(recovered.ok).toBe(true);
    expect(recovered.output).toContain('立て直し');
    expect(await command({ args: ['requeue'] })).toMatchObject({ ok: true });
    expect(aws.inputs('StartMessageMoveTask')).toEqual([{ SourceArn: `${ARN}:failed` }]);
    for (const args of [['keys'], ['web'], [], undefined, 'migrate', [1]])
      expect((await command({ args })).ok, String(args)).toBe(false);
    const missing = await command({ args: ['remove', 'だれか', 'わたし'] });
    expect(missing.output).toContain('いません');
  });
});

test('TC-113-18: 本番に置くひとそろいが、空のデータベースから、AWS の部品だけで動く', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'lambda-'));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  await buildLambda(folder);
  // 大きい部品は、使うときに読む。初めに読むと、買う人をその分だけ待たせる。
  const code = await readFile(join(folder, 'app/index.mjs'), 'utf8');
  expect(code).not.toMatch(/^import .* from ["'](?:playwright-core|esbuild)["']/m);
  expect(code).toMatch(/import\(["']playwright-core["']\)/);
  const { url } = inject('postgres');
  const name = `lambda_${randomUUID().slice(0, 8)}`;
  await execute(url, `CREATE DATABASE ${name}`);
  await execute(url, `CREATE ROLE ${name} LOGIN`);
  const owner = databaseAt(url, name);
  const server = new URL(owner);
  server.username = name;
  const settings: Env = { ...trial(), ...QUEUES, DATABASE_URL: server.href };

  let records = '';
  const children: ReturnType<typeof fork>[] = [];
  onTestFinished(async () => {
    for (const child of children) child.kill('SIGKILL');
    await execute(url, `DROP DATABASE ${name} WITH (FORCE)`);
    await execute(url, `DROP ROLE ${name}`);
  });
  const runtime = fileURLToPath(new URL('support/lambda-runtime.ts', import.meta.url));
  /** 関数を1つ動かす。環境変数は、関数ごとに違う。 */
  const boot = async (more: Env = {}) => {
    const child = fork(runtime, [join(folder, 'app/index.mjs')], {
      // 置いた場所のほかの部品は、使えない。
      ...{ cwd: folder, silent: true },
      env: {
        ...{ ...settings, ...AWS_ENV, ...more },
        ...{ AWS_ENDPOINT_URL: aws.endpoint, PATH: process.env.PATH },
      },
    });
    children.push(child);
    child.stdout?.on('data', (chunk) => (records += String(chunk)));
    child.stderr?.on('data', (chunk) => (records += String(chunk)));
    await Promise.race([
      once(child, 'message'),
      once(child, 'exit').then(() => Promise.reject(new Error(records))),
    ]);
    return async <T>(handler: string, event: unknown): Promise<T> => {
      const answered = once(child, 'message') as Promise<[{ result: T; error?: string }]>;
      child.send({ name: handler, event, remaining: 60_000 });
      const [{ result, error }] = await answered;
      if (error) throw new Error(`${error}\n${records}`);
      return result;
    };
  };

  // 表の持ち主としても入れるのは、運営の人が呼ぶ関数だけ。
  const command = await boot({ DATABASE_OWNER_URL: owner });
  expect(await command('command', { args: ['migrate'] })).toEqual({ ok: true, output: '' });
  const invoke = await boot();

  const secret = { 'x-proxy-secret': settings.PROXY_SECRET ?? '' };
  const get = (path: string) => invoke<UrlResult>('web', urlEvent('GET', path, secret));
  for (const page of ['/pay', '/console', '/account', '/ops']) {
    const shown = await get(page);
    expect(shown.statusCode, page).toBe(200);
    const parts = [...textOf(shown).matchAll(/(?:src|href)="(\/[^"]+\.(?:js|css))"/g)];
    expect(parts, page).toHaveLength(2);
    for (const [, path = ''] of parts) expect((await get(path)).statusCode, path).toBe(200);
  }
  expect((await get(`/v1/games/${randomUUID()}/name`)).statusCode).toBe(404);

  // 決済会社からの通知は、列に入れ終えてから受け取ったと答える。
  const orderId = randomUUID();
  const event = JSON.stringify({
    ...{ id: 'evt_1', object: 'event', type: 'charge.succeeded' },
    data: {
      object: {
        ...{ id: 'ch_1', object: 'charge', captured: true, amount: 100, currency: 'jpy' },
        ...{ payment_intent: 'pi_1', metadata: { order_id: orderId } },
      },
    },
  });
  const time = Math.floor(Date.now() / 1_000);
  const sign = createHmac('sha256', settings.STRIPE_WEBHOOK_SECRET ?? '');
  const signature = `t=${time},v1=${sign.update(`${time}.${event}`).digest('hex')}`;
  const told = await invoke<UrlResult>(
    'web',
    urlEvent(
      'POST',
      '/webhooks/payments/stripe',
      { ...secret, 'stripe-signature': signature },
      event,
    ),
  );
  expect([told.statusCode, textOf(told)]).toEqual([200, expect.any(String)]);
  const [queued] = aws.inputs('SendMessage');
  const body = String(queued?.MessageBody);
  expect(JSON.parse(body)).toMatchObject({ kind: 'payment_event', event: { orderId } });
  expect(await invoke('jobs', messages(body))).toEqual({ batchItemFailures: [] });
  // 片付けられなければ、列に残す。
  const newer = JSON.stringify({ kind: 'later_version', provider: 'stripe', event: {} });
  const stuck = await invoke<{ batchItemFailures: unknown[] }>('jobs', messages('{', newer));
  expect(stuck.batchItemFailures).toHaveLength(2);
  expect(records).toContain('[queue]');
  records = '';

  // 変わった印は、頼まれると DynamoDB に写る。
  const { db, close } = connect(databaseAt(url, name));
  await db
    .insert(schema.entitlementChanges)
    .values({ subject: 'player-1', at: new Date(), stopped: false });
  await close();
  const at = new Date().toISOString();
  const worked = await invoke('jobs', messages(JSON.stringify({ kind: 'marks', at })));
  expect(worked).toEqual({ batchItemFailures: [] });
  expect(aws.items.get('player-1')).toMatchObject({ stopped: { BOOL: false } });

  expect(records).toBe('');
  await expect(invoke('sweep', {})).rejects.toThrow('見回りでつまずいた仕事: recovery\n');
  // 振込の関数も同じ中身から動く。要るものがそろうまでは、何もしない。
  await expect(invoke('payout', {})).rejects.toThrow('STRIPE_PAYOUT_KEY: 入っていません');
}, 60_000);

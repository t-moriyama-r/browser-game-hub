/** AWS の部品(SQS、DynamoDB、15分だけ使える鍵)に差し替えたときの動き。契約はせず、手元の代わりで確かめる。 */
import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { SQSClient } from '@aws-sdk/client-sqs';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  dynamoMarks,
  dynamoStore,
  rdsPassword,
  retryFailedMessages,
  s3PictureArchive,
  s3PictureHolds,
  s3GuideFiles,
  s3Pictures,
  sqsQueue,
  workMessages,
  type SqsEvent,
} from '@game-api/aws';
import type { QueuedJob } from '@game-api/core';
import { ENTRIES_AT_ONCE, openBook } from '@game-api/payouts';
import { AWS_ENV, fakeAws } from './support/fake-aws.ts';

afterEach(() => vi.unstubAllEnvs());

const ACCOUNT = 'https://sqs.ap-northeast-1.amazonaws.com/123456789012';
const urls = { jobs: `${ACCOUNT}/jobs`, checks: `${ACCOUNT}/checks` };
const arn = (name: string) => `arn:aws:sqs:ap-northeast-1:123456789012:${name}`;
const now = () => new Date().toISOString();

const message = (id: string, job: QueuedJob | string, count = 1, queue = 'jobs') => ({
  ...{ messageId: id, receiptHandle: `handle-${id}`, eventSourceARN: arn(queue) },
  body: typeof job === 'string' ? job : JSON.stringify(job),
  attributes: { ApproximateReceiveCount: String(count) },
});

test('TC-113-01: 仕事を SQS に入れる。長くかかる確認は別の列に分け、待たせる長さは SQS の上限まで', async () => {
  const aws = await fakeAws();
  const queue = sqsQueue(urls, new SQSClient(aws.config));
  const at = now();
  await queue.send({ kind: 'mails', at });
  await queue.send({ kind: 'checks', at }, 60_001);
  await queue.send({ kind: 'mails', at }, 86_400_000);
  expect(aws.inputs('SendMessage')).toMatchObject([
    { QueueUrl: urls.jobs, MessageBody: JSON.stringify({ kind: 'mails', at }), DelaySeconds: 0 },
    { QueueUrl: urls.checks, DelaySeconds: 61 },
    { QueueUrl: urls.jobs, DelaySeconds: 900 },
  ]);
  await retryFailedMessages(arn('failed'), new SQSClient(aws.config));
  expect(aws.inputs('StartMessageMoveTask')).toEqual([{ SourceArn: arn('failed') }]);
});

test('TC-113-02: 入れられなければ、例外を投げる。通知を受けた側が、会社に送り直してもらえる', async () => {
  const client = new SQSClient({
    ...{ region: 'ap-northeast-1', endpoint: 'http://127.0.0.1:1', maxAttempts: 1 },
    credentials: { accessKeyId: 'example', secretAccessKey: 'example' },
  });
  await expect(sqsQueue(urls, client).send({ kind: 'mails', at: now() })).rejects.toThrow();
});

test('TC-113-03: つまずいたものだけを列に残し、次に渡すまでをだんだん長くする', async () => {
  const aws = await fakeAws();
  const paid = (id: string): QueuedJob => ({
    ...{ kind: 'payment_event', provider: id },
    event: { type: 'paid', orderId: id } as never,
  });
  const event: SqsEvent = {
    Records: [
      message('ok', paid('ok')),
      message('first', paid('bad')),
      message('fourth', paid('bad'), 4),
      message('long', paid('bad'), 8, 'checks'),
      message('last', paid('bad'), 10),
      message('broken', '{"secret'),
    ],
  };
  const errors: unknown[] = [];
  const done: string[] = [];
  const result = await workMessages(event, {
    ...{ urls, client: new SQSClient(aws.config), onError: (error) => errors.push(error) },
    run: (job) => {
      if ('provider' in job && job.provider === 'ok') return Promise.resolve(done.push('ok'));
      return Promise.reject(new Error('つまずいた'));
    },
  });
  expect(done).toEqual(['ok']);
  const failed = result.batchItemFailures.map(({ itemIdentifier }) => itemIdentifier);
  expect(failed.sort()).toEqual(['broken', 'first', 'fourth', 'last', 'long']);
  const waits = aws
    .inputs('ChangeMessageVisibility')
    .map((i) => [i.ReceiptHandle, i.QueueUrl, i.VisibilityTimeout]);
  expect(waits.sort()).toEqual([
    ['handle-broken', urls.jobs, 10],
    ['handle-first', urls.jobs, 10],
    ['handle-fourth', urls.jobs, 1_800],
    // もう試さない。すぐに返して、あきらめた分の列に移してもらう。
    ['handle-last', urls.jobs, 0],
    // 隠しておけるのは12時間まで。
    ['handle-long', urls.checks, 42_000],
  ]);
  // 読めなかった中身は、誤りの文に出さない。
  expect(errors.map(String).join()).not.toContain('secret');
});

test('TC-113-04: 同じ「見に行って」が何件届いても、1回だけ動かす。つまずけば、まとめた分をすべて残す', async () => {
  const aws = await fakeAws();
  const [early, late] = [new Date(Date.now() - 5_000).toISOString(), now()];
  const later = new Date(Date.now() + 3_600_000).toISOString();
  const Records = [
    message('a', { kind: 'mails', at: early }),
    message('b', { kind: 'mails', at: late }),
    message('c', { kind: 'marks', at: early }),
    // まだ時刻の来ていない頼みは、いまの分に混ぜない。混ぜると、その時刻に見に行かなくなる。
    message('d', { kind: 'mails', at: later }),
  ];
  const seen: QueuedJob[] = [];
  const result = await workMessages(
    { Records },
    {
      ...{ urls, client: new SQSClient(aws.config), onError: () => undefined },
      run: (job) => {
        seen.push(job);
        return job.kind === 'mails' && 'at' in job && job.at === late
          ? Promise.reject(new Error('つまずいた'))
          : Promise.resolve();
      },
    },
  );
  expect(seen).toEqual([
    { kind: 'mails', at: late },
    { kind: 'marks', at: early },
    { kind: 'mails', at: later },
  ]);
  expect(result.batchItemFailures.map(({ itemIdentifier }) => itemIdentifier)).toEqual(['a', 'b']);
});

test('TC-113-05: 印は新しいほうを残す。読みきれなかった分は読み直し、だめなら「印がない」とはしない', async () => {
  const aws = await fakeAws();
  const marks = dynamoMarks('marks', new DynamoDBClient(aws.config));
  const at = (ms: number) => new Date(1_800_000_000_000 + ms);
  await marks.put([
    { subject: 'player', at: at(5), stopped: false },
    { subject: 'game https://a.example.com', at: at(1), stopped: true },
  ]);
  // 写す順番が入れ替わった。
  await marks.put([{ subject: 'player', at: at(3), stopped: true }]);
  await marks.put([{ subject: 'game https://a.example.com', at: at(2), stopped: false }]);
  aws.state.unread = 2;
  const found = await marks.latest(['player', 'player', 'game https://a.example.com', 'none']);
  expect(found.sort((a, b) => a.subject.localeCompare(b.subject))).toEqual([
    { subject: 'game https://a.example.com', at: at(2), stopped: false },
    { subject: 'player', at: at(5), stopped: false },
  ]);
  expect(await marks.latest([])).toEqual([]);
  // 証明の期限より長く残してから、表の側で消す。
  expect(Number(aws.items.get('player')?.expires?.N)).toBe(1_800_000_000 + 400 * 86_400);

  const many = Array.from({ length: 230 }, (_, i) => ({
    subject: `p${i}`,
    at: at(i),
    stopped: false,
  }));
  await marks.put(many);
  expect(await marks.latest(many.map(({ subject }) => subject))).toHaveLength(230);

  aws.state.unread = 99;
  await expect(marks.latest(['player'])).rejects.toThrow('読みきれません');
});

test('TC-248-02: ゲームの印には、性能の番号も残る', async () => {
  const aws = await fakeAws();
  const marks = dynamoMarks('marks', new DynamoDBClient(aws.config));
  const game = { subject: 'game', at: new Date(1_800_000_000_000), stopped: false, data: 7 };
  await marks.put([game]);
  expect(await marks.latest(['game'])).toEqual([game]);
});

test('TC-113-06: データベースの鍵は、手元で署名して作り、15分で切れる', async () => {
  for (const [name, value] of Object.entries(AWS_ENV)) vi.stubEnv(name, value);
  const password = rdsPassword('postgres://app%2Dweb@db.example.com/hub?sslmode=verify-full');
  const token = new URL(`https://${await password()}`);
  expect(token.host).toBe('db.example.com:5432');
  expect(Object.fromEntries(token.searchParams)).toMatchObject({
    ...{ Action: 'connect', DBUser: 'app-web', 'X-Amz-Expires': '900' },
  });
});

test('TC-113-20: 返事をしない相手は、決めた長さであきらめて、例外を投げる', async () => {
  let asked = 0;
  const silent = createServer(() => (asked += 1)).listen(0, '127.0.0.1');
  await once(silent, 'listening');
  onTestFinished(() => {
    silent.closeAllConnections();
    silent.close();
  });
  for (const [name, value] of Object.entries(AWS_ENV)) vi.stubEnv(name, value);
  vi.stubEnv('AWS_ENDPOINT_URL', `http://127.0.0.1:${(silent.address() as AddressInfo).port}`);
  // 本番と同じ作り方の相手を使う。
  const from = performance.now();
  await expect(sqsQueue(urls).send({ kind: 'mails', at: now() })).rejects.toThrow();
  expect(asked).toBe(3);
  expect(performance.now() - from).toBeLessThan(20_000);
}, 30_000);

test('TC-161-38: 振込の控えは、まとめて書けたか、1つも書けなかったかのどちらかになり、続きのページまで読む', async () => {
  const aws = await fakeAws();
  const store = dynamoStore('book', new DynamoDBClient(aws.config));
  const book = openBook(store);
  expect(await book.stop.get()).toBeNull();
  const at = Date.UTC(2027, 0, 5);
  await book.stop.put({ at, why: ['合わない'], isTold: false });
  expect(await book.stop.get()).toEqual({ at, why: ['合わない'], isTold: false });

  const record = (i: number, developer: string) => ({
    ...{ paymentId: `pi_${i}`, order: `order-${i}`, developer, sale: 1_000, fee: 36, paidAt: at },
    ...{ returns: { txn: { kind: 'refund' as const, returnId: 're', amount: -1 } }, parts: {} },
  });
  await book.payment.put(Array.from({ length: 5 }, (_, i) => record(i, 'maker')));
  // 記録と、注文の番号と、引き落とした月の表と、返金のあった印が、一緒に残る。
  expect(aws.inputs('TransactWriteItems').at(-1)?.TransactItems).toHaveLength(20);
  await book.payment.put([record(9, 'other')]);
  expect(await book.payment.listReturned('maker')).toEqual([0, 1, 2, 3, 4].map((i) => `pi_${i}`));
  expect(await book.payment.idOf('order-3')).toBe('pi_3');
  expect(await book.payment.get('pi_3')).toEqual(record(3, 'maker'));
  // 1回に書ける数を超えても、1件の中身は分かれない。
  await book.payment.put(Array.from({ length: 40 }, (_, i) => record(100 + i, 'many')));
  expect(await book.payment.listReturned('many')).toHaveLength(40);
  expect(await book.payment.listPaid(new Date(at), new Date(at))).toHaveLength(46);

  // 「途中」の印、送り先、損は、離ればなれには残らない。
  const sent = {
    ...{ state: 'sending' as const, attempt: 1, amount: 1, previous: 0 },
    ...{
      account: 'acct',
      bankId: 'ba',
      at,
      before: [],
      loss: { unsigned: 0, all: 0 },
      transfers: {},
    },
    ...{ orders: 1, token: 't' },
  };
  const loss = { at, unsigned: 1, all: 2 };
  const payee = { account: 'acct', bankId: 'ba', mail: 'a@example.com', amount: 1 };
  await book.begin({ payoutId: 'p', developerId: 'maker' }, { sent, payee, loss });
  expect(aws.inputs('TransactWriteItems').at(-1)?.TransactItems).toHaveLength(3);
  expect(await book.sent.get('p')).toEqual(sent);
  expect(await book.payee.get('maker')).toEqual(payee);
  // 月をまたいでも、30日の分をすべて読む。
  const refund = { order: 'o', amount: 3, refunded: 0, askedAt: at, isSigned: false };
  await book.refund.put({ ...loss, ...refund }, { pi_o: { ...loss, ...refund } });
  expect(await book.asked.get()).toMatchObject({ pi_o: refund });
  // お金の動いた日に書き直した記録は、月をまたいでも1件に数える。
  const moved = { ...loss, ...refund, at: at + 20 * 86_400_000 };
  await book.refund.put(moved, {});
  expect(await book.refund.since(new Date(at - 1), new Date(moved.at))).toEqual([moved]);
  await book.refund.put({ ...loss, ...refund }, {});
  const since = new Date(Date.UTC(2026, 11, 20));
  expect(await book.loss.since(since, new Date(Date.UTC(2027, 0, 19)))).toEqual([loss]);
  expect(await book.refund.since(since, new Date(at))).toHaveLength(1);
  expect(await book.loss.since(new Date(at), new Date(at + 1))).toEqual([]);

  const many = Array.from({ length: ENTRIES_AT_ONCE + 1 }, (_, i): [string, string, number] => [
    ...(['many', `n${i}`] as const),
    i,
  ]);
  await expect(store.put(...many)).rejects.toThrow();
  expect(await store.list('many')).toEqual(new Map());
});

test('TC-233-02: 画面の写真を S3 に置き、残すと決めたら名前を変えて写す。だめなら例外を投げる', async () => {
  const asked: { line: string; headers: IncomingHttpHeaders; size: number }[] = [];
  let status = 200;
  const server = createServer((request, response) => {
    let size = 0;
    request.on('data', (part: Buffer) => void (size += part.byteLength));
    request.on('end', () => {
      asked.push({ line: `${request.method} ${request.url}`, headers: request.headers, size });
      const isCopy = 'x-amz-copy-source' in request.headers;
      response.writeHead(status, { 'content-type': 'application/xml' });
      response.end(isCopy ? '<CopyObjectResult><ETag>"a"</ETag></CopyObjectResult>' : '');
    });
  }).listen(0, '127.0.0.1');
  onTestFinished(() => void server.close());
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const client = new S3Client({
    ...{ region: 'ap-northeast-1', endpoint: `http://127.0.0.1:${port}`, maxAttempts: 1 },
    ...{ forcePathStyle: true, credentials: { accessKeyId: 'a', secretAccessKey: 'b' } },
  });
  const store = s3Pictures('pictures', client);
  await store.put('waiting/a.jpg', new Uint8Array(1_000));
  await store.keep('waiting/a.jpg', 'kept/a.jpg');
  expect(asked.map(({ line }) => line)).toEqual([
    expect.stringMatching(/^PUT \/pictures\/waiting\/a\.jpg\b/),
    expect.stringMatching(/^PUT \/pictures\/kept\/a\.jpg\b/),
  ]);
  expect(asked[0]?.headers).toMatchObject({ 'content-type': 'image/jpeg' });
  expect(asked[0]?.size).toBeGreaterThanOrEqual(1_000);
  expect(asked[1]?.headers).toMatchObject({
    ...{ 'x-amz-copy-source': 'pictures/waiting/a.jpg', 'x-amz-tagging-directive': 'REPLACE' },
  });
  // この札がないと、期限が来ても消えない。
  for (const { headers } of asked) expect(headers['x-amz-tagging']).toBe('expires=yes');
  status = 503;
  await expect(store.put('kept/b.jpg', new Uint8Array(1))).rejects.toThrow();
  await expect(store.keep('waiting/b.jpg', 'kept/b.jpg')).rejects.toThrow();
  expect(asked).toHaveLength(4);
});

test('TC-249-06: AI に渡す説明を、サーバーの答えと同じ種類と、控える長さで S3 に置く。だめなら例外を投げる', async () => {
  const asked: { line: string; headers: IncomingHttpHeaders; body: string }[] = [];
  let status = 200;
  const server = createServer((request, response) => {
    void (async () => {
      const body = Buffer.concat(await request.toArray()).toString();
      asked.push({ line: `${request.method} ${request.url}`, headers: request.headers, body });
      response.writeHead(status).end();
    })();
  }).listen(0, '127.0.0.1');
  onTestFinished(() => void server.close());
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const client = new S3Client({
    ...{ region: 'ap-northeast-1', endpoint: `http://127.0.0.1:${port}`, maxAttempts: 1 },
    ...{ forcePathStyle: true, credentials: { accessKeyId: 'a', secretAccessKey: 'b' } },
  });
  const files = s3GuideFiles('guides', client);
  await files.put('a.txt', '説明');
  await files.put('t/b.json', '{}');
  await files.remove('t/b.json');
  expect(asked.map(({ line }) => line.replace(/[?].*/, ''))).toEqual([
    'PUT /guides/ai/a.txt',
    'PUT /guides/ai/t/b.json',
    'DELETE /guides/ai/t/b.json',
  ]);
  const cache = { 'cache-control': 'public, max-age=60, stale-if-error=0' };
  expect(asked[0]?.headers).toMatchObject({
    ...{ 'content-type': 'text/plain; charset=utf-8', ...cache },
  });
  expect(asked[0]?.body).toContain('説明');
  expect(asked[1]?.headers).toMatchObject({ 'content-type': 'application/json', ...cache });
  status = 503;
  await expect(files.put('a.txt', '')).rejects.toThrow();
  await expect(files.remove('a.txt')).rejects.toThrow();
});

test('TC-234-06: 残した写真を S3 から読み、消す。消えたものは、ないと答える', async () => {
  const asked: string[] = [];
  let status = 200;
  const server = createServer((request, response) => {
    asked.push(`${request.method} ${request.url?.split('?')[0]}`);
    request.resume().on('end', () => {
      response.writeHead(status);
      response.end(request.method === 'GET' && status === 200 ? 'jpeg' : '');
    });
  }).listen(0, '127.0.0.1');
  onTestFinished(() => void server.close());
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const client = new S3Client({
    ...{ region: 'ap-northeast-1', endpoint: `http://127.0.0.1:${port}`, maxAttempts: 1 },
    ...{ forcePathStyle: true, credentials: { accessKeyId: 'a', secretAccessKey: 'b' } },
  });
  const archive = s3PictureArchive('pictures', client);
  expect(Buffer.from((await archive.get('kept/a.jpg')) ?? []).toString()).toBe('jpeg');
  await archive.remove('kept/a.jpg');
  expect(asked).toEqual(['GET /pictures/kept/a.jpg', 'DELETE /pictures/kept/a.jpg']);
  for (status of [403, 404]) expect(await archive.get('kept/a.jpg')).toBeNull();
  for (status of [403, 503]) await expect(archive.remove('kept/a.jpg')).rejects.toThrow();
  await expect(archive.get('kept/a.jpg')).rejects.toThrow();
});

test('TC-235-06: 残した写真から、期限で消す札を外し、あとで付け直す。だめなら例外を投げる', async () => {
  const asked: string[] = [];
  let status = 200;
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (part: Buffer) => void (body += part.toString()));
    request.on('end', () => {
      const tags = [...body.matchAll(/<Key>(\w+)<\/Key><Value>(\w+)</g)].map(
        ([, key, value]) => `${key}=${value}`,
      );
      asked.push(`${request.method} ${request.url} ${tags.join()}`);
      response.writeHead(status).end();
    });
  }).listen(0, '127.0.0.1');
  onTestFinished(() => void server.close());
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const client = new S3Client({
    ...{ region: 'ap-northeast-1', endpoint: `http://127.0.0.1:${port}`, maxAttempts: 1 },
    ...{ forcePathStyle: true, credentials: { accessKeyId: 'a', secretAccessKey: 'b' } },
  });
  const { hold } = s3PictureHolds('pictures', client);
  await hold('kept/a.jpg', true);
  await hold('kept/a.jpg', false);
  expect(asked).toEqual([
    'PUT /pictures/kept/a.jpg?tagging= ',
    'PUT /pictures/kept/a.jpg?tagging= expires=yes',
  ]);
  for (status of [403, 503]) await expect(hold('kept/a.jpg', true)).rejects.toThrow();
});

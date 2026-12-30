/** AWS の部品(SQS、DynamoDB、15分だけ使える鍵)に差し替えたときの動き。契約はせず、手元の代わりで確かめる。 */
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SQSClient } from '@aws-sdk/client-sqs';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  dynamoMarks,
  rdsPassword,
  retryFailedMessages,
  sqsQueue,
  workMessages,
  type SqsEvent,
} from '@game-api/aws';
import type { QueuedJob } from '@game-api/core';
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

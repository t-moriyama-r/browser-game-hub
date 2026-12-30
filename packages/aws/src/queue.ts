import {
  ChangeMessageVisibilityCommand,
  SendMessageCommand,
  StartMessageMoveTaskCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { retrySeconds, type JobQueue, type QueuedJob } from '@game-api/core';
import { sqs } from './client.ts';

export interface QueueUrls {
  /** 決済会社からの通知と、すぐに終わる仕事。 */
  jobs: string;
  /** 品の確認。1件に何分もかかるので、列を分ける。 */
  checks: string;
}

/** SQS が渡すのを遅らせられる、いちばん長い時間。 */
const MAX_DELAY = 900;
/** SQS が隠しておけるのは、受け取ってから12時間まで。受け取ってから今までの分を引いておく。 */
const MAX_HIDDEN = 42_000;

/** 仕事の列に SQS を使う。900秒より先の分は、早めに渡されたときに、core.runJob が残りを頼み直す。 */
export const sqsQueue = (urls: QueueUrls, client: SQSClient = sqs()): JobQueue => ({
  async send(job, delayMs = 0) {
    await client.send(
      new SendMessageCommand({
        ...{ QueueUrl: job.kind === 'checks' ? urls.checks : urls.jobs },
        MessageBody: JSON.stringify(job),
        DelaySeconds: Math.min(Math.ceil(delayMs / 1_000), MAX_DELAY),
      }),
    );
  },
});

/** SQS から Lambda に届く形のうち、使う所。 */
export interface SqsEvent {
  Records: {
    messageId: string;
    receiptHandle: string;
    body: string;
    attributes: { ApproximateReceiveCount: string };
    eventSourceARN: string;
  }[];
}
type Message = SqsEvent['Records'][number];

/**
 * 届いた仕事を片付ける。つまずいたものだけを返し、残りは SQS が列から消す。
 * つまずいたものは、間をだんだん空けてやり直す。使い切ったら、すぐに SQS へ返し、あきらめた分の列へ移してもらう。
 */
export async function workMessages(
  { Records }: SqsEvent,
  {
    urls,
    run,
    onError,
    client = sqs(),
  }: {
    urls: QueueUrls;
    run: (job: QueuedJob) => Promise<unknown>;
    onError: (error: unknown) => void;
    client?: SQSClient;
  },
): Promise<{ batchItemFailures: { itemIdentifier: string }[] }> {
  const failed: Message[] = [];
  const retryLater = async (message: Message) => {
    failed.push(message);
    const { receiptHandle, eventSourceARN, attributes } = message;
    const wait = retrySeconds(Number(attributes.ApproximateReceiveCount)) ?? 0;
    const name = eventSourceARN.split(':').at(-1);
    await client.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: [urls.jobs, urls.checks].find((url) => url.split('/').at(-1) === name),
        ReceiptHandle: receiptHandle,
        VisibilityTimeout: Math.min(wait, MAX_HIDDEN),
      }),
    );
  };
  await Promise.all(
    together(Records).map(async ({ messages, job }) => {
      try {
        if (!job) throw new Error('列に、読めない仕事があります');
        await run(job);
      } catch (error) {
        onError(error);
        // 間を空けられなくても、列に決めてある時間がたてば、もう一度渡される。
        await Promise.all(messages.map((message) => retryLater(message).catch(onError)));
      }
    }),
  );
  return { batchItemFailures: failed.map(({ messageId }) => ({ itemIdentifier: messageId })) };
}

/** 一緒に届いた「見に行って」のうち、同じ仕事で、もう時刻の来ているものは、1回にまとめる。時刻は、いちばん遅いものに合わせる。 */
function together(messages: Message[]): { messages: Message[]; job: QueuedJob | null }[] {
  const now = Date.now();
  const groups = new Map<string, { messages: Message[]; job: QueuedJob | null }>();
  for (const message of messages) {
    const job = read(message.body);
    const isDue = job && 'at' in job && Date.parse(job.at) <= now;
    const key = isDue ? job.kind : message.messageId;
    const group = groups.get(key);
    if (!group) groups.set(key, { messages: [message], job });
    else {
      group.messages.push(message);
      if (group.job && 'at' in group.job && job && 'at' in job && job.at > group.job.at)
        group.job = job;
    }
  }
  return [...groups.values()];
}

/** 読めなければ null。中身には会員の値が入りうるので、もとの誤りは使わない。 */
function read(body: string): QueuedJob | null {
  try {
    return JSON.parse(body) as QueuedJob;
  } catch {
    return null;
  }
}

/** あきらめた分の列にあるものを、もとの列へ戻し始める。戻し終わるのは待たない。 */
export async function retryFailedMessages(failedQueueArn: string, client: SQSClient = sqs()) {
  await client.send(new StartMessageMoveTaskCommand({ SourceArn: failedQueueArn }));
}

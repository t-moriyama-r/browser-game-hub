import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { onTestFinished } from 'vitest';

type Fields = Record<string, unknown>;
type Item = Record<string, { S?: string; N?: string; BOOL?: boolean }>;

/** 見本の鍵。本物の AWS では使えない。 */
export const AWS_ENV = {
  ...{ AWS_REGION: 'ap-northeast-1', AWS_ACCESS_KEY_ID: 'example' },
  ...{ AWS_SECRET_ACCESS_KEY: 'example', AWS_SESSION_TOKEN: 'example-session' },
};

/**
 * SQS と DynamoDB の代わり。SDK が送る依頼をそのまま受けるので、契約しなくても、依頼の形まで確かめられる。
 * 列に入ったものは控えるだけで、時間がたっても渡さない。
 */
export async function fakeAws(atEnd: (stop: () => void) => void = onTestFinished) {
  const calls: { action: string; input: Fields }[] = [];
  const items = new Map<string, Item>();
  /** 次の何回かだけ、読みきれなかったと答える。 */
  const state = { unread: 0 };
  const answers: Record<string, (input: Fields) => Fields | { status: number; type: string }> = {
    SendMessage: ({ MessageBody }) => ({
      MessageId: 'm',
      MD5OfMessageBody: createHash('md5').update(String(MessageBody)).digest('hex'),
    }),
    ChangeMessageVisibility: () => ({}),
    StartMessageMoveTask: () => ({ TaskHandle: 'task' }),
    PutItem: (input) => {
      const { Item: item, ExpressionAttributeValues: values } = input as {
        Item: Item;
        ExpressionAttributeValues: Item;
      };
      const key = item.subject?.S ?? '';
      const old = items.get(key);
      if (input.ConditionExpression !== 'attribute_not_exists(#at) OR #at <= :at')
        throw new Error('知らない条件です');
      if (old && Number(old.at?.N) > Number(values[':at']?.N))
        return { status: 400, type: 'ConditionalCheckFailedException' };
      items.set(key, item);
      return {};
    },
    BatchGetItem: ({ RequestItems }) => {
      const asked = Object.entries(
        RequestItems as Record<string, { Keys: Item[]; ConsistentRead?: boolean }>,
      );
      const [[table, { Keys: keys, ConsistentRead: strong }] = ['', { Keys: [] }]] = asked;
      const names = keys.map(({ subject }) => subject?.S ?? '');
      if (names.length > 100 || new Set(names).size < names.length)
        return { status: 400, type: 'ValidationException' };
      if (!strong) throw new Error('古い印を読むかもしれない読み方です');
      const isShort = state.unread > 0;
      if (isShort) state.unread -= 1;
      const read = isShort ? names.slice(1) : names;
      return {
        Responses: { [table]: read.flatMap((name) => items.get(name) ?? []) },
        UnprocessedKeys: isShort
          ? { [table]: { Keys: keys.slice(0, 1), ConsistentRead: strong } }
          : {},
      };
    },
  };
  const server = createServer((request, response) => {
    void (async () => {
      let body = '';
      for await (const chunk of request) body += String(chunk);
      const action = String(request.headers['x-amz-target']).split('.').at(-1) ?? '';
      const input = JSON.parse(body) as Fields;
      calls.push({ action, input });
      const answer = answers[action]?.(input) ?? { status: 400, type: 'UnknownOperation' };
      const type = 'type' in answer ? { __type: answer.type, message: answer.type } : null;
      response.writeHead('status' in answer ? Number(answer.status) : 200, {
        'content-type': String(request.headers['content-type']),
      });
      response.end(JSON.stringify(type ?? answer));
    })().catch((error: unknown) => {
      response.writeHead(500).end(String(error));
    });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  atEnd(() => {
    server.closeAllConnections();
    server.close();
  });
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    endpoint,
    calls,
    items,
    state,
    /** この種類の依頼の中身だけ。 */
    inputs: (action: string) => calls.filter((c) => c.action === action).map((c) => c.input),
    config: {
      ...{ endpoint, region: 'ap-northeast-1' },
      credentials: { accessKeyId: 'example', secretAccessKey: 'example' },
    },
  };
}

import { setTimeout as sleep } from 'node:timers/promises';
import {
  BatchGetItemCommand,
  ConditionalCheckFailedException,
  PutItemCommand,
  type AttributeValue,
  type BatchGetItemCommandInput,
  type BatchGetItemCommandOutput,
  type DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import type { ChangeMarks, Mark } from '@game-api/core';
import { dynamo } from './client.ts';

const KEEP_SECONDS = 400 * 24 * 60 * 60;
/** 1回に読める数の上限。DynamoDB の決まり。 */
const READ_AT_ONCE = 100;
const WRITE_AT_ONCE = 25;
/** 混んでいて返ってこなかった分を、読み直す回数。 */
const READ_TRIES = 5;

/**
 * 持ち物が変わった印を、DynamoDB の表に置く。鍵は subject。
 * 表の側で expires を期限にすると、証明の期限を過ぎた印が消える。
 */
export function dynamoMarks(table: string, client: DynamoDBClient = dynamo()): ChangeMarks {
  const put = async ({ subject, at, stopped, data }: Mark): Promise<void> => {
    const time = at.getTime();
    try {
      await client.send(
        new PutItemCommand({
          TableName: table,
          Item: {
            ...{ subject: { S: subject }, at: { N: String(time) }, stopped: { BOOL: stopped } },
            ...(data !== undefined && { data: { N: String(data) } }),
            expires: { N: String(Math.floor(time / 1_000) + KEEP_SECONDS) },
          },
          // 写す順番が入れ替わっても、新しい印を古い印で消さない。at は DynamoDB の言葉なので、別の名前で書く。
          ConditionExpression: 'attribute_not_exists(#at) OR #at <= :at',
          ExpressionAttributeNames: { '#at': 'at' },
          ExpressionAttributeValues: { ':at': { N: String(time) } },
        }),
      );
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
    }
  };

  const read = async (subjects: string[]): Promise<Mark[]> => {
    const found: Mark[] = [];
    // 古い印を読むと、返金した品の証明を延ばしてしまう。書いた直後でも、最後の印を読む。
    let asked: BatchGetItemCommandInput['RequestItems'] = {
      [table]: {
        Keys: subjects.map((subject) => ({ subject: { S: subject } })),
        ConsistentRead: true,
      },
    };
    for (let tries = 1; ; tries += 1) {
      const { Responses, UnprocessedKeys }: BatchGetItemCommandOutput = await client.send(
        new BatchGetItemCommand({ RequestItems: asked }),
      );
      found.push(...(Responses?.[table] ?? []).map(markFrom));
      if (!UnprocessedKeys?.[table]?.Keys?.length) return found;
      // 読めなかった分を「印がない」とみなすと、証明を延ばしてしまう。
      if (tries === READ_TRIES) throw new Error('DynamoDB の印を読みきれませんでした');
      asked = UnprocessedKeys;
      await sleep(50 * 2 ** tries * (0.5 + Math.random() / 2));
    }
  };

  return {
    async put(marks) {
      for (const some of chunks(marks, WRITE_AT_ONCE)) await Promise.all(some.map(put));
    },
    async latest(subjects) {
      const parts = chunks([...new Set(subjects)], READ_AT_ONCE);
      return (await Promise.all(parts.map(read))).flat();
    },
  };
}

function markFrom({ subject, at, stopped, data }: Record<string, AttributeValue>): Mark {
  if (!subject?.S || !at?.N || stopped?.BOOL === undefined)
    throw new Error('DynamoDB の印の形が違います');
  return {
    ...{ subject: subject.S, at: new Date(Number(at.N)), stopped: stopped.BOOL },
    ...(data?.N !== undefined && { data: Number(data.N) }),
  };
}

const chunks = <T>(list: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, i) =>
    list.slice(i * size, (i + 1) * size),
  );

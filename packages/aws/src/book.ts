import {
  GetItemCommand,
  QueryCommand,
  TransactWriteItemsCommand,
  type AttributeValue,
  type DynamoDBClient,
  type QueryCommandOutput,
} from '@aws-sdk/client-dynamodb';
import type { BookStore } from '@game-api/payouts';
import { dynamo } from './client.ts';

const valueOf = (item: Record<string, AttributeValue> | undefined): unknown => {
  if (!item) return null;
  if (item.value?.S === undefined) throw new Error('DynamoDB の控えの形が違います');
  return JSON.parse(item.value.S);
};

/** 振込の控えを、専用の DynamoDB の表に置く。鍵は group と id。いつも、最後に書いた中身を読む。 */
export function dynamoStore(table: string, client: DynamoDBClient = dynamo()): BookStore {
  const common = { TableName: table, ConsistentRead: true };
  return {
    get: async (group, id) => {
      const Key = { group: { S: group }, id: { S: id } };
      return valueOf((await client.send(new GetItemCommand({ ...common, Key }))).Item);
    },
    list: async (group) => {
      const found = new Map<string, unknown>();
      let from: Record<string, AttributeValue> | undefined;
      do {
        const page: QueryCommandOutput = await client.send(
          new QueryCommand({
            ...common,
            // group は DynamoDB の言葉なので、別の名前で書く。
            KeyConditionExpression: '#group = :group',
            ExpressionAttributeNames: { '#group': 'group' },
            ExpressionAttributeValues: { ':group': { S: group } },
            ...(from ? { ExclusiveStartKey: from } : {}),
          }),
        );
        for (const item of page.Items ?? []) found.set(item.id?.S ?? '', valueOf(item));
        from = page.LastEvaluatedKey;
      } while (from);
      return found;
    },
    put: async (...entries) => {
      const TransactItems = entries.map(([group, id, value]) => {
        const Item = { group: { S: group }, id: { S: id }, value: { S: JSON.stringify(value) } };
        return { Put: { TableName: table, Item } };
      });
      await client.send(new TransactWriteItemsCommand({ TransactItems }));
    },
  };
}

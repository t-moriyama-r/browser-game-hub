import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { LambdaMicrovmsClient } from '@aws-sdk/client-lambda-microvms';
import { SQSClient } from '@aws-sdk/client-sqs';

/** 返事が来ないとき、いつまでも待たない。長さを決めないと、止められるまで Lambda の費用がかかり続ける。 */
const options = {
  maxAttempts: 3,
  // throwOnRequestTimeout を付けないと、過ぎても記録に書くだけで、待ち続ける。
  requestHandler: { connectionTimeout: 2_000, requestTimeout: 5_000, throwOnRequestTimeout: true },
};
const once = <T>(make: () => T) => {
  let made: T | undefined;
  return () => (made ??= make());
};

/** 地域と鍵は、AWS が環境変数で渡すものを使う。つなぎっぱなしの線を使い回せるように、1つだけ作る。 */
// 列の URL は送り先に使わない。設定を書き間違えたときに、よその機械へ送らないようにする。
export const sqs = once(() => new SQSClient({ ...options, useQueueUrlAsEndpoint: false }));
export const dynamo = once(() => new DynamoDBClient(options));
export const microvms = once(() => new LambdaMicrovmsClient(options));

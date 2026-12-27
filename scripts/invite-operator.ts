/**
 * 運営の人を1人招く。出てきた住所は、1時間のうちに1回だけ使える。
 * 使い方: DATABASE_URL=… SERVICE_ORIGIN=https://… node scripts/invite-operator.ts 名前
 */
import { createOperatorAuth } from '@game-api/auth/operators';
import { connect } from '@game-api/db';
import { SERVICE_NAME } from '@game-api/sdk/service';

const name = process.argv[2]?.trim();
const { DATABASE_URL, SERVICE_ORIGIN } = process.env;
if (!name || !DATABASE_URL || !SERVICE_ORIGIN) {
  throw new Error('DATABASE_URL と SERVICE_ORIGIN を指定して、名前を1つ渡してください');
}
const { db, close } = connect(DATABASE_URL);
const auth = createOperatorAuth({ db, serviceOrigin: SERVICE_ORIGIN, serviceName: SERVICE_NAME });
console.log(`${SERVICE_ORIGIN}/ops#/invite/${await auth.invite({ name })}`);
await close();

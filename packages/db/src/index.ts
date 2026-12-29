import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import * as schema from './schema.ts';

export * as schema from './schema.ts';
export type {
  AuditAction,
  BrokenItem,
  CheckCause,
  CheckEvidence,
  MailLetter,
  OperatorAlert,
  ProductDefinition,
} from './schema.ts';
export { recordConsent } from './consents.ts';
export { withoutValues } from './errors.ts';
export { deleteExpiredLimits, takeLimit, type Limit } from './limits.ts';

export type Database = NodePgDatabase<typeof schema>;
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

export interface Connection {
  db: Database;
  close: () => Promise<void>;
  /**
   * データベースが起きているか。眠っていれば起こし、withinMs だけ待つ。
   * 間に合わなくても起こし続けるので、少しあとで、もう一度聞けばよい。
   */
  isAwake: (withinMs: number) => Promise<boolean>;
}

export interface ConnectOptions {
  /** つながるのを待つ長さ(秒)。長く眠ったデータベースは、起きるまで30秒を超える。 */
  waitSeconds?: number;
  /** 使い終わった接続を切るまで(秒)。つないだままだと、データベースが眠れない。 */
  idleSeconds?: number;
}

/** 答えが返ってから、これだけの間は、起きているとみなす。眠るまでの時間(短くて5分)より、短くしておく。 */
const AWAKE_MS = 60_000;

/**
 * 接続が切れるのは、データベースの入れ替えなどで普通に起きる。ここで受けないと、プロセスごと落ちる。
 * 使っていた処理には、次の問い合わせの失敗として伝わる。誤りには接続の中身が付いているので、番号だけを出す。
 */
const reportLost = (error: Error & { code?: string }) => {
  console.error(`データベースの接続が切れました: ${error.code ?? error.name}`);
};

export function connect(
  databaseUrl: string,
  { waitSeconds = 40, idleSeconds = 10 }: ConnectOptions = {},
): Connection {
  // 接続が空くのを、いつまでも待たない。待ち合いが起きても、失敗して元に戻る。
  const pool = new Pool({
    connectionString: databaseUrl,
    ...{ connectionTimeoutMillis: waitSeconds * 1_000, idleTimeoutMillis: idleSeconds * 1_000 },
  });
  // 空いている間に切れた分は pool に、使っている間に切れた分は client に届く。
  pool.on('error', () => undefined);
  pool.on('connect', (client) => client.on('error', reportLost));
  /** つながっている接続。1つでもあれば、データベースは眠れない。混んで空きがないだけのときに、眠っていると取り違えない。 */
  const open = new Set<unknown>();
  pool.on('connect', (client) => open.add(client));
  pool.on('remove', (client) => open.delete(client));
  let answeredAt = -Infinity;
  let asking: Promise<boolean> | null = null;
  /** 同時に何人来ても、起こすのは1つの接続だけにする。 */
  const ask = () =>
    (asking ??= pool
      .query('select 1')
      .then(() => {
        answeredAt = performance.now();
        return true;
      })
      .catch((error: Error) => {
        reportLost(error);
        return false;
      })
      .finally(() => (asking = null)));
  return {
    isAwake: async (withinMs) => {
      if (open.size > 0 || performance.now() - answeredAt < AWAKE_MS) return true;
      return Promise.race([ask(), sleep(withinMs, false, { ref: false })]);
    },
    db: drizzle(pool, { schema, casing: 'snake_case' }),
    close: () => pool.end(),
  };
}

export async function migrateDatabase(db: Database): Promise<void> {
  await migrate(db, { migrationsFolder: fileURLToPath(new URL('../migrations', import.meta.url)) });
}

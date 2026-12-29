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
}

/**
 * 接続が切れるのは、データベースの入れ替えなどで普通に起きる。ここで受けないと、プロセスごと落ちる。
 * 使っていた処理には、次の問い合わせの失敗として伝わる。誤りには接続の中身が付いているので、番号だけを出す。
 */
const reportLost = (error: Error & { code?: string }) => {
  console.error(`データベースの接続が切れました: ${error.code ?? error.name}`);
};

export function connect(databaseUrl: string): Connection {
  // 接続が空くのを、いつまでも待たない。待ち合いが起きても、失敗して元に戻る。
  const pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000 });
  // 空いている間に切れた分は pool に、使っている間に切れた分は client に届く。
  pool.on('error', () => undefined);
  pool.on('connect', (client) => client.on('error', reportLost));
  return {
    db: drizzle(pool, { schema, casing: 'snake_case' }),
    close: () => pool.end(),
  };
}

export async function migrateDatabase(db: Database): Promise<void> {
  await migrate(db, { migrationsFolder: fileURLToPath(new URL('../migrations', import.meta.url)) });
}

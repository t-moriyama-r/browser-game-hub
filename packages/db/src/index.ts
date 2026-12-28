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
export { withoutValues } from './errors.ts';
export { deleteExpiredLimits, takeLimit, type Limit } from './limits.ts';

export type Database = NodePgDatabase<typeof schema>;
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

export interface Connection {
  db: Database;
  close: () => Promise<void>;
}

export function connect(databaseUrl: string): Connection {
  // 接続が空くのを、いつまでも待たない。待ち合いが起きても、失敗して元に戻る。
  const pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000 });
  return {
    db: drizzle(pool, { schema, casing: 'snake_case' }),
    close: () => pool.end(),
  };
}

export async function migrateDatabase(db: Database): Promise<void> {
  await migrate(db, { migrationsFolder: fileURLToPath(new URL('../migrations', import.meta.url)) });
}

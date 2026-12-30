import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { TestProject } from 'vitest/node';
import { connect, migrateDatabase, prepareServerRole } from '@game-api/db';
import { startPostgres } from '../../scripts/postgres.ts';
import { databaseAt, execute, SERVER_ROLE, type TestPostgres } from './database.ts';

declare module 'vitest' {
  interface ProvidedContext {
    postgres: TestPostgres;
  }
}

/** 表を作り終えたひな型を1つ用意する。テストのファイルは、それぞれこの写しを使う。 */
export default async function setup(project: TestProject) {
  const { url, stop } = await startPostgres();
  const template = `test_${randomUUID().replaceAll('-', '')}`;
  await execute(url, `CREATE DATABASE ${template}`);
  const { db, close } = connect(databaseAt(url, template));
  await migrateDatabase(db);
  // 本番と同じに、権限を絞った利用者としてテストを流す。要る権限が抜けていれば、ここで気づく。
  await db.execute(
    sql`do $$ begin create role ${sql.identifier(SERVER_ROLE)} login;
        exception when duplicate_object or unique_violation then null; end $$`,
  );
  await prepareServerRole(db, { role: SERVER_ROLE });
  await close();
  project.provide('postgres', { url, template });
  return async () => {
    const { rows } = await execute(
      url,
      `SELECT datname FROM pg_database WHERE starts_with(datname, '${template}')`,
    );
    for (const { datname } of rows as { datname: string }[]) {
      await execute(url, `DROP DATABASE ${datname} WITH (FORCE)`);
    }
    stop();
  };
}

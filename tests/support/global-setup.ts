import { randomUUID } from 'node:crypto';
import type { TestProject } from 'vitest/node';
import { connect, migrateDatabase } from '@game-api/db';
import { startPostgres } from '../../scripts/postgres.ts';
import { databaseAt, execute, type TestPostgres } from './database.ts';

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

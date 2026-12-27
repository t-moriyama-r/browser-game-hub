import type { TestProject } from 'vitest/node';
import { connect, migrateDatabase } from '@game-api/db';
import { startPostgres } from '../../scripts/postgres.ts';

declare module 'vitest' {
  interface ProvidedContext {
    databaseUrl: string;
  }
}

export default async function setup(project: TestProject) {
  const postgres = await startPostgres();
  const { db, close } = connect(postgres.url);
  await migrateDatabase(db);
  await close();
  project.provide('databaseUrl', postgres.url);
  return () => postgres.stop();
}

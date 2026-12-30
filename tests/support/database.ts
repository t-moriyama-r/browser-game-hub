import { randomUUID } from 'node:crypto';
import { connect } from '@game-api/db';

export interface TestPostgres {
  url: string;
  /** 表を作り終えたデータベースの名前。 */
  template: string;
}

/** サーバーがふだん使う利用者。 */
export const SERVER_ROLE = 'test_server';

export function databaseAt(url: string, name: string): string {
  const at = new URL(url);
  at.pathname = `/${name}`;
  return at.href;
}

export async function execute(url: string, statement: string) {
  const { db, close } = connect(url);
  try {
    return await db.execute(statement);
  } finally {
    await close();
  }
}

let created: Promise<string> | undefined;

/** 表の持ち主としてつなぐ。守る仕組みそのものを試すときと、ふつうは起きないデータを作るときに使う。 */
export const ownerDatabase = (postgres: TestPostgres) => (created ??= create(postgres));

/**
 * このテストのファイルだけが使うデータベース。
 * 時計を進めるテストや月末の精算は、ほかの人の行にも触れる。1つを分け合うと、並んで動くテストがときどき失敗する。
 */
export async function testDatabase(postgres: TestPostgres): Promise<string> {
  const at = new URL(await ownerDatabase(postgres));
  at.username = SERVER_ROLE;
  at.password = '';
  return at.href;
}

async function create({ url, template }: TestPostgres): Promise<string> {
  const name = `${template}_${randomUUID().slice(0, 8)}`;
  await execute(url, `CREATE DATABASE ${name} TEMPLATE ${template}`);
  return databaseAt(url, name);
}

import { DatabaseError } from 'pg';
import type { Database, Transaction } from './index.ts';

/** ほかの処理と待ち合って、データベースに止められた。何も書かれていないので、やり直してよい。 */
export function isDeadlock(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  return cause instanceof DatabaseError && cause.code === '40P01';
}

/** 待ち合って止められたら、はじめからやり直す。work は、データベースのほかには何も変えないこと。 */
export async function retryDeadlock<T>(
  db: Database,
  work: (tx: Transaction) => Promise<T>,
): Promise<T> {
  for (let left = 2; ; left -= 1) {
    try {
      return await db.transaction(work);
    } catch (error) {
      if (left === 0 || !isDeadlock(error)) throw error;
    }
  }
}

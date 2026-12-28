import type { ErrorCode } from '@game-api/contracts';

/** 呼び出し側に伝えてよい失敗。これ以外の例外は、API では 500 にして中身を出さない。 */
export class ServiceError extends Error {
  override readonly name = 'ServiceError';
  readonly code: ErrorCode;
  readonly details: unknown;
  /** 元の失敗。呼び出し側には出さず、サーバーの記録にだけ残す。 */
  readonly causes: unknown[];

  constructor(code: ErrorCode, message: string, details?: unknown, causes: unknown[] = []) {
    super(message);
    this.code = code;
    this.details = details;
    this.causes = causes;
  }
}

export const notFound = (what: string) => new ServiceError('not_found', `${what}が見つかりません`);

/** RETURNING や必ずある行の取り出しに使う。無ければこちらの不具合。 */
export function one<T>(rows: T[]): T {
  const [row] = rows;
  if (row === undefined) throw new Error('expected at least one row');
  return row;
}

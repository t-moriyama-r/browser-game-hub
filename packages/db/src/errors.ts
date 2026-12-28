import { DrizzleQueryError } from 'drizzle-orm/errors';
import { DatabaseError } from 'pg';

const UNREADABLE = 'データベースの処理に失敗しました';

/**
 * データベースの誤りから、保存や検索に使った値を外す。記録に出す前に、必ずここを通す。
 * 誤りの文には、SQL に渡した値(メールアドレスや生年月日)がそのまま入っている。
 * 残すのは、SQL の種類、誤りの番号、表と決まりの名前、呼び出した場所だけ。
 */
export function withoutValues(error: unknown): unknown {
  // 部品が、誤りの文だけを記録に出すことがある。
  if (typeof error === 'string') return error.replace(/Failed query:[^]*/, UNREADABLE);
  let query: string | undefined;
  let cause: DatabaseError | undefined;
  let code: string | undefined;
  let isFromDatabase = false;
  const seen = new Set<unknown>();
  for (let at = error; at instanceof Error && !seen.has(at); at = at.cause) {
    seen.add(at);
    if (at instanceof DrizzleQueryError) {
      isFromDatabase = true;
      query ??= /^\s*(\w+)/.exec(at.query)?.[1];
    }
    if (at instanceof DatabaseError) {
      isFromDatabase = true;
      cause = at;
    }
    // 接続の誤りは、番号だけを持つ。
    if ('code' in at && typeof at.code === 'string') code = at.code;
  }
  if (!isFromDatabase) return error;
  const parts = [query, code, cause?.table, cause?.constraint].filter(Boolean).join(' ');
  const safe = new Error(`${UNREADABLE}: ${parts}`);
  safe.name = 'DatabaseFailure';
  const places = [...seen]
    .flatMap((at) => (at as Error).stack?.match(/^ {4}at .+$/gm) ?? [])
    .filter((line, i, all) => all.indexOf(line) === i);
  safe.stack = [`${safe.name}: ${safe.message}`, ...places].join('\n');
  return safe;
}

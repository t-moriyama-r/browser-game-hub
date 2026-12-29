import { DrizzleQueryError } from 'drizzle-orm/errors';
import { DatabaseError } from 'pg';

const UNREADABLE = 'データベースの処理に失敗しました';

/**
 * データベースの誤りから、保存や検索に使った値を外す。記録に出す前に、必ずここを通す。
 * 誤りの文には、SQL に渡した値(メールアドレスや生年月日)がそのまま入っている。
 * 残すのは、SQL の種類、誤りの番号、表と列と決まりの名前、呼び出した場所だけ。
 */
export const withoutValues = (error: unknown): unknown => clean(error, new Set());

/** within は、いま中を見ている誤り。輪になっていたら、そこで止める。 */
function clean(error: unknown, within: Set<unknown>): unknown {
  if (within.has(error)) return '(くり返し)';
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
  if (!isFromDatabase) {
    // まとめた誤りの1つずつにも、値が入っていることがある。
    if (![...seen].some((at) => at instanceof AggregateError)) return error;
    const { name, message, stack, cause: inner } = error as Error;
    const inside = new Set([...within, error]);
    const safe =
      error instanceof AggregateError
        ? new AggregateError(
            error.errors.map((one) => clean(one, inside)),
            message,
          )
        : new Error(message);
    if (inner !== undefined) safe.cause = clean(inner, inside);
    return Object.assign(safe, { name, stack });
  }
  const parts = [query, code, cause?.table, cause?.column, cause?.constraint]
    .filter(Boolean)
    .join(' ');
  const safe = new Error(`${UNREADABLE}: ${parts}`);
  safe.name = 'DatabaseFailure';
  const places = [...seen]
    .flatMap((at) => placesOf(at as Error))
    .filter((line, i, all) => all.indexOf(line) === i);
  safe.stack = [`${safe.name}: ${safe.message}`, ...places].join('\n');
  return safe;
}

/** 呼び出した場所の行。stack の頭には誤りの文も入っていて、値の中に似た行があると見分けられないので、先に外す。 */
function placesOf({ stack = '', message }: Error): string[] {
  const at = stack.indexOf(message);
  if (at < 0) return [];
  return stack.slice(at + message.length).match(/^ {4}at .+$/gm) ?? [];
}

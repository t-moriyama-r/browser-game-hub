/** ゲーム、商品、アイテムの名前の長さ。 */
export const TITLE_LENGTH = 40;

/** 目に見えない文字。 */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{DI}\u2800]/gu;

/** 絵文字をつなぐ文字と、絵文字の形を決める文字は、絵文字に続くときだけ残す。 */
function shapesEmoji(found: string, before: string, after: string): boolean {
  if (found === '\u200D')
    return /[\p{ExtPict}\p{EMod}\uFE0F]$/u.test(before) && /^\p{ExtPict}/u.test(after);
  if (found !== '\uFE0F') return false;
  return (
    /[\p{ExtPict}\p{EMod}]$/u.test(before) ||
    (/[0-9#*]$/.test(before) && after.startsWith('\u20E3'))
  );
}

/**
 * 名前から、改行と目に見えない文字を除く。画面に見えるとおりの文字だけを残す。
 * sdk.js にも入る。後ろを振り返る正規表現は、古い iPhone では読み込むだけで止まるので使わない。
 */
export const cleanName = (text: string): string =>
  text
    .replace(/[\t\n\v\f\r\u0085\u2028\u2029]+/gu, ' ')
    .replace(INVISIBLE, (found, at: number, whole: string) =>
      shapesEmoji(found, whole.slice(Math.max(0, at - 2), at), whole.slice(at + 1, at + 3))
        ? found
        : '',
    )
    .trim();

/** 使えない名前と、代わりに使える名前。断るときに details に入れる。 */
export interface NameProblem {
  name: string;
  /** 直し方を決められなければ null。 */
  suggestion: string | null;
}

/** ゲーム、商品、アイテムの名前の長さ。 */
export const TITLE_LENGTH = 40;

/** 目に見えない文字。絵文字をつなぐ文字と、絵文字の形を決める文字は、絵文字に続くときだけ残す。 */
const INVISIBLE = new RegExp(
  [
    '(?!(?<=[\\p{ExtPict}\\p{EMod}\\uFE0F])\\u200D(?=\\p{ExtPict}))',
    '(?!(?<=[\\p{ExtPict}\\p{EMod}])\\uFE0F)',
    '(?!(?<=[0-9#*])\\uFE0F(?=\\u20E3))',
    '[\\p{Cc}\\p{Cf}\\p{DI}\\u2800]',
  ].join(''),
  'gu',
);

/** 名前から、改行と目に見えない文字を除く。画面に見えるとおりの文字だけを残す。 */
export const cleanName = (text: string): string =>
  text
    .replace(/[\t\n\v\f\r\u0085\u2028\u2029]+/gu, ' ')
    .replace(INVISIBLE, '')
    .trim();

/** 使えない名前と、代わりに使える名前。断るときに details に入れる。 */
export interface NameProblem {
  name: string;
  /** 直し方を決められなければ null。 */
  suggestion: string | null;
}

/** ゲーム、商品、アイテムの名前の長さ。 */
export const TITLE_LENGTH = 40;

/** 名前から、改行と目に見えない文字を除く。画面に見えるとおりの文字だけを残す。 */
export const cleanName = (text: string): string =>
  text
    .replace(/[\t\n\v\f\r\u0085\u2028\u2029]+/gu, ' ')
    .replace(/[\p{Cc}\p{Cf}\p{DI}]/gu, '')
    .trim();

/** 使えない名前と、代わりに使える名前。断るときに details に入れる。 */
export interface NameProblem {
  name: string;
  /** 直し方を決められなければ null。 */
  suggestion: string | null;
}

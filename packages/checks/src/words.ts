/** 目に見えない文字。文の間にはさんで、読み違えさせることもできる。 */
const HIDDEN = /[\p{Cc}\p{Cf}]/gu;

/** ゲームのページにあった文を、保存して人に見せられる形にする。絵文字の途中では切らない。 */
export const readable = (text: string, max: number): string => {
  const letters = [...text.toWellFormed().replace(HIDDEN, '')];
  return letters.length > max ? `${letters.slice(0, max).join('')}…` : letters.join('');
};

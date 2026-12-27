/** 日付はすべて日本の暦で数える。サーバーの時刻の設定には頼らない。 */
export const today = (now = new Date()) =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(now);

/** 今月の始まり。months を足すと、その分だけ後の月(負なら前の月)の始まり。 */
export function monthStart(now = new Date(), months = 0): Date {
  const [year = 0, month = 0] = today(now).split('-').map(Number);
  return new Date(Date.UTC(year, month - 1 + months, 1) - 9 * 60 * 60 * 1000);
}

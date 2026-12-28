/** 日付はすべて日本の暦で数える。サーバーの時刻の設定には頼らない。 */
export const today = (now = new Date()) =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(now);

/** その日の始まり。days を足すと、その分だけ後の日の始まり。 */
export const dayStart = (now = new Date(), days = 0) =>
  new Date(Date.parse(`${today(now)}T00:00:00+09:00`) + days * 24 * 60 * 60 * 1000);

/** 月の最後の日。months の数え方は monthStart と同じ。 */
export const monthEnd = (now: Date, months: number) =>
  today(new Date(monthStart(now, months + 1).getTime() - 1));

/** 今月の始まり。months を足すと、その分だけ後の月(負なら前の月)の始まり。 */
export function monthStart(now = new Date(), months = 0): Date {
  const [year = 0, month = 0] = today(now).split('-').map(Number);
  return new Date(Date.UTC(year, month - 1 + months, 1) - 9 * 60 * 60 * 1000);
}

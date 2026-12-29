/**
 * ページのヘッダー(Cross-Origin-Opener-Policy)が、購入画面の小窓との通信を切る設定か。
 * ブラウザの crossOriginIsolated では、これだけを設定したサイトを見落とす。
 */
export const cutsPopups = (openerPolicy: string | null) =>
  /^\s*same-origin\s*(;|$)/i.test(openerPolicy ?? '');

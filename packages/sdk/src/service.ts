/**
 * サービスの名前。英語の画面、メール、説明では、英字で出す。英字の書き方は仮で、ここだけを変えれば直る。
 * README と見本のゲームに、前の名前が残っていれば、テスト(TC-GUI-06、TC-13-01)が知らせる。
 */
export const SERVICE_NAME = 'ツケタス';
export const SERVICE_NAME_EN = 'Tsuketasu';
/** 画面とメールに渡す、言葉ごとの名前。 */
export const SERVICE_NAMES = { ja: SERVICE_NAME, en: SERVICE_NAME_EN };
/**
 * ゲームから呼ぶときのグローバル変数。`(この名前).buy('stage2')` のように使う。
 * 開発者のゲームに書き込まれるので、公開したあとは変えない。
 */
export const SDK_GLOBAL = 'tsuketasu';

/** サービスの名前。仮なので、替え方を docs/structure.md に書いてある。英語の画面、メール、説明では、英字で出す。 */
export const SERVICE_NAME = 'ツケタス';
export const SERVICE_NAME_EN = 'Tsuketasu';
/** 画面とメールに渡す、言葉ごとの名前。 */
export const SERVICE_NAMES = { ja: SERVICE_NAME, en: SERVICE_NAME_EN };
/**
 * ゲームから呼ぶときのグローバル変数。`(この名前).buy('stage2')` のように使う。
 * 開発者のゲームに書き込まれるので、公開したあとは変えない。サービスの名前は入れない。
 */
export const SDK_GLOBAL = 'gameShop';

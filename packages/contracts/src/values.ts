/**
 * 画面でも使う、決まった値と文。
 * 画面のスクリプトを軽く保つため、入力を確かめる zod は、このファイルでは使わない(TC-105-01)。
 */
import type { Lang } from './language.ts';

/** SDK の置き場所。動きが変わる更新は新しい番号で出し、公開済みのゲームが一斉に止まらないようにする。 */
export const SDK_PATH = '/v1/sdk.js';

/** 購入の証明を受け取るときと延ばすときに、端末の鍵で署名する文。ほかの用途の署名と取り違えないように、頭に付ける。 */
export const holderMessage = (tokenOrProof: string, boxKey: { x: string; y: string }) =>
  // 箱の宛て先も一緒に署名する。途中で差し替えて、品の鍵をほかの端末に送らせることができない。
  new TextEncoder().encode(`purchase-proof:${tokenOrProof}:${boxKey.x}.${boxKey.y}`);

export const fromBase64Url = (text: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
export function toBase64Url(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/** 品が動かない理由の文。開発者にも運営にも、メールでも同じ文を出す。 */
export const checkReasons: Record<string, string | undefined> & { operator: string } = {
  not_called: '買うボタンを押しても、購入画面が開きません',
  no_effect: '買っても、ゲームが変わりません',
  lost_on_reload: '買った直後は使えますが、ページを開き直すと元に戻ります',
  prize_missing: '抽選で当たったのに、ゲームに表示されない景品があります',
  differs_from_name: '商品名と実際の効果が違います',
  hidden_condition: '書かれていない条件を満たすまで、効果がありません',
  script_error: '買ったあとに、ゲームがエラーで止まります',
  kept_after_refund: '返金したあとも、買った人がそのまま使えてしまいます',
  page_unreachable: 'ゲームのページを、時間をおいて2回続けて開けませんでした',
  files_missing: '買った人に渡す有料のファイルが、開けないか、使えないものに替わっています',
  unreviewed: '運営の確認が済むまで、販売を止めています',
  keys_lost:
    'ファイルを開く鍵が、運営の都合で使えなくなりました。「有料のファイルを暗号化する」で元のファイルをもう一度変換し、できたファイルに差し替えて公開してから、「もう一度確認する」を押してください',
  operator: '運営が確認したところ、正しく動いていませんでした',
  cashable: '現金やギフト券など、お金の代わりになるものと交換できる商品は販売できません',
  own_coin: 'ゲームの中だけのお金やポイントは販売できません',
  complete_set: 'そろえると別の景品や特典が付くガチャは販売できません',
};

/** 動いていても、決まりで売れない品のわけ。 */
export const FORBIDDEN_REASONS = ['cashable', 'own_coin', 'complete_set'] as const;
export const isForbidden = (reason: string | null | undefined): boolean =>
  FORBIDDEN_REASONS.some((known) => known === reason);

/** 運営が品を止めるときに選ぶ理由。operator は「そのほか」で、直すところを自分で書く。 */
export const STOP_REASONS = [
  ...(['not_called', 'no_effect', 'lost_on_reload', 'prize_missing', 'differs_from_name'] as const),
  ...(['hidden_condition', 'script_error', 'kept_after_refund'] as const),
  ...FORBIDDEN_REASONS,
  'operator',
] as const;
export type StopReason = (typeof STOP_REASONS)[number];

/** 動いている品を「使えない」と言う人に、画面でもメールでも返す手順。 */
export const usageSteps: Record<Lang, readonly string[]> = {
  ja: [
    'ゲームのページを開き直す',
    'ゲームの「買ったものを戻す」を押す',
    '買ったときと同じアカウントでログインする',
  ],
  en: [
    'Reload the game page',
    'Press "Restore purchases" in the game',
    'Sign in with the same account you used to buy it',
  ],
};

/** 売らない理由を1つの文にする。item は、ガチャで出てこなかった品の名前か、売れないと読んだ文。 */
export const whyBroken = (reason: string, item: string | null) =>
  `${checkReasons[reason] ?? checkReasons.operator}${item ? `（${item}）` : ''}。`;

/** 買った人が選ぶ、起きたこと。 */
export const REPORT_SYMPTOMS = ['missing', 'no_effect', 'gone', 'error', 'other'] as const;
export type ReportSymptom = (typeof REPORT_SYMPTOMS)[number];
export const reportSymptoms: Record<Lang, Record<ReportSymptom, string>> = {
  ja: {
    missing: '買ったのに表示されない',
    no_effect: '表示されるが、効果がない',
    gone: '使えていたのに、消えた',
    error: 'ゲームが止まる、開かない',
    other: 'そのほか',
  },
  en: {
    missing: 'I bought it, but it never appeared',
    no_effect: 'It appears, but does nothing',
    gone: 'It worked before, but it is gone',
    error: 'The game freezes or does not open',
    other: 'Something else',
  },
};

/** 買う前の人もできる、ゲームや品の通報のわけ。 */
export const FLAG_REASONS = ['scam', 'cash', 'rights', 'harmful', 'other'] as const;
export type FlagReason = (typeof FLAG_REASONS)[number];
export const flagReasons: Record<Lang, Record<FlagReason, string>> = {
  ja: {
    scam: '説明と違う、別の場所で支払わせるなど、だまそうとしている',
    cash: 'お金や賞品に交換できる、または賭けになっている',
    rights: 'ほかの人の作品や名前を無断で使っている',
    harmful: '暴力的、性的、差別的など、不適切な内容がある',
    other: 'そのほか',
  },
  en: {
    scam: 'It misleads people, such as a false description or asking to pay elsewhere',
    cash: 'It can be exchanged for money or prizes, or it is gambling',
    rights: "It uses someone else's work or name without permission",
    harmful: 'It has harmful content, such as violence, sexual content or hate',
    other: 'Something else',
  },
};

/** 決済会社からの返金が届かないとき、ほかにどう返したか。口座の番号や名前は受け取らない。 */
export const REFUND_METHODS = ['bank_transfer', 'registered_mail', 'other'] as const;
export type RefundMethod = (typeof REFUND_METHODS)[number];

/** このブラウザでログインしている印の Cookie。ログインの Cookie と一緒に付き、一緒に消える。だれかは入れない。 */
export const SIGNED_IN_COOKIE = 'signed-in';

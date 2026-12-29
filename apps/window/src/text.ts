import { flagReasons, type RefusedReason } from '@game-api/contracts';

/**
 * 購入画面の文の日本語。英語は text-en.ts にある。
 * 画面の組み立てには、文を直接書かない。
 */
export interface GameName {
  name: string;
}

export const refusals: Record<RefusedReason, string> = {
  paid_after_cancel: '注文が取り消されていたので、買わずに終えました',
  already_owned: 'すでに持っているものです',
  paid_after_stop: 'この品は、いまは買えません',
  over_limit: '金額の上限を超えるため、いまは買えません',
  card_country: 'このカードを発行した国では、この品をまだ売っていません',
  card_unknown:
    'カードを発行した国などを確かめられないため、買えませんでした。別のカードでお試しください',
  card_limit:
    'このカードで1か月に使える上限を超えるため、買えませんでした。来月にまた買えます。別のカードも使えます',
  card_stopped:
    'このカードでは買えません。別のカードをお使いいただくか、運営へお問い合わせください',
  expired: 'カード会社の確認の期限が切れました。もう一度購入してください',
};

export const ja = {
  /** 金額は通貨の最小の単位の整数。円には小数がないので、そのまま円になる。 */
  money: (amount: number, currency: string) =>
    currency === 'JPY'
      ? `${amount.toLocaleString('ja-JP')}円`
      : formatMoney('ja-JP', amount, currency),
  time: (iso: string) =>
    new Date(iso).toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' }),
  separator: '、',
  failed: 'うまくいきませんでした。もう一度試してください',
  offline: '通信できませんでした。つながりを確かめて、もう一度試してください',
  invalid: {
    missing: (label: string) => `「${label}」を入れてください`,
    unchecked: (label: string) => `「${label}」にチェックを入れてください`,
    email: () => 'メールアドレスの形が正しくありません',
    url: () => 'https:// から始まる住所を入れてください',
    range: (label: string, min: string, max: string) =>
      max === ''
        ? `「${label}」は${min}以上の数で入れてください`
        : `「${label}」は${min}から${max}までの数で入れてください`,
    other: (label: string) => `「${label}」の書き方が正しくありません`,
  },
  /** 混みすぎて、サーバーが新しい購入を受けていないとき。 */
  crowd: {
    waiting: {
      crowded: '混み合っています。空いたら自動で続くので、このままお待ちください。 ',
      waking: '準備しています。1分ほどで自動的に次へ進みます。このままお待ちください。 ',
    },
    stop: '待つのをやめる',
    title: '混み合っています',
    lead: '少し待ってから、もう一度試してください。この画面では、まだ何も買っていません。',
    again: 'もう一度試す',
  },
  test: {
    label: 'テスト',
    detail: ' お金は動きません',
    locked: '守った中身を開けるのは、このゲームの開発者だけです',
  },
  leave: 'やめる',
  next: '続ける',
  backToGame: 'ゲームに戻る',
  refused: 'ここでは購入できません',

  notForSale: {
    owner: 'このゲームを作った人は、ログインするとテスト購入ができます。',
    signIn: '作った人のログイン',
  },

  login: {
    title: ({ name }: GameName) => `${name}で遊ぶ`,
    lead: 'ログインか会員登録',
    email: 'メールアドレス',
    or: 'または',
    google: 'Googleで続ける',
    newcomer: '初めての人は、そのまま会員になります。',
    agree: (terms: Node, privacy: Node) => ['続けると', terms, 'と', privacy, 'に同意します。'],
    terms: '利用規約',
    privacy: '個人情報の扱い',
    codeTitle: '届いた番号を入れる',
    codeSent: (email: string) => `${email} に送りました`,
    code: '6桁の番号',
    submit: 'ログイン',
    expires: '番号は5分で使えなくなります。',
    notArrived: '届かないときは ',
    resend: 'もう一度送る',
    fixEmail: 'メールアドレスを直す',
    signedIn: (email: string) => `${email} でログインしています。`,
    switch: '別のアカウントを使う',
    /** ログインの部品が返す理由を、次にすることが分かる文に替える。 */
    errors: {
      INVALID_OTP: '番号が違います。メールをもう一度確かめてください',
      OTP_EXPIRED: '番号の期限が切れました。もう一度送ってください',
      TOO_MANY_ATTEMPTS: '3回間違えたので、この番号は使えなくなりました。もう一度送ってください',
      INVALID_EMAIL: 'メールアドレスの形が正しくありません',
      CODE_NOT_SENT:
        '番号を送れませんでした。メールアドレスを確かめて、少し待ってからもう一度試してください',
      TOO_MANY_CODES: '番号を送りすぎています。時間をおいて、もう一度試してください',
      ACCOUNT_NOT_USABLE: 'このアカウントは使えません',
    } as Record<string, string>,
    /** 送り直しに失敗したときに足す。部品は、送る前に古い番号を消している。 */
    oldCodeGone: '。前に届いた番号も、もう使えません',
  },

  birthDate: {
    title: '生年月日を入れる',
    lead: '初めて買うときに1回だけ確かめます',
    label: '生年月日',
    note: '購入できるのは18歳からです。一度入れると、自分では変えられません。ゲームには渡しません。',
  },

  restore: {
    title: '買ったものを戻す',
    found: ({ name }: GameName, kinds: number) => `${name}で買ったものが${kinds}種類あります`,
    none: ({ name }: GameName) => `${name}で買ったものは、まだありません`,
    given: 'ゲームに渡すもの',
    number: 'このゲーム専用の番号',
    numberDetail: 'ほかのゲームとは別の値で、名前はわかりません',
    bought: ({ name }: GameName) => `${name}で買ったもの`,
    kept: '渡さないもの',
    keptItems: ['メールアドレス、生年月日、カード', 'ほかのゲームで買ったもの'],
    submit: '戻す',
  },

  purchase: {
    cancel: 'キャンセル',
    buy: (price: string) => `${price}で買う`,
    draw: (draws: number, price: string) => `${draws}回引く（${price}）`,
    draws: '引く回数',
    times: (draws: number) => `${draws}回`,
    odds: '提供割合（1回ごと）',
    payment: '税込。支払いは、買うときにカードで行います。',
    gacha: (service: string) => `抽選は${service}が行います。引いたものは、すぐ使えます。`,
    unlock: '買うとすぐ使え、ずっと残ります。別の端末でもログインすると戻ります。',
    seller: '返金と販売者について',
    given: '買うと、このゲーム専用の番号と、ここで買ったものだけをゲームに渡します。',
    waiting: '支払いを確かめています',
    late: '支払いの確認に時間がかかっています。ゲームを開き直すと、買ったものが入ります。もう一度買わずにお待ちください',
    noPrice: (id: string) => `${id} には、いま買える価格がありません`,
    unsupported: 'この支払い方法は、まだ使えません',
    cardFailed: 'カードの入力欄を読み込めませんでした',
  },

  /** カードの入力は済んだが、引き落とさずにやめたとき。 */
  notCharged: (reason: RefusedReason) =>
    `${refusals[reason]}。お金は引き落としていません。カードの明細や残高に一時的に出ることがありますが、元に戻ります`,

  /** 危ない品やページを、運営に知らせる。 */
  flag: {
    open: 'このゲームや品を通報する',
    title: '通報する',
    lead: ({ name }: GameName) => `「${name}」のどんなことですか`,
    reasons: flagReasons.ja,
    comment: 'くわしく（200文字まで）',
    choose: '当てはまるものを選んでください',
    explain: '「そのほか」のときは、どんなことかを書いてください',
    note: '運営が読みます。作った人には、通報した人を知らせません。名前や連絡先は書かないでください。',
    submit: '送る',
    back: '戻る',
    done: '送りました',
    thanks: '運営が確かめます。返事は送りません。',
  },

  /** 前に払った分が、まだゲームに届いていないとき。 */
  undelivered: {
    title: '前に買った分が、まだゲームに届いていません',
    lead: '支払いは済んでいます。もう一度払わなくても、下のボタンで受け取れます。',
    line: (at: string, name: string, draws: number | null, price: string) =>
      `${at} ${name}${draws === null ? '' : `（${draws}回）`} ${price}`,
    receive: 'ゲームで受け取る',
    again: '受け取って、さらに買う',
    pendingTitle: '前の支払いを、まだ確かめています',
    pending:
      'カードの入力は済んでいます。ここでもう一度払うと、二重になることがあります。しばらくしてからゲームを開き直すと、買ったものが入ります。',
    payAnyway: 'それでも、もう一度払う',
  },

  result: {
    gacha: (draws: number) => `${draws}回の結果`,
    unlock: ({ name }: GameName) => `「${name}」が使えるようになりました`,
    saved: '持ち物に入りました。画面を閉じても消えません。',
    again: 'もう一度',
  },
};

export type WindowText = typeof ja;

export function formatMoney(
  locale: string,
  amount: number,
  currency: string,
  currencyDisplay: 'symbol' | 'code' = 'symbol',
): string {
  const format = new Intl.NumberFormat(locale, { style: 'currency', currency, currencyDisplay });
  const { maximumFractionDigits = 0 } = format.resolvedOptions();
  return format.format(amount / 10 ** maximumFractionDigits).replaceAll('\u00a0', ' ');
}

import { flagReasons, type RefusedReason } from '@game-api/contracts';
import { MAILS_CROWDED } from '@game-api/contracts/language';

/**
 * 購入画面の文の日本語。英語は text-en.ts にある。
 * 画面の組み立てには、文を直接書かない。
 */
export interface GameName {
  name: string;
}

export const refusals: Record<RefusedReason, string> = {
  paid_after_cancel: '注文が取り消されていたため、購入しませんでした',
  already_owned: 'すでに持っています',
  paid_after_stop: 'この商品は現在購入できません',
  over_limit: '金額の上限を超えるため、現在は購入できません',
  card_country: 'このカードを発行した国では、この商品をまだ販売していません',
  card_unknown:
    'カードの発行国などを確認できなかったため、購入できませんでした。別のカードでお試しください',
  card_limit:
    'このカードで1か月に使える上限を超えるため、購入できませんでした。来月になるか、別のカードを使うと購入できます',
  card_stopped: 'このカードでは購入できません。別のカードを使うか、運営にお問い合わせください',
  card_later: 'いまはカードでの購入を受け付けていません。しばらくしてから、もう一度お試しください',
  saved_card:
    '保存したカードでは、お支払いを受けられませんでした。もう一度購入すると、別のカードで支払えます',
  sales_full:
    'いまは新しい購入を受け付けていません。代金はいただいていません。すでに買ったものは、そのまま使えます',
  expired: 'カード会社の承認の有効期限が切れました。もう一度購入してください',
  unusable: '確認したところ使えなかったため、代金はいただきません',
  warned: 'カード会社から警告があったため、取り消しました',
  left: '退会したため、取り消しました',
  by_operator: '運営が取り消しました',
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
  failed: 'うまくいきませんでした。もう一度お試しください',
  offline: '通信できませんでした。通信環境を確認して、もう一度お試しください',
  invalid: {
    missing: (label: string) => `「${label}」を入力してください`,
    unchecked: (label: string) => `「${label}」にチェックを入れてください`,
    email: () => 'メールアドレスの形式が正しくありません',
    url: () => 'https:// から始まる URL を入力してください',
    range: (label: string, min: string, max: string) =>
      max === ''
        ? `「${label}」には${min}以上の数を入力してください`
        : `「${label}」には${min}から${max}までの数を入力してください`,
    other: (label: string) => `「${label}」の形式が正しくありません`,
  },
  /** 混みすぎて、サーバーが新しい購入を受けていないとき。 */
  crowd: {
    waiting: {
      crowded: '混み合っています。順番が来ると自動で進みます。このままお待ちください。 ',
      waking: '準備しています。1分ほどで自動的に次へ進みます。このままお待ちください。 ',
    },
    stop: '待つのをやめる',
    title: '混み合っています',
    lead: '少し待ってから、もう一度お試しください。この画面では、まだ何も購入していません。',
    again: 'もう一度試す',
  },
  test: {
    label: 'テスト',
    detail: ' お金は動きません',
    locked:
      '有料のファイルは、テスト購入では開けません。テストで開けるのは、このゲームの開発者だけです',
  },
  leave: 'やめる',
  next: '続ける',
  backToGame: 'ゲームに戻る',
  refused: 'ここでは購入できません',

  notForSale: {
    owner: 'このゲームの開発者はログインするとテスト購入ができます。',
    signIn: '開発者としてログイン',
  },

  login: {
    title: ({ name }: GameName) => `${name}で遊ぶ`,
    lead: 'ログインまたは会員登録',
    email: 'メールアドレス',
    or: 'または',
    signInWith: (name: string) => `${name}でログイン`,
    blocked: (name: string) =>
      `${name}の画面を開けませんでした。ブラウザの設定でポップアップを許可するか、メールアドレスで続けてください`,
    /** 初めて使う SSO を、会員につなぐとき。 */
    link: {
      title: 'メールアドレスを確かめる',
      lead: (name: string) => `${name}で入るのが初めてなので、確認コードを送ります`,
      submit: '確認コードを送る',
      notes: (name: string) => [
        `次からは${name}だけで入れます。`,
        '登録したことがある人は、前の会員につながります。',
        `${name}から受け取るのは、利用者の番号だけです。`,
      ],
      other: '別の方法でログインする',
    },
    newcomer: '初めての方はこのまま会員登録されます。',
    agree: (terms: Node, privacy: Node) => ['続けると', terms, 'と', privacy, 'に同意します。'],
    terms: '利用規約',
    privacy: '個人情報の扱い',
    codeTitle: '確認コードを入力',
    codeSent: (email: string) => `${email} に6桁の確認コードを送りました`,
    code: '確認コード',
    submit: 'ログイン',
    expires: '確認コードの有効期限は5分です。',
    notArrived: '届かないときは ',
    resend: '再送信する',
    fixEmail: 'メールアドレスを変更',
    signedIn: (email: string) => `${email} でログインしています。`,
    switch: '別のアカウントを使う',
    /** ログインの部品が返す理由を、次にすることが分かる文に替える。 */
    errors: {
      INVALID_OTP: '確認コードが違います。メールをもう一度確認してください',
      OTP_EXPIRED: '確認コードの有効期限が切れました。「再送信する」を押してください',
      TOO_MANY_ATTEMPTS:
        '3回間違えたため、この確認コードは使えなくなりました。「再送信する」を押してください',
      INVALID_EMAIL: 'メールアドレスの形式が正しくありません',
      CODE_NOT_SENT:
        '確認コードを送信できませんでした。メールアドレスを確認し、少し待ってからもう一度お試しください',
      TOO_MANY_CODES:
        '確認コードの送信回数が上限に達しました。時間をおいて、もう一度お試しください',
      ACCOUNT_NOT_USABLE: 'このアカウントは使えません',
      LINK_EXPIRED:
        '時間が過ぎました。「別の方法でログインする」を押して、はじめからやり直してください',
      ALREADY_LINKED: 'ほかの会員につながっています。前に登録したメールアドレスを入れてください',
      TOO_MANY_LINKS:
        'ログインの方法をつなげる回数が、今日の上限に達しました。別の方法でログインするか、明日もう一度お試しください',
      MAILS_CROWDED: MAILS_CROWDED.ja,
    } as Record<string, string>,
    /** 送り直しに失敗したときに足す。部品は、送る前に古い番号を消している。 */
    oldCodeGone: '。前に届いた確認コードも使えません',
  },

  savedCard: {
    wait: '1秒待つと押せます',
    other: '別のカードで払う',
    pay: '保存したカードで払う',
    number: 'カードの番号を入力して払う',
    spent:
      '保存したカードで支払える回数が、今日の上限に達しました。カードの番号を入力してください。',
    submit: 'このカードを使う',
    back: 'カードの番号を入力して払う',
  },
  birthDate: {
    title: '生年月日を入力',
    lead: '初めて購入するときに1回だけ確認します',
    label: '生年月日',
    note: '購入できるのは18歳以上の方です。一度入力すると、自分では変更できません。ゲームには渡しません。',
    spareOr: 'か',
    /** SSO をつないでいない人に。names は、つなげるもの。 */
    spare: (names: string) =>
      `メールが使えなくなってもログインできるように、${names}もつないでおけます。やり方はマイページにあります。`,
  },

  restore: {
    title: '買ったものを戻す',
    found: ({ name }: GameName, kinds: number) => `${name}で買ったものが${kinds}種類あります`,
    none: ({ name }: GameName) => `${name}で買ったものはまだありません`,
    given: 'ゲームに渡すもの',
    number: 'このゲーム専用のID',
    numberDetail: 'ほかのゲームとは別の値で、名前は分かりません',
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
    payment:
      '税込。カードで支払います。買ったものが使えるかを確かめてから、ふつうは24時間以内に引き落とします。使えないと分かれば、代金はいただきません。',
    gacha: (service: string) => `抽選は${service}が行います。出た景品はすぐに使えます。`,
    unlock: '購入するとすぐに使え、ずっと残ります。別の端末でも、ログインすると使えます。',
    seller: '返金と販売者について',
    given: '購入すると、このゲーム専用のIDと、このゲームで買ったものだけをゲームに渡します。',
    waiting: '支払いを確認しています',
    late: '支払いの確認に時間がかかっています。もう一度購入せず、しばらくしてからゲームを開き直してください。確認が終わると、買ったものを使えます',
    noPrice: (id: string) => `${id} は現在購入できません`,
    unsupported: 'この支払い方法はまだ使えません',
    cardFailed: 'カードの入力欄を読み込めませんでした',
  },

  /** カードの入力は済んだが、引き落とさずにやめたとき。 */
  notCharged: (reason: RefusedReason) =>
    `${refusals[reason]}。代金は引き落としていません。カードの明細や残高に一時的に表示されることがありますが、あとで取り消されます`,

  /** 危ない品やページを、運営に知らせる。 */
  flag: {
    open: 'このゲームや商品を通報する',
    title: '通報する',
    lead: ({ name }: GameName) => `「${name}」のどのような点を通報しますか`,
    reasons: flagReasons.ja,
    comment: '詳しい内容（200文字まで）',
    choose: '当てはまるものを選んでください',
    explain: '「そのほか」を選んだときは、内容を入力してください',
    note: '内容は運営が確認します。通報した人のことは開発者に知らせません。名前や連絡先は書かないでください。',
    submit: '送る',
    back: '戻る',
    done: '送りました',
    thanks: '内容は運営が確認します。返信はしません。',
  },

  /** 前に払った分が、まだゲームに届いていないとき。 */
  undelivered: {
    title: '前に買ったものが、まだゲームに届いていません',
    lead: '支払いは済んでいます。もう一度支払わなくても、下のボタンから受け取れます。',
    line: (at: string, name: string, draws: number | null, price: string) =>
      `${at} ${name}${draws === null ? '' : `（${draws}回）`} ${price}`,
    receive: 'ゲームで受け取る',
    again: '受け取って、さらに買う',
    pendingTitle: '前の支払いを確認しています',
    pending:
      'カードの入力は済んでいます。ここでもう一度支払うと、二重に支払うことがあります。しばらくしてからゲームを開き直すと、買ったものを使えます。',
    payAnyway: 'それでも、もう一度支払う',
  },

  result: {
    gacha: (draws: number) => `${draws}回の結果`,
    unlock: ({ name }: GameName) => `「${name}」が使えるようになりました`,
    saved: '持ち物に追加しました。画面を閉じても消えません。',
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

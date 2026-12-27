import { ja } from '@game-api/window/text';

/** 運営の画面の文。 */
export const text = {
  invalid: ja.invalid,
  failed: 'うまくいきませんでした。もう一度お試しください',
  offline: 'つながりません。通信を確かめて、もう一度お試しください',
  brand: '運営',
  search: '探す',
  none: 'ありません',
  reason: '理由',
  reasonHint: '操作の記録に残ります',
  cancel: 'やめる',
  logout: 'ログアウト',
  back: '要対応に戻る',

  login: {
    title: '運営のログイン',
    lead: '登録した端末のパスキーで入ります',
    submit: 'パスキーでログイン',
  },
  register: {
    title: 'パスキーを登録する',
    lead: 'この招待は1回だけ使えます。登録すると、この端末でログインできるようになります',
    submit: 'この端末を登録する',
  },

  todos: {
    title: '要対応',
    lead: '人が決めるまで進まないものだけを、古い順に出しています',
    columns: ['届いた日', '内容', '理由', '金額', ''],
    kinds: {
      dispute: '申し立ての途中',
      payment: '確認が要る支払い',
      sales_stopped: (name: string) => `販売を止めたゲーム: ${name}`,
      payout: (name: string) => `振込の確認: ${name}`,
      failedPayout: (name: string) => `振込の失敗: ${name}`,
    },
    disputeNote: 'カード会社への反論には期限があります。決済会社の画面で確かめてください',
    reasons: {
      fraud_warning: '不正利用の警告',
      unknown_payment: 'こちらに記録のない支払い',
      unknown_order: 'こちらに記録のない注文',
      provider_mismatch: '別の決済会社からの知らせ',
      amount_mismatch: '注文と金額が違う',
      disputed_after_refund: '返金したあとの申し立て',
      second_dispute: '同じ支払いへの2回目の申し立て',
    } as Record<string, string | undefined>,
    review: '確かめたことにする',
    openOrder: '注文を見る',
  },

  orders: {
    title: '注文と返金',
    hint: '注文か会員の番号、決済会社の番号、メールアドレス',
    columns: ['日時', '品', 'ゲーム', '金額', '状態', '番号', ''],
    states: {
      created: '支払い前',
      paid: '支払い済み',
      canceled: 'やめた',
      refunded: '返金した',
      disputed: '申し立ての途中',
    } as Record<string, string | undefined>,
    test: 'テスト',
    refund: '全額を返金する',
  },

  games: {
    title: 'ゲーム',
    hint: 'ゲームか開発者の名前、番号',
    columns: ['ゲーム', '開発者', '販売', '月の上限', '番号', ''],
    selling: '販売中',
    notReady: '振込先の登録待ち',
    stopped: (reason: string) => `停止中: ${reason}`,
    noLimit: 'なし',
    stop: '販売を止める',
    resume: '販売を再開する',
    changeLimit: '上限を変える',
    limit: '1か月に売れる上限（円）',
    limitHint: '空にすると、上限を外します',
  },

  members: {
    title: '会員',
    hint: '会員の番号か、メールアドレス',
    ask: '1人ずつ探します。一覧は出しません',
    columns: ['メールアドレス', '登録した日', '購入', '番号', ''],
    can: 'できる',
    blocked: '止めている',
    deleted: '退会済み',
    block: '購入を止める',
    unblock: '購入を再開する',
    reveal: 'アドレスを見る',
  },

  payouts: {
    title: '精算と振込',
    columns: ['作った日', '開発者', '売上', '振り込む額', '状態', ''],
    states: {
      draft: '確認待ち',
      approved: '振込の途中',
      paid: '振り込んだ',
      failed: '失敗した',
    },
    accountNotReady: '振込先が使えない状態です',
    send: '確かめて振り込む',
    retry: 'もう一度振り込む',
  },

  logs: {
    title: '操作の記録',
    lead: '新しい順に200件です。消したり直したりはできません',
    columns: ['日時', '誰が', '何を', '対象', '内容'],
  },
};

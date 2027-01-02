import { ja } from '@game-api/window/text';

export const text = {
  invalid: ja.invalid,
  failed: 'うまくいきませんでした。もう一度お試しください',
  offline: '通信できませんでした。通信環境を確認して、もう一度お試しください',

  register: {
    title: '振込の承認に使うパスキー',
    lead: '振込を承認する人だけが、端末ごとに1回登録します。運営のログインに使うパスキーとは別のものです',
    name: 'あなたの名前',
    nameHint: '端末に表示されます。どこにも送信されません',
    submit: 'この端末を登録する',
    canceled: '登録を中止しました。もう一度押すと、続けられます',
    failed: 'この端末ではパスキーを作れませんでした。別の端末でお試しください',
  },
  registered: {
    title: 'パスキーを作りました',
    lead: 'まだ登録は終わっていません。次の1行を、振込のプログラムの設定（PAYOUT_APPROVERS）に加えてください。加えるまで、この端末の承認では振り込まれません',
    line: '設定に加える1行',
  },
  sign: {
    title: '振込の承認',
    lead: '内容を確認してから承認してください。前回の振込額と大きく違うときや、覚えのない開発者のときは、承認せずに調べてください',
    amount: '振り込む額',
    previous: '前回の振込額',
    first: 'まだありません',
    withChange: (amount: string, change: string) => `${amount}（今回は${change}）`,
    firstAccount:
      'この端末では、この開発者への振込を初めて承認します。口座の名義と下4桁を、よく確認してください',
    changedAccount:
      'この端末で前に承認したときと、口座が違います。本人が変更したことを確認してから承認してください',
    orders: '売上のあった注文',
    count: (orders: number) => `${orders}件`,
    ofOrders: (amount: string, orders: number) => `${amount}（${orders}件）`,
    holder: '口座の名義',
    last4: '口座番号の下4桁',
    developer: '開発者の番号',
    account: 'Stripeのアカウント',
    attempt: '依頼の回数',
    times: (attempt: number) => `${attempt}回目`,
    restored: '返金の後で開発者に戻した分',
    shortage: '返金で足りなくなった分',
    shortageNote:
      '足りない分は、次の売上から差し引きます。次の売上がなければ、サービスの損になります',
    submit: 'パスキーで承認する',
    unknown: '登録名なし',
    canceled: '承認を中止しました。まだ振り込まれません',
    failed: 'この端末ではパスキーを使えませんでした。登録した端末でお試しください',
  },
  refunds: {
    title: '返金の承認',
    lead: '内容を確認してから承認してください。承認したものだけを、次の12時12分に、1日の上限を待たずに返金します。覚えのない注文があるときは、承認せずに調べてください',
    total: '返金する額の合計',
    loss: '増えるサービスの損（開発者に振り込んだ売上の分）',
    of: (amount: string, count: number) => `${amount}（${count}件）`,
    columns: ['注文番号', '金額', '損'],
    returned: (amount: string) => `これまでに ${amount} を返金済み`,
    submit: 'パスキーで承認する',
    canceled: '承認を中止しました。まだ返金されません',
    failed: 'この端末ではパスキーを使えませんでした。登録した端末でお試しください',
  },
  broken: {
    title: 'この画面は開けません',
    lead: '承認する内容を読み取れませんでした。運営の画面の「精算と振込」か「待っている返金」から、もう一度開いてください',
  },
};

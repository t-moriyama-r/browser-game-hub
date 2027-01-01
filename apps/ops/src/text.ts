import {
  checkReasons,
  type HoldReason,
  type RefundMethod,
  type RefusedReason,
  type TodoView,
} from '@game-api/contracts';
import type { AuditAction, MailLetter } from '@game-api/core';
import { ja } from '@game-api/window/text';

/** 自動では決められず、人に回ってきたわけ。 */
const reviewCauses: Record<string, string | undefined> = {
  not_sure: '自動では、動くかどうかを判断できませんでした',
  text_changed:
    '買った人には変化が見えますが、前に「動く」と確かめたときと違う文が出ています。失敗の文ではないかを、ゲームで確かめてください',
  contents_changed:
    'この人が買ったあとで、商品の中身が変わりました。いまの商品が動いていても、この人が受け取った品が使えるかは分かりません。ゲームで確かめてください',
  outside_server:
    'このゲームは、自分のサーバーを使っています。買った人が使えるかを、ゲームで確かめてください',
  prizes_left:
    '前に使えないと分かった景品が多く、自動ではすべてを確かめられませんでした。残りが使えるかを、ゲームで確かめてください',
  file_unopened:
    '有料のファイルの一部を、開けませんでした。開発者の画面にも出しています。直っているかを、ゲームで確かめてください',
  files_unseen:
    '有料のファイルが変わったか、取れないまま、何日も自動では決められていません。ゲームのページは開けます。買った人が使えるかを、ゲームで確かめてください',
  files_left:
    '前に買った人に有料のファイルを渡せないまま、商品の内容が変わりました。前に買った人がいまも使えるかを確かめてから、決めてください',
  files_changed:
    '有料のファイルの中身が変わりました。自動では、いまも使えるかを判断できませんでした。ゲームで確かめてください',
  no_evidence: '「動く」と判断しましたが、買う前との違いが記録にありません',
  addressed_reviewer: 'ゲームのコードに、確認の結果を指示する文があります',
  developer_objects: '開発者から「動いています」と返事がありました',
  check_failed: '何度か試しましたが、ゲームを起動できませんでした',
  page_unreachable: '何度か試しましたが、ゲームのページを開けません',
  too_large: 'ゲームの容量が大きすぎて、自動では確認できません',
  unseen_parts:
    'ほかのサイトのファイルかゲームのサーバーを使っているため、自動では動作を確認できませんでした',
  passed_by_person:
    'ゲームの内容が変わりました。自動の確認では、前に運営が誤りと判断したのと同じ理由で「動かない」と出ています',
  broken_after_person:
    '前に運営が「動いている」と判断した商品ですが、内容が変わり、前と違う理由で止まりました',
  in_review: '運営が確認している間に、買った人から「使えない」と連絡がありました',
  late: '回数か費用の上限に達し、2日たっても自動で確認できませんでした',
  cashable: '販売できない商品の可能性があります。お金の代わりになるものと交換できるように読めます',
  own_coin: '販売できない商品の可能性があります。ゲームの中だけで使うお金のように読めます',
  complete_set: '販売できない商品の可能性があります。そろえると特典が付くガチャのように読めます',
  no_site: 'ゲームのサイトの登録がなくなっているため、確認できません',
  keys_lost:
    '運営が鍵を作り直したため、開発者がファイルを差し替えるまで売っていません。前に買った人も、いまのファイルを開けないことがあります',
  reported:
    '急ぎ: 前に運営が「動いている」と判断した商品に、別の人たちから「使えない」と連絡がありました',
};

/** 運営の画面の文。 */
export const text = {
  invalid: ja.invalid,
  failed: 'うまくいきませんでした。もう一度お試しください',
  offline: '通信できませんでした。通信環境を確認して、もう一度お試しください',
  brand: '運営',
  search: '探す',
  none: 'ありません',
  reason: '理由（開発者には見えません）',
  reasonHint: '操作の記録に残ります。口座の番号や、買った人の名前は書かないでください',
  cancel: 'やめる',
  logout: 'ログアウト',
  back: '要対応に戻る',

  login: {
    title: '運営のログイン',
    lead: '登録した端末のパスキーでログインします',
    submit: 'パスキーでログイン',
    canceled: 'ログインを中止しました。登録した端末で、もう一度お試しください',
    failed: 'この端末ではパスキーを使えませんでした。登録した端末でお試しください',
  },
  register: {
    title: 'パスキーを登録する',
    lead: 'この招待は1回だけ使えます。登録すると、この端末でログインできるようになります',
    submit: 'この端末を登録する',
    canceled: '登録を中止しました。もう一度押すと、続けられます',
    failed: 'この端末ではパスキーを作れませんでした。別の端末でお試しください',
    known: 'この端末はすでに登録されています',
  },
  todos: {
    title: '要対応',
    lead: '運営が決めるまで進まないものだけを表示しています。期限が近い順、期限のないものは古い順です',
    columns: ['届いた日', '内容', '理由', '金額', ''],
    kinds: {
      dispute: '申し立ての途中',
      payment: '確認が必要な支払い',
      order: (name: string) => `返金が必要な可能性のある注文: ${name}`,
      sales_stopped: (name: string) => `販売を止めたゲーム: ${name}`,
      payout: {
        draft: (name: string) => `振込の確認: ${name}`,
        failed: (name: string) => `振込の失敗: ${name}`,
        stuck: (name: string) => `待っても進まない振込: ${name}`,
        earlier: (name: string) => `先に送る振込を待っている振込: ${name}`,
      },
      refund: '進んでいない返金',
      refund_approval: (count: number) => `承認が必要な返金: ${count}件`,
      mail: '送信できなかったメール',
      late_run: '振込の処理が1日以上動いていません',
      alerts: (count: number) => `運営への通知メール: ${count}件を送信できていません`,
      check: (game: string, name: string) => `商品の確認: ${game}「${name}」`,
      flag: (game: string) => `通報: ${game}`,
      hold: (name: string) => `振込の保留: ${name}`,
      bank: (name: string) => `振込先の口座: ${name}`,
      report: (game: string, name: string) => `使えない: ${game}「${name}」`,
    },
    refundNotes: {
      overdue:
        '決済会社に依頼しましたが、完了の通知が届いていません。決済会社の画面で確認してください',
      stalled:
        '決めてから2日たっても、決済会社に依頼できていません。「精算と振込」で最後に記録を確認した日時を、「待っている返金」で待っているわけを確認してください',
      dispute:
        '申し立てが届いているため、二重に返さないように返金を止めています。決済会社の画面で確認してください',
      by_hand:
        '30日の損の上限を超えるため、ここからは返金できません。決済会社の画面で返金してください',
    } satisfies Record<Extract<TodoView, { kind: 'refund' }>['state'], string>,
    refundApproval: '1日の上限などを超えたため、運営の承認を待っています',
    alertsNote:
      '届くまで、2時間ごとに再送信します。運営のメールアドレスの設定を確認してください。内容は、この一覧でも確認できます',
    lateRunNote:
      '返金も振込も止まっています。手順書の「返金と振込のプログラム」に沿って、止まったわけを確認してください',
    first: (at: string, amount: string, id: string, isApproved: boolean) =>
      `先に送るのは、${at}に作った${amount}の振込（番号 ${id}）です。${isApproved ? '済めば、次の回に送ります' : 'まだ承認されていないので、先に承認してください'}`,
    sendAgain: '再送信する',
    letters: {
      receipt: '購入の控え',
      refund: '返金のお知らせ',
      refund_accepted: '返金を受け付けたお知らせ',
      refund_failed: '返金が届かなかったお知らせ',
      sales_stopped: '販売停止のお知らせ',
      sales_resumed: '販売再開のお知らせ',
      site_listed: '危険なサイトの一覧に載ったお知らせ',
      key_exposed: '秘密鍵が公開されているお知らせ',
      file_exposed: '有料のファイルが公開されているお知らせ',
      catalog_changed: '商品の変更のお知らせ',
      keys_lost: '鍵の作り直しのお願い',
      item_broken: '動かない商品のお知らせ',
      report_answered: '「使えない」への自動返信',
      report_closed: '「使えない」への返信',
      item_trouble: '買った商品が動かないかもしれないというお知らせ',
      payout_paid: '振込完了のお知らせ',
      payout_failed: '振込失敗のお知らせ',
      payout_returned: '振込が銀行から戻されたお知らせ',
      bank_changed: '振込先の口座変更のお知らせ',
      bank_change: '振込先の変更の申し込みのお知らせ',
      new_login: '新しい端末でのログインのお知らせ',
      linked: 'ログイン方法を追加したお知らせ',
      unlinked: 'ログイン方法を外したお知らせ',
      card_saved: 'カードを保存したお知らせ',
      card_browser: '保存したカードを使えるブラウザが増えたお知らせ',
      passkey_added: 'パスキー追加のお知らせ',
    } satisfies Record<MailLetter['kind'], string> as Record<string, string | undefined>,
    respondBy: (at: string) => `反論の期限: ${at}`,
    respondLate: (at: string) =>
      `反論の期限（${at}）は過ぎました。結果を待ちます。決済会社の画面でも確認してください`,
    respondOver:
      '申し立ての結果は出ています。二重に引き落とされていないかを、決済会社の画面で確認してください',
    respondHow: '決済会社の画面で、証拠を付けて反論してください。反論しなければ、返金になります',
    disputeNote: 'カード会社への反論には期限があります。決済会社の画面で確認してください',
    reasons: {
      fraud_warning: '不正利用の警告',
      unknown_payment: 'こちらに記録のない支払い',
      unknown_order: 'こちらに記録のない注文',
      provider_mismatch: '別の決済会社からの通知',
      amount_mismatch: '注文と金額が違う',
      second_payment:
        '同じ注文への2回目の支払い。決済会社の画面で、2回目の分だけを返金すると、この表示は消えます',
      paid_after_cancel: '取り消し後に支払われた。商品は渡してあります',
      already_owned: 'すでに持っている商品に、もう一度支払われた',
      paid_after_stop:
        '購入か販売を止めたか、その国での販売を終えた後に支払われた。商品は渡してあります',
      over_limit: '月の上限を超えて支払われた。商品は渡してあります',
      refund_failed:
        '返金が買った人に届かなかった。商品は戻してあります。もう一度返金するか、ほかの方法で返金して、「注文と返金」で記録してください',
      refund_refused:
        '決済会社が返金を受け付けなかった。もう一度返金するか、ほかの方法で返金して、「注文と返金」で記録してください',
      returned_twice:
        'ほかの方法で返金した注文で、決済会社からも買った人にお金が戻った（返金か申し立て）。二重に返金しています。決済会社の画面で確認し、買った人に相談してください',
      second_refund_failed:
        '2回目の支払いへの返金が買った人に届かなかった。決済会社の画面で、この2回目の分をもう一度返金してください',
      refund_failed_partly:
        '返金の一部が買った人に届かなかった。決済会社の画面で、残りを返金してください',
      disputed_after_refund: '返金後の申し立て',
      second_dispute: '同じ支払いへの2回目の申し立て',
    } as Record<string, string | undefined>,
    checks: {
      causes: reviewCauses,
      reason: (reason: string) => `止めた理由: ${checkReasons[reason] ?? checkReasons.operator}`,
      selling: '現在は販売中です',
      until: (at: string) => `${at}までに決めなければ、自動で販売を止めます`,
      notSelling: '現在は販売していません',
      open: 'ゲームを開く',
      seen: '記録した違い（ゲームに表示された文）',
      bought: '買った直後',
      reopened: '開き直した後',
      nothing: '違いなし',
      refunded: (count: number, amount: string) =>
        `自動の確認か運営の判断で、${count}件（${amount}）を返金済みです。開発者の受け取り分から差し引いています`,
      mistaken: '誤りだったので販売を再開し、受け取り分も戻す',
      found: (words: string) => `見つけた文: ${words}`,
      prizes: (names: string) => `確かめる景品: ${names}`,
      pass: '動いているので販売する',
      keep: '問題ないので販売を続ける',
      allow: '販売してよい（続けて動作を確認する）',
      stop: '販売しない',
    },
    /** 売らないと決めるとき。 */
    stop: {
      because: '理由（開発者に伝えます）',
      choose: '選んでください',
      other: 'そのほか（下に、修正する点を書く）',
      advice: '修正する点（開発者に伝えます）',
      adviceHint:
        '開発者の画面とメール、AIに貼り付ける文に、そのまま表示されます。理由を選べば、空欄でも構いません',
    },
    /** 通報と「使えない」に届いた、わけごとの人数と一言。 */
    count: (reason: string, people: number) => `${reason}: ${people}人`,
    older: (count: number) => `ほか${count}件`,
    hidden: (count: number) => `古いコメント${count}件は、件数が多いため表示していません`,
    holds: {
      reasons: {
        many_sales: '短期間に集中して売れた分',
        one_member: '1人が短期間に続けて買った分',
        stopped: '販売を止めたゲームの売上',
      } satisfies Record<HoldReason, string>,
      count: (reason: string, count: number) => `${reason}: ${count}件`,
      people: (people: number) => `買った人は${people}人です。決めるまで、振込に含めません`,
      stopped: '現在は販売を止めています',
      release: '振り込んでよい',
      refund: 'すべて返金する（200件ずつ）',
    },
    banks: {
      states: {
        requested: '口座の変更の申し込みがありました',
        entered: '承認した申し込みの、新しい口座が登録されました',
        held: 'まだ確認していない口座に変わりました',
        reopened: '口座の再入力を待っています',
      },
      verified: (name: string | null) => `本人確認の名前: ${name ?? '分かりません'}`,
      asked: (name: string) => `申し込みの名義: ${name}`,
      holder: (name: string | null) => `現在の口座の名義: ${name ?? '分かりません'}`,
      account: (value: string | null) => `現在の口座: ${value ?? '分かりません'}`,
      notes: {
        requested:
          'この人への振込は止まっています。登録のメールとは別の方法でも、本人に確認してください。承認すると、7日間だけ口座を変更できます。登録済みのパスキーは消えます',
        reopened:
          'この人への振込は止まっています。新しい口座が登録されると、もう一度ここに表示されます。現在の口座が本人のものだと確認できたら、「この口座に振り込んでよい」を押してください',
        entered:
          'この人への振込は止まっています。銀行の名前と下4桁を、登録のメールとは別の方法で本人に確認してから、「この口座に振り込んでよい」を押してください。違うときは、再入力を依頼してください',
        held: 'この人への振込は止まっています。銀行の名前と下4桁を、登録のメールとは別の方法で本人に確認してから、「この口座に振り込んでよい」を押してください。違うときは、再入力を依頼してください',
      },
      hasLeft:
        '退会した人です。残りの振込は止まっていて、口座の再入力は依頼できません。現在の口座が本人のものだと確認できたときだけ、「この口座に振り込んでよい」を押してください',
      allow: '変更を承認する',
      deny: '断る',
      release: 'この口座に振り込んでよい',
      reopen: '再入力を依頼する',
    },
    flags: {
      people: (people: number) => `${people}人から通報がありました`,
      note: (reason: string, comment: string, product: string | null) =>
        `${product ? `[${product}] ` : ''}${reason}${comment ? `: ${comment}` : ''}`,
      member: '会員',
      stop: '販売を止める',
      fine: '対応済みにする',
    },
    reports: {
      people: (people: number) => `買った${people}人から連絡がありました`,
      verdicts: {
        works: '再確認では動いていました',
        broken: '再確認で、動かないと分かりました',
      },
      /** 人に回ってきたわけ。 */
      causes: {
        ...reviewCauses,
        still_broken:
          '自動の確認では動いていましたが、使い方を試しても「まだ使えない」と連絡がありました',
        found_broken: '一度「動いている」と返信しましたが、そのあと運営が動かないと判断しました',
        doubted:
          '動く商品への「使えない」が続いているか、購入を止めている人からなので、自動では確認していません',
        by_hand: '自動の返金を使わない設定です',
        no_record:
          '「動かない」と出ましたが、この人が買う前と買った後で変化がなかったという記録がありません',
        over_order: '自動で返金できる1件あたりの上限を超えています',
        over_member: 'この人への自動の返金が、上限の件数に届いています',
        over_game: 'このゲームの自動の返金が、今日の上限に届きました',
        over_day: 'サービス全体の自動の返金が、今日の上限に届きました',
        paid_out: '売上を開発者に振り込み済みか、振込の手続き中です',
        payout_draft:
          '売上が確認待ちの振込に入っています。先に返金すると、この売上の分は、次の振込から差し引きます',
        order_changed: '確認している間に、注文の状態が変わりました',
        refund_failed: '決済会社に依頼しましたが、返金できませんでした',
        refund_returned: '返金しましたが、買った人に届かず、お金が戻ってきました',
        broken_after_person:
          '前に運営が「動いている」と判断した商品なので、自動では返金していません',
      } as Record<string, string | undefined>,
      note: (symptom: string, comment: string) => `「${symptom}」 ${comment}`,
      later: (count: number) => `ほかに${count}件あります。これに対応すると表示されます`,
      again: 'もう一度確認する',
      refund: '動かないので返金して止める',
      courtesy: 'この人だけ使えない（販売は続ける）',
      close: '動いていると伝えて対応を終える',
    },
    review: '確認済みにする',
    openOrder: '注文を見る',
  },

  orders: {
    title: '注文と返金',
    hint: '注文番号、会員番号、決済会社の番号、メールアドレス',
    columns: ['日時', '商品', 'ゲーム', '金額', '状態', '番号', ''],
    states: {
      created: '支払い前',
      checking: '確認中（まだ引き落としていません）',
      paid: '支払い済み',
      canceled: 'キャンセル',
      refunded: '返金済み',
      disputed: '申し立ての途中',
    } as Record<string, string | undefined>,
    test: 'テスト',
    countries: (from: string, card: string | null) =>
      `接続元: ${from}${card ? `、カード: ${card}` : ''}`,
    refused: {
      paid_after_cancel: '取り消し後だった',
      already_owned: 'すでに持っている商品だった',
      paid_after_stop: '購入か販売を止めたか、その国での販売を終えた後だった',
      over_limit: '月の上限を超える',
      card_country: '販売していない国のカードだった',
      card_unknown: 'カードの発行国か番号が分からない',
      card_limit: '1枚のカードで払える月の上限を超える',
      card_stopped: '申し立てを受けて止めたカードだった',
      saved_card:
        '保存したカードで、本人確認か、使ってよいブラウザか、1日の回数の決まりを満たさなかった',
      card_later: '止めてあるカードを見分けられず、すべてのカードを断っていた',
      expired: '引き落とす前に、カード会社の承認の有効期限が切れた',
      unusable: '確認したところ、使えない商品だった',
      warned: '不正利用の警告か申し立てが届いた',
      left: '買った人が退会した',
      by_operator: '運営が取り消した',
    } satisfies Record<RefusedReason, string>,
    notCharged: (reason: string) => `引き落としなし: ${reason}`,
    refund: '全額を返金する',
    refundAgain: 'もう一度返金を依頼する',
    allowCard: 'カードの停止を解除する',
    allowCardFor: (orderId: string) => `申し立てのあった注文: ${orderId}`,
    restore: '誤りだったので、開発者に受け取り分を戻す',
    /** 決済会社からの返金が届かないとき。 */
    otherRefund: {
      label: 'ほかの方法で返金したと記録する',
      method: '返金方法',
      choose: '選んでください',
      hint: '決済会社の画面で返金が済んでいないことを確認し、お金を送った後で記録してください。商品は使えなくなり、買った人にお知らせします。この操作は取り消せません。口座の番号や名前は、どこにも書かないでください',
    },
    methods: {
      bank_transfer: '銀行振込',
      registered_mail: '現金書留',
      other: 'そのほか',
    } satisfies Record<RefundMethod, string>,
    refundedBy: (method: string) => `返金済み（${method}）`,
    /** 状態の欄に、「支払い済み」の代わりに出す。 */
    refundStates: {
      requested: '返金の手続き待ち（次の12時12分に、決済会社へ依頼します）',
      next_day: '返金の手続き待ち（今日の上限に届いたので、次の日に依頼します）',
      signature: '返金の承認待ち',
      by_hand: '返金できません（30日の損の上限を超えています。決済会社の画面で返金してください）',
      dispute: '返金を中止（申し立ての途中）',
      stalled: '返金の手続きが遅れています',
      sent: '返金を依頼済み（結果待ち）',
      overdue: '返金を依頼済み（結果が未着）',
    } as Record<string, string | undefined>,
  },

  games: {
    title: 'ゲーム',
    hint: 'ゲームか開発者の名前か番号',
    columns: ['ゲーム', '開発者', '販売', '月の上限', '番号', ''],
    selling: '販売中',
    notReady: '振込先の登録待ち',
    closed: '開発者が販売をやめた',
    stopped: (reason: string) => `停止中: ${reason}`,
    noLimit: 'なし',
    stop: '販売を止める',
    resume: '販売を再開する',
    changeLimit: '上限を変える',
    limit: '1か月に売れる上限（円）',
    sameBank: (names: string[]) =>
      `今月、同じ口座を使った開発者: ${names.slice(0, 10).join('、')}${names.length > 10 ? ' ほか' : ''}`,
    limitHint: '空欄にすると、上限がなくなります',
  },

  members: {
    title: '会員',
    hint: '会員番号かメールアドレス',
    ask: '1人ずつ検索します。一覧は表示しません',
    columns: ['メールアドレス', '登録した日', '状態', '購入', '番号', ''],
    active: '利用中',
    suspended: '停止中',
    can: 'できる',
    blocked: '停止中',
    deleted: '退会済み',
    block: '購入を止める',
    unblock: '購入を再開する',
    reveal: 'アドレスを見る',
    suspend: '会員を停止する',
    resume: '会員を再開する',
    suspendEffects: [
      'ログインできなくなり、ログイン中の端末もすぐに使えなくなります',
      '新しい購入ができなくなります',
      '買った商品が、すべてのゲームで使えなくなります',
    ],
    resumeEffect: 'もう一度ログインすると、買った商品を元どおり使えます',
    stillSelling:
      'この会員は開発者です。会員を停止しても、次のゲームの販売と振込は止まりません。必要なら「ゲーム」の画面で止めてください',
  },

  countries: {
    title: '販売する国',
    lead: 'ここにない国では販売しません。税とガチャの規制を確認した国から追加してください。販売をやめても、すでに買った商品は使えます',
    columns: ['国', '商品', 'ガチャ', '守ること', '変更日', ''],
    open: '販売する',
    closed: '販売しない',
    add: '国を追加',
    newCountry: '新しい国',
    change: '変更する',
    code: '国の記号',
    codeHint: '2文字の英字。日本は JP、アメリカは US',
    sells: '商品を販売する',
    sellsGacha: 'ガチャも販売する',
    conditions: '守ること',
    conditionsHint:
      '18歳未満に販売しない、提供割合を表示する、など。メモなので、処理には使いません',
  },

  stops: {
    title: '全体の停止',
    lead: '決済や抽選に不具合が見つかったときに使います。止めても、持ち物の確認、返金、振込は動きます',
    columns: ['止めるもの', '止めるとどうなるか', '状態', ''],
    targets: {
      purchases: {
        name: 'すべての購入',
        note: '注文も支払いも始められません。開いている支払いの画面は1分ほどで閉じ始めます。閉じる前に支払われた分は「要対応」に表示されます。自分のパソコンでのテスト購入はできます',
      },
      signups: {
        name: '開発者の新しい登録',
        note: '新しい人は開発者として登録できません。登録済みの人の販売は続きます',
      },
    },
    running: '稼働中',
    stopped: (since: string) => `${since}から停止中`,
    stop: '止める',
    resume: '再開する',
    /** 要対応の上に出す。 */
    notice: (names: string) => `停止中: ${names}`,
  },

  /** 上限のために待っている返金。 */
  refunds: {
    title: '待っている返金',
    lead: '1日の上限に届いて次の日に回った返金と、承認が必要な返金です。承認すると、次の12時12分にまとめて決済会社へ依頼します',
    columns: ['決めた日', '商品', 'ゲーム', '金額', '', ''],
    loss: (amount: string) => `サービスの損 ${amount}`,
    approve: '承認の画面を開く',
    about: (count: number) => `${count}件の返金`,
    approved: '返金を承認しました',
    waiting: '次の12時12分に、記録を確認してから返金します。操作は不要です',
    lost: 'この承認は使えません。「待っている返金」から、もう一度承認の画面を開いてください',
  },
  payouts: {
    title: '精算と振込',
    columns: ['作った日', '開発者', '売上', '振り込む額', '状態', ''],
    states: {
      draft: '確認待ち',
      approved: '振込の手続き中',
      paid: '振込済み',
      failed: '失敗',
    },
    withFees: (amount: string, fees: string[]) => `${amount}（${fees.join('、')}）`,
    payoutFee: (amount: string) => `振込の費用${amount}を差し引き`,
    returnFee: (amount: string) => `返金した分の決済の手数料${amount}を差し引き`,
    returnFeeBack: (amount: string) => `前に引いた返金の手数料${amount}を返却`,
    accountNotReady: '振込先が使えない状態です',
    approve: '承認の画面を開く',
    retry: 'もう一度、承認の画面を開く',
    register: '承認用のパスキーを登録する',
    approved: '承認しました',
    lost: 'この承認は使えません。「精算と振込」から、もう一度承認の画面を開いてください',
    waiting: '毎日12時過ぎに、記録を確認してから振り込みます。操作は不要です',
    neverChecked:
      'まだ一度も記録を確認していません。振込の処理が動くまで、返金も振込も行われません',
    checked: (at: string) => `最後に記録を確認した日時: ${at}`,
    stopped: (at: string) =>
      `記録が合わないため、すべての振込を止めています（${at}に確認）。運営に届いたメールを確認してください`,
    notes: {
      wait: '振込先が初めてか前回と違うか、返金を戻した売上が含まれているため、1日おいてから振り込みます',
      refund: '決済会社での返金が、まだ記録に入っていないため、待っています',
      amount: '振込額の計算が合わないため、待っています。運営に届いたメールを確認してください',
      returning: '前回の振込のお金を、サービスに戻しています。戻ってから振り込みます',
      earlier:
        '同じ注文の入った振込を先に送るため、待っています。「要対応」に、先に送る振込が出ています',
      limit:
        '30日の損の上限に届くため、待っています。古い損が30日を過ぎて、収まるようになったら振り込みます',
      too_big:
        'この振込だけで、30日の損の上限を超えます。待っても進まないため、手順書の「返金と振込のプログラム」に沿って対応してください',
      approval: '決められた人のパスキーでの承認ではありません。もう一度承認してください',
      differs: '承認した内容と、現在の記録が違います。金額を確認し、もう一度承認してください',
      bank: '承認した後に口座が変わったか、使えなくなっています。口座を確認し、もう一度承認してください',
      shortage:
        '承認した後の返金で、売上が足りなくなりました。不足額を確認し、もう一度承認してください',
    },
    hasStopped: '販売を止めているゲームの売上が含まれています。承認する前に確認してください',
    banks: {
      changed: '前回の振込の後に、口座が変わっています。承認する前に確認してください',
      held: '口座が本人のものか確認するまで、振り込めません。「要対応」で決めてください',
    },
  },

  logs: {
    title: '操作の記録',
    lead: '新しい順に200件を表示します。削除や修正はできません',
    columns: ['日時', '操作した人', '操作', '対象', '内容'],
    who: {
      operator: (name: string) => `運営 ${name}`,
      developer: (name: string) => `開発者 ${name}`,
      key: (hint: string) => `秘密鍵 ${hint}`,
      system: () => '自動',
    },
    actions: {
      'game.created': 'ゲームを登録した',
      'game.sites_changed': 'サイトを変えた',
      'game.catalog_changed': '商品を変えた',
      'game.guide_renewed': 'AIに渡す説明のURLを作り直した',
      'item.keys_taken': '有料のファイルを守る鍵を使った',
      'game.status_changed': 'ゲームの状態を変えた',
      'game.sales_stopped': '販売を止めた',
      'game.site_listed': '危険なサイトの一覧に載った',
      'game.sales_resumed': '販売を再開した',
      'game.payout_released': '保留の売上を、振り込んでよいと決めた',
      'game.held_sales_refunded': '保留の売上の返金を依頼した',
      'key.created': '秘密鍵を作った',
      'key.revoked': '秘密鍵を止めた',
      'key.exposed': '公開された秘密鍵を断った',
      'member.status_changed': '会員の状態を変えた',
      'member.purchases_blocked': '会員の購入を止めたか、再開した',
      'member.email_viewed': 'メールアドレスを見た',
      'order.refund_requested': '返金を依頼した',
      'order.refunded_otherwise': 'ほかの方法で返金したと記録した',
      'order.share_restored': '返金した分の受け取り分を、開発者に戻した',
      'card.allowed': '申し立てで止めたカードを、また使えるようにした',
      'country.sales_changed': '販売する国を変えた',
      'service.stopped': 'サービス全体で止めた',
      'service.resumed': 'サービス全体で再開した',
      'service.keys_replaced': '失くした鍵を作り直した',
      'developer.sales_limit_changed': '月の上限を変えた',
      'developer.payout_account_changed': '振込先の状態が変わった',
      'developer.bank_changed': '振込先の口座が変わった',
      'developer.bank_change_requested': '口座の変更を申し込んだ',
      'developer.bank_change_canceled': '口座の変更の申し込みを取り消した',
      'developer.bank_change_allowed': '口座の変更を承認した',
      'developer.bank_change_reopened': '口座の再入力を依頼した',
      'developer.bank_change_denied': '口座の変更を断った',
      'developer.bank_change_released': '変わった口座への振込を承認した',
      'developer.passkey_added': '開発者がパスキーを追加した',
      'developer.closed': '開発者が販売をやめた',
      'developer.reopened': '開発者が販売を再開した',
      'refund.approved': '返金をまとめて承認した',
      'payout.approved': '振込を承認した',
      'payout.retried': '振込をもう一度承認した',
      'payment.reviewed': '支払いを確認済みにした',
      'order.reviewed': '注文を、返金不要と判断した',
      'mail.retried': 'メールを再送信した',
      'mail.reviewed': '送信できなかったメールを確認済みにした',
      'product.check_passed': '商品が動くと確認した',
      'product.check_stopped': '動かない商品を止めた',
      'product.check_repeated': '自動の確認をやり直した',
      'product.check_cleared': '販売してよい商品と判断した',
      'product.check_objected': '開発者が「動いています」と返答した',
      'game.flags_settled': '通報に対応した',
      'product.reports_settled': '「使えない」に対応した',
      'operator.signed_in': 'ログインした',
      'operator.removed': '運営の人を外した',
    } satisfies Record<AuditAction, string> as Record<string, string | undefined>,
    fields: {
      ...{ amount: '金額', limit: '上限', attempt: '何回目' },
      ...{ status: '状態', blocked: '購入', name: '名前', origin: 'サイト', before: '前' },
      ...{
        after: '後',
        listingUrl: '一覧に載せるページ',
        changes: '商品',
        hint: '鍵の最後の4文字',
      },
      ...{ provider: '会社', eventId: '通知の番号', keyId: '鍵の番号', letter: 'メール' },
      ...{ country: '国', sells: '商品', sellsGacha: 'ガチャ', conditions: '守ること' },
      target: '止めるもの',
      ...{ product: '商品', count: '件数', failed: '依頼できなかった件数', answer: '判断' },
      method: '返金方法',
      reason: '理由',
      by: '外した人',
      ...{ games: 'ゲーム', itemKeys: '作り直した鍵', restorable: '元に戻した鍵' },
      ...{ products: '止めた商品', cards: '聞き直したカード', round: '新しい鍵の目印' },
    } as Record<string, string | undefined>,
    values: {
      ...{ true: '止めた', false: '再開した' },
      ...{ purchases: 'すべての購入', signups: '開発者の新しい登録' },
      ...{ broken: '動かない', courtesy: 'この人だけ使えない', works: '動いている' },
      ...{ incomplete: '登録の途中', ready: '使える', restricted: '再確認中' },
      ...{ active: '使える', suspended: '停止中' },
      ...checkReasons,
    } as Record<string, string | undefined>,
    noLimit: 'なし',
    refunds: { yes: 'した', no: 'していない' },
  },
};

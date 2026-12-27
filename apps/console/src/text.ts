/** 管理画面の文。言葉を足すときは、同じ形の表をもう1つ作る。 */
import { ja as windowText } from '@game-api/window/text';

export const text = {
  ...windowText,
  login: { ...windowText.login, title: ({ name }: { name: string }) => `${name}の管理画面` },
  copy: 'コピー',
  copied: 'コピーしました',
  cancel: 'やめる',
  logout: 'ログアウト',
  menu: '開発者メニュー',

  register: {
    title: '開発者として登録する',
    lead: '招待も審査もありません。すぐにテスト購入まで試せます',
    name: '開発者の名前',
    nameHint: '本名でなくて構いません',
    submit: '登録する',
  },

  games: {
    title: 'ゲーム',
    add: 'ゲームを登録',
    missing: 'このゲームは見つかりません',
    columns: ['名前', 'サイト', '組み込み'],
    noSite: '未登録',
    tested: 'テスト購入ができました',
    untested: 'まだ',
  },

  site: {
    addTitle: 'ゲームを登録',
    title: 'ゲームのサイト',
    name: 'ゲームの名前',
    url: '公開しているURL',
    urlHint: 'ファイルを上げる必要はありません。まだ公開していなければ、空のままで進めます',
    snippet: 'この1行をゲームのHTMLに足す',
    snippetLater: '登録すると、ゲームのHTMLに足す1行が出ます',
    terms: 'このサイトの規約で、外部の課金を付けてよいことを確かめました',
    save: '保存して課金要素を作る',
    check: '保存して確かめる',
    result: '確認の結果',
    verified: 'このサイトで買えます',
    verifiedDetail: (origin: string) => `${origin} にある、このゲームの購入を受け付けます`,
    waiting: 'まだ確かめられていません',
    waitingDetail:
      '1行を入れて公開してから「保存して確かめる」を押してください。手元で試すだけなら、このままで構いません',
    notSelling: 'まだ本物のお金では売れません',
    notSellingDetail: '「販売と振込」で振込先を登録すると、自動で売れるようになります',
    noSite: 'サイトはまだ登録されていません',
    noSiteDetail: '手元の http://localhost では、登録しなくてもテスト購入ができます',
  },

  products: {
    title: '課金要素',
    add: '追加',
    none: 'まだ課金要素がありません',
    columns: ['名前', '種類', '価格', 'ID', 'コード'],
    grant: 'アンロック',
    gacha: 'ガチャ',
    code: 'コードを見る',
    edit: '編集',
  },

  selling: {
    title: '販売と振込',
    states: {
      none: {
        title: 'まだ販売を始めていません',
        detail:
          'テスト購入は、このままで試せます。本物のお金で売るには、振込先と本人確認を登録してください',
        action: '振込先を登録する',
      },
      incomplete: {
        title: '登録の途中です',
        detail: '残りの項目を入れると、自動で売れるようになります',
        action: '続きを入れる',
      },
      ready: {
        title: '販売できます',
        detail: '公開したサイトで、本物のお金で売れます',
        action: null,
      },
      restricted: {
        title: '振込先を確かめ直しています',
        detail: '足りない情報を入れるまで、新しい購入は止まります。買った人は使い続けられます',
        action: '情報を直す',
      },
    },
    limit: (limit: string) =>
      `はじめは、1か月に${limit}まで売れます。問題がなければ、1回目の振込のあとに外れます`,
    formFailed: '入力欄を出せませんでした。時間をおいて、もう一度お試しください',
    payouts: '振込',
    payoutsNote:
      '売上の8割が受け取り分です。売れた月の翌月末に振り込み、受け取り分が5,000円になるまでは次の月に繰り越します',
    none: 'まだ振込はありません',
    columns: ['日付', '売上', '受け取り分', '状態'],
    payoutStates: {
      draft: '確認中',
      approved: '振込の手続き中',
      paid: '振り込みました',
      failed: '振り込めませんでした',
    },
  },

  product: {
    addTitle: '課金要素を追加',
    editTitle: '課金要素を編集',
    save: '保存してコードを見る',
    stop: '販売を止める',
    stopConfirm: '本当に止める（買った人は使い続けられます）',
    grantDetail: '一度買うと、ずっと使える',
    gachaDetail: (service: string) => `中身を${service}が抽選する`,
    name: '名前',
    id: 'ID',
    idHint: 'コードで使う名前です。半角の小文字と数字で書き、後から変えられません',
    price: '値段（円）',
    priceHint: (minimum: number) => `${minimum}円からです`,
    single: '1回の値段（円）',
    singleHint: (minimum: number) =>
      `1回の支払いは${minimum}円からなので、安いときはまとめ引きで売ります`,
    tooCheap: 'この値段では売れません',
    contents: '中身と提供割合',
    total: (percent: number) => `合計 ${percent}%`,
    contentName: '中身の名前',
    contentId: '中身のID',
    percent: '割合（%）',
    addContent: '中身を足す',
    removeContent: '外す',
    preview: '買う人に見える画面',
    previewNote: (service: string) =>
      `この画面は${service}が出します。提供割合の表示も自動なので、ゲーム側で作るものはありません。`,
    warningTitle: '改造で開けられることがあります',
    warning: (service: string) =>
      `買った記録は${service}が守ります。ただ「持っていたら開く」の判定は遊ぶ人のブラウザで動くので、詳しい人は書き換えて買わずに開けます。対戦や順位に効くものは売れません。`,
    unnamed: '（名前）',
    duplicated: (id: string) => `${id} は、もう別の課金要素で使っています`,
    duplicatedContent: '中身のIDが重なっています',
  },

  code: {
    title: ({ name }: { name: string }) => `${name}をゲームに付ける`,
    forAi: 'AIで作っている人: これを貼るだけ',
    forAiCopy: 'AIに渡す説明をコピー',
    forAiNote:
      'ゲームに登録した課金要素が、すべて入っています。商品を変えたら、もう一度コピーして渡してください。',
    byHand: '自分で書く人: 2行',
    first: '1. ゲームのHTMLに足す（最初だけ）',
    second: '2. ボタンを押したところに足す',
    done: '組み込みできています',
    doneDetail: (at: string) => `最初のテスト購入: ${at}。お金は動いていません。`,
    waiting: 'まだテスト購入がありません',
    waitingDetail:
      'ゲームを http://localhost で開いて買ってみてください。テスト購入になり、お金は動きません。',
    reload: 'もう一度確かめる',
    gachaResult: '引いた順の [{ id, name }]。やめたら空の配列',
    grantResult: '使えるようになったときの処理',
  },
};

/** 管理画面の文。言葉を足すときは、同じ形の表をもう1つ作る。 */
import { ja as windowText } from '@game-api/window/text';

export const text = {
  ...windowText,
  login: { ...windowText.login, title: ({ name }: { name: string }) => `${name}の管理画面` },
  copy: 'コピー',
  copied: 'コピーしました',
  cancel: 'やめる',
  /** 2027-01-31 の形の日付。 */
  day: (date: string) => {
    const [year, month, day] = date.split('-').map(Number);
    return `${year}年${month}月${day}日`;
  },
  logout: 'ログアウト',
  logoutFailed: 'まだログアウトできていません。もう一度押してください。',
  menu: '開発者メニュー',

  register: {
    title: '開発者として登録する',
    lead: '招待も審査もありません。すぐにテスト購入まで試せます',
    name: '開発者の名前',
    nameHint: '本名でなくて構いません',
    submit: '登録する',
    /** 前に、規約へのリンクが入る。 */
    agree: 'に同意して登録します',
    terms: '利用規約',
  },

  stopped: {
    title: '販売を止めています',
    causes: {
      reports: 'カード会社からの申し立てや警告が続いたため、自動で止まりました',
      operator: '運営が確かめるために止めました',
    },
    detail: '再開するまで、新しく買えません。前に買った人はそのまま使え、テスト購入もできます',
    contact: (contact: string) => `再開についての問い合わせ先: ${contact}`,
  },

  games: {
    title: 'ゲーム',
    list: 'ゲームの一覧',
    add: 'ゲームを登録',
    missing: 'このゲームは見つかりません',
    columns: ['名前', 'サイト', 'ゲームに付いたか', '販売'],
    stopped: '止まっています',
    closed: 'やめています',
    sales: {
      none: 'まだ',
      incomplete: '振込先の登録の途中',
      ready: 'できます',
      restricted: '振込先を確かめ直しています',
    },
    noSite: '未登録',
    tested: 'テスト購入ができました',
    untested: 'まだ',
  },

  site: {
    addTitle: 'ゲームを登録',
    title: 'ゲームのサイト',
    name: 'ゲームの名前',
    url: '公開しているURL',
    urlHint:
      'ファイルを上げる必要はありません。まだ公開していなければ、空のままで進めます。ほかの人のゲームと同じアドレスに並ぶ投稿サイトより、自分だけのアドレスのほうが安全です',
    snippet:
      '自分で書く人: まだ無ければ、この1行をゲームのHTMLに足す（AIに説明を渡した人は要りません）',
    copyProblem: 'この文をAIに渡す（コピー）',
    terms: 'このサイトの規約で、外部の課金を付けてよいことを確かめました',
    save: '保存して商品を作る',
    check: '保存して確かめる',
    result: '確認の結果',
    verified: 'このサイトで買えます',
    verifiedDetail: (origin: string) => `${origin} にある、このゲームの購入を受け付けます`,
    shared: 'ほかの開発者のゲームも、同じアドレスにあります',
    sharedDetail: (origin: string) =>
      `${origin} にあるほかのゲームから、遊ぶ人の持ち物や、暗号化した有料のファイルの中身を読まれることがあります。守りたいときは、自分だけのアドレスで公開してください。勝手に買われることはありません`,
    waiting: 'まだ確かめられていません',
    waitingDetail:
      '1行を入れて公開してから「保存して確かめる」を押してください。手元で試すだけなら、このままで構いません',
    notSelling: 'まだ本物のお金では売れません',
    notSellingDetail: '「販売と振込」で振込先を登録すると、動作を確かめた商品から売れます',
    noSite: 'サイトはまだ登録されていません',
    noSiteDetail: '自分のパソコンの中（http://localhost）では、登録しなくてもテスト購入ができます',
  },

  products: {
    title: '商品',
    add: '追加',
    none: 'まだ商品がありません',
    guide: 'AIに渡す説明には、売っている商品がすべて入っています',
    columns: ['名前', '種類', '価格', '状態', ''],
    selling: '販売中',
    stopped: '止めている',
    gameStopped: 'ゲームごと止まっています',
    resume: 'もう一度売る',
    grant: '買い切り',
    gacha: 'ガチャ',
    code: 'ゲームに付ける',
    edit: '編集',
  },

  /** 品が本当に動くかの確認。 */
  check: {
    states: {
      untested: 'テスト購入待ち',
      no_site: 'サイトの確認待ち',
      waiting: '確かめています',
      passed: '販売中',
      broken: '直す所あり',
      hint: '確かめ方の記入待ち',
      review: '運営が確認中',
    },
    /** 振込先をまだ登録していないとき。 */
    ready: '動作の確認ずみ',
    /** 確かめるのを待っている間、状態の欄に出す。 */
    startsAt: (time: string) => `${time}ごろから確かめます`,
    queued: 'まもなく確かめます',
    limited: (name: string) => `「${name}」を、運営がもう一度見ています`,
    untilCauses: {
      changed: '前と中身が変わり、自動では確かめきれませんでした。',
      reported: '買った人から「使えない」と知らせが届きました。',
    },
    until: (at: string) =>
      `${at}までに確認が終わらないと、いったん販売を止めます。いまは、そのまま売れています`,
    mayKeep: (name: string) => `「${name}」は、返金したあとも使えるかもしれません`,
    mayKeepDetail:
      '売れています。止めることはありません。「買った」ことをゲームに保存していると、返金したあとも使えてしまいます。下の文をゲームを作っている AI に貼ると、確かめて直せます。点数や個数を保存しているだけなら、直さなくて構いません',
    exposed: (name: string) => `「${name}」の有料のファイルが、買わなくても開けます`,
    exposedDetail: (files: string[]) =>
      `暗号化する前のファイルが、サイトに残っています（${files.join('、')}）。URL を知っている人は、買わなくても中身を見られます。販売は、そのまま続いています。下の文をゲームを作っている AI に貼り、直したゲームを公開してください`,
    dismiss: '確かめたので、もう出さない',
    advice: (text: string) => `直すところ: ${text}`,
    lead: '新しい品は、テスト購入を1回すると自動で動きを確かめ、動くと分かってから売り始めます。続けて試した品は、まとめて確かめます',
    title: (name: string, hasPassed: boolean) =>
      hasPassed ? `「${name}」の販売を止めました` : `「${name}」はまだ売れません`,
    reviewing: '運営が確かめています。結果が出るまで、お待ちください',
    others: (names: string[]) =>
      `${names.map((name) => `「${name}」`).join('')}は、そのまま売れています。`,
    checked: (at: string, byPerson: boolean) =>
      `${at}に${byPerson ? '運営が' : '自動で'}確認。直して公開すると、もう一度確かめます。すぐに確かめたいときは、下のボタンを押してください`,
    pending: '順番が来たら、もう一度確かめます',
    notes: {
      tomorrow: '今日の確認の回数を使い切りました。明日、自動で確かめます',
      page_unreachable:
        'ゲームのページを開けませんでした。公開されているか、確かめてください。しばらくして、もう一度見に行きます',
      too_large: 'ゲームが大きいので、自動では確かめられません。ゲームの不具合ではありません',
      unseen_parts:
        'よそのサイトの部品か、ゲームのサーバーを使っているので、自動では動きを確かめきれませんでした',
      same_content:
        '前に確かめたときから、ゲームのページが変わっていません。直したものを公開してから、もう一度押してください',
    },
    copyFix: 'AIに渡す直し方をコピー',
    again: 'もう一度確かめる',
    object: '正しく動いている',
    objectToBan: '売ってよい品なので、見直しを頼む',
    hint: {
      detail:
        '自動では、効き目を確かめきれませんでした。どこを見れば分かるかを、1行で書いてください。',
      label: '確かめ方',
      example: '例: 倉庫のボタンを押すと、「広さ 20」と出ます（買う前は 10）',
      submit: 'これで確かめる',
    },
  },

  /** 登録ずみの振込先と、替える手続き。 */
  bank: {
    title: '振込先の口座',
    lead: '口座を替えるときは、この端末のパスキー（指紋、顔、画面ロックなど）で本人と確かめます',
    offer:
      'この端末のパスキーを登録しておくと、あとで運営を待たずに口座を替えられます。ログインだけで登録できるのは、口座を入れてから1日の間、このブラウザだけです。登録しなくても売れます',
    skip: 'パスキーを登録せずに口座を替えたいとき',
    noPasskey:
      'メールを盗まれても口座を替えられないように、替えるときは運営の確認が必要です。口座を入れてから1日を過ぎたか、別のブラウザでも登録の欄を開いていたときは、パスキーを登録できません',
    states: {
      requested:
        '運営が、本人からの申し込みか確かめています。決まるまで、振込を止めています。受け取り分は減りません',
      allowed:
        '口座を替えられます。7日以内に、申し込みに書いた名義の口座を入れてください。運営がもう一度確かめるまで、振込を止めています',
      reopened:
        'いまの口座は、本人のものと確かめられませんでした。口座を入れ直してください。運営がもう一度確かめるまで、振込を止めています',
      held: '口座が替わったので、本人の口座か運営が確かめています。終わるまで、振込を止めています。受け取り分は減りません',
    },
    contact: (address: string) =>
      `口座を替えた覚えがないときは、すぐに ${address} へお知らせください`,
    change: 'パスキーで確かめて口座を替える',
    enter: '新しい口座を入れる',
    entering: '新しい口座を入れたら、下の「入力を終えた」を押してください',
    entered: '入力を終えた',
    cancel: '申し込みを取り消す',
    add: 'この端末のパスキーを登録する',
    addMore: 'パスキーを足す',
    count: (count: number) => `登録したパスキー: ${count}個`,
    lost: 'パスキーが使えないとき',
    askLead:
      '運営に申し込むと、本人か確かめてから、口座を替えられるようにします。決まるまで、振込は止まります',
    holder: '新しい口座の名義',
    holderHint: '通帳のとおりにカナで書いてください。口座番号は書かないでください',
    ask: '運営に申し込む',
    asking: {
      canceled: '確認をやめました。もう一度押すと、続けられます',
      failed:
        'この端末では、パスキーを使えませんでした。登録した端末で試すか、運営に申し込んでください',
    },
    adding: {
      canceled: '登録をやめました。もう一度押すと、続けられます',
      failed: 'この端末では、パスキーを作れませんでした。別の端末でお試しください',
      known: 'この端末は、もう登録されています',
    },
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
        detail: '残りの項目を入れると、動作を確かめた商品から売れます',
        action: '続きを入れる',
      },
      ready: {
        title: '販売できます',
        detail: '公開したサイトで、動作を確かめた商品を、本物のお金で売れます',
        action: null,
      },
      restricted: {
        title: '振込先を確かめ直しています',
        detail: '足りない情報を入れるまで、新しい購入は止まります。買った人は使い続けられます',
        action: '情報を直す',
      },
    },
    closed: {
      title: '販売をやめています',
      detail: '新しくは買えません。前に買った人は、そのまま使えます',
      action: '販売を再開する',
      elsewhere: '再開は「販売と振込」の画面でできます',
    },
    others: {
      title: 'ほかのゲームは販売できます',
      detail: '公開したサイトで、動作を確かめた商品を、本物のお金で売れます',
      action: null,
    },
    limit: (limit: string, minimum: string) =>
      `はじめは、1か月に${limit}まで売れます。${minimum}以上の振込が1回、問題なく終わると外れます`,
    formFailed: '入力欄を出せませんでした。時間をおいて、もう一度お試しください',
    needed: '用意するもの: 本人の銀行口座。本人確認の書類の写真を求められることもあります',
    month: '今月の売上',
    total: '売れた額',
    share: '受け取り分',
    remaining: '上限までの残り',
    unpaid: 'まだ振り込んでいない分',
    carried: (rest: string) => `あと${rest}たまると振り込みます。それまでは次の月に繰り越します`,
    held: (amount: string) =>
      `このうち${amount}は、運営が売れ方を確かめています。終わるまで、振込に入りません`,
    owed: '返金の分です。次の振込から引きます',
    nothingSold: '今月はまだ売れていません。テスト購入は入りません',
    soldColumns: ['商品', 'ゲーム', '売れた数', '売れた額'],
    times: (count: number) => `${count}件`,
    payouts: '振込',
    shareRule: (percent: number) => `受け取り分は、売れた額の${percent}%です`,
    minimumRule: (minimum: string) =>
      `売れた月の翌月末に振り込みます。受け取り分が${minimum}になるまでは、次の月に繰り越します`,
    closingRule: (fixed: string, percent: number) =>
      `届かないまま販売をやめるときは、振込の費用（${fixed}と、振り込む額の${percent}%）を引いた残りを振り込みます。費用に届かない残りは振り込めません`,
    refundRule: (percent: number) =>
      `品が動かなかったために返金したときは、返金した額と、戻らない決済の手数料（売れた額の${percent}%）を、まだ振り込んでいない受け取り分から引きます。足りなくても請求はしません`,
    refundFees: (amount: string) =>
      `動かなかった品を返金したときの、決済の手数料${amount}を引いてあります`,
    feesBack: (amount: string) => `前に引いた、返金の手数料${amount}を戻してあります`,
    withFees: (amount: string, fees: string[]) => `${amount}（${fees.join('、')}）`,
    payoutFee: (amount: string) => `振込の費用${amount}を引きました`,
    returnFee: (amount: string) => `返金の手数料${amount}を引きました`,
    returnFeeBack: (amount: string) => `前に引いた返金の手数料${amount}を戻しました`,
    closing: {
      title: '販売をやめる',
      detail: 'すべてのゲームで、新しく買えなくなります。前に買った人は、そのまま使えます',
      nothing: 'これから振込に回す残りはありません',
      tooSmall: (rest: string) =>
        `販売をやめている間、残りの${rest}は振り込まれません。振込の費用に届かないためです。再開すると、続きからたまります`,
      whole: (rest: string, day: string) => `残りの${rest}を、${day}に振り込む予定です`,
      reduced: (rest: string, amount: string, day: string) =>
        `残りの${rest}から振込の費用を引いた${amount}を、${day}に振り込む予定です`,
      submit: '販売をやめる',
      confirm: '本当にやめる（あとで再開もできます）',
      confirmLost: (rest: string) => `本当にやめる（残りの${rest}は振り込まれません）`,
    },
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
    addTitle: '商品を追加',
    editTitle: '商品を編集',
    save: '保存して、付け方を見る',
    stop: '販売を止める',
    stopConfirm: '本当に止める（買った人は使い続けられ、あとで再開もできます）',
    grantDetail: '一度買うと、ずっと使える',
    gachaDetail: (service: string) => `中身を${service}が抽選する`,
    name: '名前',
    id: 'ID',
    idHint: 'AIが使う名前です。そのままで大丈夫です。後からは変えられません',
    price: '値段（円）',
    priceHint: (minimum: number) => `${minimum}円からです`,
    single: '1回の値段（円）',
    singleHint: (minimum: number) =>
      `1回の支払いは${minimum}円からなので、安いときはまとめ引きで売ります。回数は自動で決まります`,
    tooCheap: (lowest: string) => `1回${lowest}から売れます`,
    contents: '中身と出る割合',
    total: (percent: number) => `合計 ${percent}%`,
    contentName: '中身の名前',
    contentId: '中身のID',
    percent: '割合（%）',
    addContent: '中身を足す',
    removeContent: '外す',
    preview: '買う人に見える画面',
    previewNote: (service: string) =>
      `この画面は${service}が出します。出る割合の表示も自動なので、ゲーム側で作るものはありません。`,
    warningTitle: '改造で開けられることがあります',
    warning: (service: string) =>
      `買った記録は${service}が守ります。ただ「持っていたら開く」の判定は遊ぶ人のブラウザで動くので、詳しい人は書き換えて買わずに開けます。対戦や順位に効くものは売れません。`,
    unnamed: '（名前）',
    duplicated: (id: string) => `${id} は、もう別の商品で使っています`,
    duplicatedContent: '中身のIDが重なっています',
    data: {
      head: '性能（ある場合）',
      title: '攻撃力などの性能があるとき',
      lead: 'プロンプトをAIに貼り、返ってきた答えをここに貼ると、保存した性能の書き換えを防げます。',
      copy: '1. プロンプトをコピー',
      paste: '2. AIの答えを貼る',
      answer: 'AIの答え',
      placeholder: '{ "sword": { "attack": 30 } }',
      use: 'この答えを使う',
      used: (count: number) =>
        count === 0
          ? 'この答えに性能はありませんでした。何も変えていません'
          : `${count}個の性能を読み取りました。下のボタンで保存すると、ゲームに届きます`,
      unreadable:
        '答えを読み取れませんでした。AIに「JSON だけを、もう一度返して」と頼み、返ってきた答えを貼ってください',
      unknown: (ids: string[]) =>
        `この商品にないIDがあります: ${ids.join('、')}。「1. プロンプトをコピー」からやり直してください`,
      unusable: ({ id, name }: { id: string; name: string }) =>
        `「${id}」の「${name}」は、性能の名前に使えません。AIに「性能の名前を、文字と数字と _ だけにして、数字からは始めないで、もう一度返して」と頼み、返ってきた答えを貼ってください`,
      remove: '消す',
      none: 'なし',
      after:
        '保存したら、次の画面の「AIに渡す説明」をもう一度AIに渡してください。ゲームが、ここの性能を使うようになります。変えた性能は、買った人に長くて1日で届きます。数を変えたいときは、コピーした文の終わりに「剣の攻撃力を50にして」のように書き足してください',
      stops:
        '性能を変えたり消したりすると、動くことをもう一度確かめるまで販売が止まります。同じIDのものが付く、ほかの商品も止まります',
    },
  },

  code: {
    title: ({ name }: { name: string }) => `${name}をゲームに付ける`,
    forAi: 'AIで作っている人: これを貼るだけ',
    forAiCopy: 'AIに渡す説明をコピー',
    forAiCopyEnglish: '英語でコピー',
    forAiNote:
      'ゲームに登録した商品が、すべて入っています。1回渡せば、商品ごとに渡す必要はありません。商品を変えたら、もう一度コピーして渡してください。',
    byHand: '自分で書く人: 2行',
    first: '1. ゲームのHTMLに足す（最初だけ）',
    second: '2. ボタンを押したところに足す',
    done: '組み込みできています',
    doneDetail: (at: string) => `最後のテスト購入: ${at}。お金は動いていません。`,
    waiting: 'まだテスト購入がありません',
    waitingDetail:
      '自分のパソコンの中（http://localhost）でゲームを開いて、買ってみてください。テスト購入になり、お金は動きません。開き方がわからなければ、AIに「手元で開けるようにして」と頼んでください。',
    reload: 'もう一度確かめる',
    gachaResult: '引いた順の [{ id, name }]。やめたら空の配列',
    grantResult: '使えるようになったときの処理',
  },

  /** 有料のファイルを、買った人だけが開ける形に変える。 */
  lock: {
    title: '有料のファイルを守る（使う場合だけ）',
    lead: 'ステージのデータや画像、音声を、買った人だけが開けるファイルに変えます。変えるのはこのブラウザの中です。元のファイルはどこにも送りません',
    files: 'ファイルを選ぶ',
    folder: 'フォルダごと選ぶ',
    pairing: (id: string) =>
      `ファイルの名前が景品の ID と同じなら（${id}.png など）、自動で組にします。残りは一覧から選んでください`,
    itemOf: (path: string) => `${path} を開ける景品`,
    choose: '開ける景品を選ぶ',
    leave: '守らない（そのまま使う）',
    nothing: '変えられるファイルがありませんでした。守りたい画像やデータを選んでください',
    unpaired: (path: string) => `${path} を開ける景品を選んでください`,
    tooMuch: '一度に変えられるのは、1,000個、合わせて200MBまでです。分けて選んでください',
    programs: (names: string[]) =>
      `プログラムのファイルは、この方法では守れません。外しました: ${names.slice(0, 5).join('、')}${names.length > 5 ? ` ほか${names.length - 5}個` : ''}`,
    make: '買った人だけが開ける形に変える',
    made: (count: number) => `${count}個のファイルを変えました。あと3つで終わりです`,
    save: (name: string) => `1. ${name} を保存`,
    unzip: '開くと、選んだときと同じ並びで入っています',
    place:
      '2. 元のファイルと同じ場所に入れる。元のファイルは、ゲームのフォルダの外に移して取っておく。',
    remove:
      '元のファイルを公開したままにすると、だれでも見られます。消してしまうと、元には戻せません',
    copyGuide: '3. AIに渡す説明をコピー',
    guideNote:
      'ゲームを作っているAIに貼ると、読み込み方を直します。ファイルを直したときは、ここでもう一度変えて入れ替えてください。買った人は何もしなくて大丈夫です',
  },
};

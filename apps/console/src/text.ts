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
  logoutFailed: 'ログアウトできませんでした。もう一度押してください。',
  menu: '開発者メニュー',

  register: {
    title: '開発者として登録する',
    lead: '招待も審査も不要です。登録後すぐにテスト購入を試せます',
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
      reports: 'カード会社からの申し立てや警告が続いたため、自動で止めました',
      unsafe_site:
        '登録したページが、詐欺や悪いプログラムの疑いがあるサイトの一覧に載っているため、自動で止めました。サイトが書き換えられていないかを確認してください',
      operator: '確認のため、運営が止めました',
    },
    detail:
      '再開するまで、新しい購入はできません。すでに買った人はそのまま使え、テスト購入もできます',
    contact: (contact: string) => `再開についての問い合わせ先: ${contact}`,
  },

  games: {
    title: 'ゲーム',
    list: 'ゲームの一覧',
    add: 'ゲームを登録',
    missing: 'このゲームは見つかりません',
    columns: ['名前', 'サイト', '組み込み', '販売'],
    stopped: '停止中',
    closed: '販売をやめています',
    sales: {
      none: '振込先が未登録',
      incomplete: '振込先の登録が途中',
      ready: '販売できます',
      restricted: '振込先を再確認しています',
    },
    noSite: '未登録',
    tested: 'テスト購入済み',
    untested: 'テスト購入がまだです',
  },

  site: {
    addTitle: 'ゲームを登録',
    title: 'ゲームのサイト',
    name: 'ゲームの名前',
    url: '公開しているURL',
    urlHint:
      'ファイルのアップロードは不要です。まだ公開していなければ、空欄のまま進めます。ほかの人のゲームと同じアドレスになる投稿サイトより、自分専用のアドレスのほうが安全です',
    snippet:
      '自分でコードを書く場合: この1行をゲームのHTMLに追加してください（AIに説明を渡した場合は不要です）',
    copyProblem: 'この文をAIに渡す（コピー）',
    terms: 'このサイトの規約で、外部の課金を付けてよいことを確認しました',
    save: '保存して商品の登録へ',
    check: '保存して確認する',
    result: '確認の結果',
    verified: 'このサイトで購入できます',
    verifiedDetail: (origin: string) => `${origin} で公開しているこのゲームで、購入を受け付けます`,
    shared: 'ほかの開発者のゲームが、同じアドレスで公開されています',
    sharedDetail: (origin: string) =>
      `${origin} で公開しているほかのゲームに、プレイヤーの持ち物や、暗号化した有料のファイルの中身を読まれることがあります。防ぐには自分専用のアドレスで公開してください。勝手に購入されることはありません`,
    waiting: 'まだ確認できていません',
    waitingDetail:
      'HTMLに1行を追加して公開し、「保存して確認する」を押してください。自分のパソコンで試すだけなら、このままで構いません',
    notSelling: 'まだ販売できません',
    notSellingDetail:
      '「販売と振込」で振込先を登録すると、動作を確認できた商品から販売が始まります',
    noSite: 'サイトはまだ登録されていません',
    noSiteDetail: '自分のパソコン（http://localhost）では、登録しなくてもテスト購入ができます',
  },

  products: {
    title: '商品',
    add: '追加',
    none: 'まだ商品がありません',
    guide: 'AIに渡す説明には、販売している商品がすべて入っています',
    columns: ['名前', '種類', '価格', '状態', ''],
    selling: '販売中',
    stopped: '停止中',
    gameStopped: 'ゲーム全体が停止中',
    resume: '販売を再開する',
    grant: '買い切り',
    gacha: 'ガチャ',
    code: 'ゲームに組み込む',
    edit: '編集',
  },

  /** 品が本当に動くかの確認。 */
  check: {
    states: {
      untested: 'テスト購入待ち',
      no_site: 'サイトの確認待ち',
      waiting: '確認しています',
      passed: '販売中',
      broken: '修正が必要',
      hint: '確認方法の入力待ち',
      review: '運営が確認中',
    },
    /** 振込先をまだ登録していないとき。 */
    ready: '動作確認済み',
    /** 確かめるのを待っている間、状態の欄に出す。 */
    startsAt: (time: string) => `${time}ごろに確認を始めます`,
    queued: 'まもなく確認を始めます',
    limited: (name: string) => `「${name}」を運営が再確認しています`,
    untilCauses: {
      changed: '内容が変わり、自動では確認できませんでした。',
      reported: '買った人から「使えない」と連絡がありました。',
    },
    until: (at: string) =>
      `${at}までに確認が終わらないと、いったん販売を止めます。それまでは販売が続きます`,
    mayKeep: (name: string) => `「${name}」は、返金後も使える可能性があります`,
    mayKeepDetail:
      '販売は続いており、この件で止めることはありません。「買った」という記録をゲームに保存していると、返金後も使えてしまいます。下の文をゲームを作っているAIに貼り付けると、確認して直せます。点数や個数を保存しているだけなら、直す必要はありません',
    exposed: (name: string) => `「${name}」の有料のファイルを、買わなくても開けます`,
    exposedDetail: (files: string[]) =>
      `暗号化する前のファイルがサイトに残っています（${files.join('、')}）。URLを知っている人は買わなくても中身を見られます。販売は続いています。下の文をゲームを作っているAIに貼り付け、直したゲームを公開してください`,
    dismiss: '確認済みにする',
    advice: (text: string) => `修正する点: ${text}`,
    lead: '新しい商品はテスト購入を1回すると自動で動作を確認し、正しく動けば販売を始めます。続けて試した商品はまとめて確認します',
    title: (name: string, hasPassed: boolean) =>
      hasPassed ? `「${name}」の販売を止めました` : `「${name}」はまだ販売できません`,
    reviewing: '運営が確認しています。結果が出るまでお待ちください',
    others: (names: string[]) =>
      `${names.map((name) => `「${name}」`).join('')}の販売は続いています。`,
    checked: (at: string, byPerson: boolean) =>
      `${at}に${byPerson ? '運営が' : '自動で'}確認しました。修正して公開すると、もう一度確認します。すぐに確認したいときは、下のボタンを押してください`,
    pending: '順番が来たら、もう一度確認します',
    notes: {
      tomorrow: '今日の確認回数の上限に達しました。明日、自動で確認します',
      page_unreachable:
        'ゲームのページを開けませんでした。公開されているか確認してください。しばらくしてから、もう一度自動で確認します',
      too_large: 'ゲームの容量が大きいため、自動では確認できません。ゲームの不具合ではありません',
      unseen_parts:
        'ほかのサイトのファイルかゲームのサーバーを使っているため、自動では動作を確認できませんでした',
      same_content:
        '前回の確認から、ゲームのページが変わっていません。修正したゲームを公開してから、もう一度押してください',
    },
    copyFix: 'AIに渡す修正の指示をコピー',
    again: 'もう一度確認する',
    object: '正しく動いている',
    objectToBan: '販売できる商品なので、再確認を依頼する',
    hint: {
      detail:
        '自動では、商品の効果を確認できませんでした。どこを見れば効果が分かるかを、1行で書いてください。',
      label: '確認方法',
      example: '例: 倉庫のボタンを押すと「広さ 20」と表示されます（買う前は 10）',
      submit: 'この方法で確認する',
    },
  },

  /** 登録ずみの振込先と、替える手続き。 */
  bank: {
    title: '振込先の口座',
    lead: '口座を変更するときは、この端末のパスキー（指紋、顔、画面ロックなど）で本人確認をします',
    offer:
      'この端末のパスキーを登録しておくと、あとで運営の確認を待たずに口座を変更できます。ログインだけで登録できるのは、口座を登録してから1日の間、このブラウザだけです。登録しなくても販売できます',
    skip: 'パスキーを登録せずに口座を変更したいとき',
    noPasskey:
      'メールを盗まれても口座を変えられないように、変更には運営の確認が必要です。口座を登録してから1日を過ぎたか、別のブラウザでも登録欄を開いていたときは、パスキーを登録できません',
    states: {
      requested:
        '本人からの申し込みかどうかを、運営が確認しています。確認が終わるまで、振込を止めています。受け取り分は減りません',
      allowed:
        '口座を変更できます。7日以内に、申し込みに書いた名義の口座を入力してください。運営がもう一度確認するまで、振込を止めています',
      reopened:
        '現在の口座が本人のものか確認できませんでした。口座を入力し直してください。運営がもう一度確認するまで、振込を止めています',
      held: '口座が変わったため、本人の口座かどうかを運営が確認しています。確認が終わるまで、振込を止めています。受け取り分は減りません',
    },
    contact: (address: string) =>
      `口座を変更した覚えがないときは、すぐに ${address} へご連絡ください`,
    change: 'パスキーで確認して口座を変更する',
    enter: '新しい口座を入力する',
    entering: '新しい口座を入力したら、下の「入力を完了」を押してください',
    entered: '入力を完了',
    cancel: '申し込みを取り消す',
    add: 'この端末のパスキーを登録する',
    addMore: 'パスキーを追加する',
    count: (count: number) => `登録したパスキー: ${count}個`,
    lost: 'パスキーが使えないとき',
    askLead:
      '申し込むと、本人からの申し込みかどうかを運営が確認します。確認できたら、口座を変更できます。振込は、新しい口座の確認が終わるまで止まります',
    holder: '新しい口座の名義',
    holderHint: '通帳のとおりにカナで入力してください。口座番号は書かないでください',
    ask: '運営に申し込む',
    asking: {
      canceled: '確認を中止しました。もう一度押すと、続けられます',
      failed:
        'この端末ではパスキーを使えませんでした。登録した端末で試すか、運営に申し込んでください',
    },
    adding: {
      canceled: '登録を中止しました。もう一度押すと、続けられます',
      failed: 'この端末ではパスキーを作れませんでした。別の端末でお試しください',
      known: 'この端末はすでに登録されています',
    },
  },

  selling: {
    title: '販売と振込',
    states: {
      none: {
        title: 'まだ販売を始めていません',
        detail:
          'テスト購入はこのまま試せます。販売するには、振込先と本人確認の情報を登録してください',
        action: '振込先を登録する',
      },
      incomplete: {
        title: '登録の途中です',
        detail: '残りの項目を入力すると、動作を確認できた商品から販売が始まります',
        action: '続きを入力する',
      },
      ready: {
        title: '販売できます',
        detail: '公開したサイトで、動作を確認できた商品を販売できます',
        action: null,
      },
      restricted: {
        title: '振込先を再確認しています',
        detail:
          '不足している情報を入力するまで、新しい購入は止まります。買った人は使い続けられます',
        action: '情報を入力する',
      },
    },
    closed: {
      title: '販売をやめています',
      detail: '新しい購入はできません。すでに買った人は、そのまま使えます',
      action: '販売を再開する',
      elsewhere: '再開は「販売と振込」の画面でできます',
    },
    others: {
      title: 'ほかのゲームは販売できます',
      detail: '公開したサイトで、動作を確認できた商品を販売できます',
      action: null,
    },
    limit: (limit: string, minimum: string) =>
      `最初は、1か月の売上に${limit}の上限があります。${minimum}以上の振込が1回問題なく終わると、上限はなくなります`,
    formFailed: '入力欄を表示できませんでした。時間をおいて、もう一度お試しください',
    needed: '必要なもの: 本人名義の銀行口座。本人確認書類の写真が必要になることもあります',
    month: '今月の売上',
    total: '売れた額',
    share: '受け取り分',
    remaining: '上限までの残り',
    unpaid: 'まだ振り込んでいない分',
    carried: (rest: string) => `あと${rest}で振込の対象になります。それまでは翌月に繰り越します`,
    held: (amount: string) =>
      `このうち${amount}は、運営が売れ方を確認しています。確認が終わるまで、振込に含まれません`,
    owed: '返金した分です。次の振込から差し引きます',
    nothingSold: '今月の売上はまだありません。テスト購入は含まれません',
    soldColumns: ['商品', 'ゲーム', '売れた数', '売れた額'],
    times: (count: number) => `${count}件`,
    payouts: '振込',
    shareRule: (percent: number) => `受け取り分は、売れた額の${percent}%です`,
    minimumRule: (minimum: string) =>
      `売れた月の翌月末に振り込みます。受け取り分が${minimum}になるまでは、翌月に繰り越します`,
    closingRule: (fixed: string, percent: number) =>
      `その額に届かないまま販売をやめるときは、振込の費用（${fixed}と、振り込む額の${percent}%）を引いた残りを振り込みます。費用に届かない残りは振り込めません`,
    refundRule: (percent: number) =>
      `商品が動かなかったために返金したときは、返金した額と、戻らない決済の手数料（売れた額の${percent}%）を、まだ振り込んでいない受け取り分から引きます。足りなくても請求はしません`,
    refundFees: (amount: string) =>
      `動かなかった商品を返金したときの、決済の手数料${amount}を引いてあります`,
    feesBack: (amount: string) => `前に引いた、返金の手数料${amount}を戻してあります`,
    withFees: (amount: string, fees: string[]) => `${amount}（${fees.join('、')}）`,
    payoutFee: (amount: string) => `振込の費用${amount}を引きました`,
    returnFee: (amount: string) => `返金の手数料${amount}を引きました`,
    returnFeeBack: (amount: string) => `前に引いた返金の手数料${amount}を戻しました`,
    closing: {
      title: '販売をやめる',
      detail: 'すべてのゲームで、新しい購入ができなくなります。すでに買った人は、そのまま使えます',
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
    save: '保存して、組み込み方を見る',
    stop: '販売を止める',
    stopConfirm: '本当に止める（買った人は使い続けられます。あとで再開もできます）',
    grantDetail: '一度買うと、ずっと使える',
    gachaDetail: (service: string) => `景品を${service}が抽選する`,
    name: '名前',
    id: 'ID',
    idHint: 'AIが使う名前です。このままで構いません。後から変更はできません',
    price: '価格（円）',
    priceHint: (minimum: number) => `${minimum}円からです`,
    single: '1回の価格（円）',
    singleHint: (minimum: number) =>
      `1回の支払いは${minimum}円からです。それより安いときは、何回分かをまとめて販売します。回数は自動で決まります`,
    tooCheap: (lowest: string) => `1回${lowest}から設定できます`,
    contents: '景品と提供割合',
    total: (percent: number) => `合計 ${percent}%`,
    contentName: '景品の名前',
    contentId: '景品のID',
    percent: '割合（%）',
    addContent: '景品を追加',
    removeContent: '外す',
    preview: '買う人に見える画面',
    previewNote: (service: string) =>
      `この画面は${service}が表示します。提供割合も自動で表示するので、ゲーム側で作る必要はありません。`,
    warningTitle: '改造されると、買わずに使われることがあります',
    warning: (service: string) =>
      `購入の記録は${service}が守ります。ただし「持っていたら使える」という判定はプレイヤーのブラウザで動くため、詳しい人は書き換えて、買わずに使えます。対戦や順位に影響するものは販売できません。`,
    unnamed: '（名前）',
    duplicated: (id: string) => `${id} は別の商品で使っています`,
    duplicatedContent: '景品のIDが重複しています',
    data: {
      head: '性能（ある場合）',
      title: '攻撃力などの性能があるとき',
      lead: 'プロンプトをAIに貼り付け、返ってきた回答をここに貼り付けると、保存した性能の書き換えを防げます。',
      copy: '1. プロンプトをコピー',
      paste: '2. AIの回答を貼り付ける',
      answer: 'AIの回答',
      placeholder: '{ "sword": { "attack": 30 } }',
      use: 'この回答を使う',
      used: (count: number) =>
        count === 0
          ? 'この回答に性能はありませんでした。何も変更していません'
          : `${count}個の性能を読み取りました。下のボタンで保存すると登録されます`,
      unreadable:
        '回答を読み取れませんでした。AIに「JSON だけを、もう一度返して」と頼み、返ってきた回答を貼り付けてください',
      unknown: (ids: string[]) =>
        `この商品にないIDがあります: ${ids.join('、')}。「1. プロンプトをコピー」からやり直してください`,
      unusable: ({ id, name }: { id: string; name: string }) =>
        `「${id}」の「${name}」は、性能の名前に使えません。AIに「性能の名前を、文字と数字と _ だけにして、数字からは始めないで、もう一度返して」と頼み、返ってきた回答を貼り付けてください`,
      remove: '消す',
      none: 'なし',
      after:
        '保存したら、次の画面の「AIに渡す説明」をもう一度AIに渡してください。ゲームがここで登録した性能を使うようになります。変更した性能は最長1日で買った人に反映されます。数値を変えたいときは、コピーした文の最後に「剣の攻撃力を50にして」のように書き足してください',
      stops:
        '性能を変更または削除すると、動作の再確認が終わるまで販売が止まります。同じIDのものが付く、ほかの商品も止まります',
    },
  },

  code: {
    title: ({ name }: { name: string }) => `${name}をゲームに組み込む`,
    forAi: 'AIで作っている場合: この説明を貼り付ける',
    forAiCopy: 'AIに渡す説明をコピー',
    forAiCopyEnglish: '英語版をコピー',
    forAiNote:
      'ゲームに登録した商品がすべて入っているので、商品ごとに渡す必要はありません。商品を変更したら、もう一度コピーして渡してください。',
    byHand: '自分でコードを書く場合: 2行',
    first: '1. ゲームのHTMLに追加する（最初だけ）',
    second: '2. ボタンを押したときの処理に追加する',
    done: '組み込みが完了しています',
    doneDetail: (at: string) => `最後のテスト購入: ${at}。代金は発生していません。`,
    waiting: 'まだテスト購入がありません',
    waitingDetail:
      '自分のパソコン（http://localhost）でゲームを開き、購入してみてください。テスト購入になり、代金は発生しません。開き方が分からなければ、AIに「自分のパソコンで開けるようにして」と頼んでください。',
    reload: 'もう一度確認する',
    gachaResult: '引いた順の [{ id, name }]。キャンセルしたときは空の配列',
    grantResult: '使えるようになったときの処理',
  },

  /** 有料のファイルを、買った人だけが開けるファイルに変換。 */
  lock: {
    title: '有料のファイルを暗号化する（必要な場合だけ）',
    lead: 'ステージのデータや画像、音声を、買った人だけが開けるファイルに変換します。変換はこのブラウザの中で行い、元のファイルはどこにも送信しません',
    files: 'ファイルを選ぶ',
    folder: 'フォルダを選ぶ',
    pairing: (id: string) =>
      `ファイル名が商品か景品のIDと同じなら（${id}.png など）、自動で対応付けます。残りは一覧から選んでください`,
    itemOf: (path: string) => `${path} を開くのに必要な商品か景品`,
    choose: '必要な商品か景品を選ぶ',
    leave: '暗号化しない（そのまま使う）',
    nothing: '変換できるファイルがありませんでした。暗号化したい画像やデータを選んでください',
    unpaired: (path: string) => `${path} を開くのに必要な商品か景品を選んでください`,
    tooMuch: '一度に変換できるのは1,000個、合計200MBまでです。何回かに分けて選んでください',
    programs: (names: string[]) =>
      `プログラムのファイルは暗号化できないため、対象から外しました: ${names.slice(0, 5).join('、')}${names.length > 5 ? ` ほか${names.length - 5}個` : ''}`,
    make: '買った人だけが開けるファイルに変換',
    made: (count: number) => `${count}個のファイルを変換しました。残りの手順は3つです`,
    save: (name: string) => `1. ${name} を保存`,
    unzip: '展開すると、選んだときと同じフォルダの構成で入っています',
    place: '2. 元のファイルと同じ場所に入れ、元のファイルはゲームのフォルダの外に移して保管する',
    remove:
      '元のファイルを公開したままにすると、誰でも見られます。元のファイルを削除すると、元に戻せません',
    copyGuide: '3. AIに渡す説明をコピー',
    guideNote:
      'ゲームを作っているAIに貼り付けると、読み込み方を直します。ファイルを変更したときは、ここでもう一度変換して入れ替えてください。買った人は何もしなくて構いません',
  },
};

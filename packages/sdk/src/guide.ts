import type { Lang, ProductView } from '@game-api/contracts';
import { integrationGuideEn } from './guide-en.ts';
import {
  isLocal,
  itemsWithData,
  oddsUrl,
  oneLine,
  scriptTag,
  type GuideInput,
} from './guide-parts.ts';
export { oddsUrl, scriptTag, type GuideInput } from './guide-parts.ts';
import { SDK_GLOBAL as HUB, SERVICE_NAME as NAME } from './service.ts';

/**
 * AI に貼って渡す、組み込みの説明。ゲームと商品に合わせて作る。
 * 読むのは AI、貼るのはプログラミングを知らない人なので、安全の決まりと、人への報告の仕方まで書く。
 * 載せるコードが本当に動くことは、テストで実際に実行して確かめている。
 */
export const integrationGuide = (input: GuideInput, lang: Lang = 'ja'): string =>
  lang === 'en' ? integrationGuideEn(input) : integrationGuideJa(input);

function integrationGuideJa(input: GuideInput): string {
  const { game, products } = input;
  return `# ゲームに課金を付ける

このゲーム「${oneLine(game.name)}」に、下の「商品」を買えるボタンを付けてください。
頼んでいる人は、プログラミングを知りません。コードはあなたがすべて書き、専門用語を使わずに報告してください。

支払い、価格と提供割合の表示、抽選、購入の記録は、すべて外部のサービス「${NAME}」が行います。サーバーも、秘密鍵も要りません。
書き換えるのは、課金に関わる所だけにしてください。
${numbered([
  chapters.load(input),
  chapters.products(input),
  chapters.call(input, products.map(exampleFor)),
  chapters.rules(),
  chapters.pitfalls(),
  chapters.checklist(input),
  chapters.report(input),
])}`;
}

export interface Chapter {
  title: string;
  body: string;
}

export const numbered = (all: Chapter[]): string =>
  all.map(({ title, body }, i) => `\n## ${i + 1}. ${title}\n\n${body}\n`).join('');

/** 頼んだ人が、自分のパソコンで試す手順。 */
export const tryOut = `ゲームを \`http://localhost\` で開くところは、できればあなたが済ませる(ファイルを直接開くと動かない。ポート番号は何でもよい)。あなたの作業が終わると開けなくなるなら、自分で開く方法も1行で書く(例: ゲームのフォルダで \`npx serve\` を動かし、出てきた \`http://localhost\` の URL を開く)。\`http://localhost\` では必ずテスト購入になり、お金は動かず、購入画面に「テスト」と出る。「買うと使える」「読み込み直しても残る」「途中でやめると何ももらえない」「シークレットウィンドウで開くと、持っていない状態になる」の4つを、画面のどこを押すかまで書く。購入画面では、次の順に押す
   - ログインの画面が出たら、管理画面と同じメールアドレスを入れて「続ける」、メールで届いた6桁の確認コードを入れて「ログイン」
   - 「○円で買う」か「○回引く（○円）」。やめるときは「キャンセル」
   - 終わったら「ゲームに戻る」`;

/** 公開するときに、頼んだ人がすること。 */
export const publishing = (input: GuideInput): string =>
  `${isLocal(input.serviceOrigin) ? '公開用の説明をもらい直し、`sdk.js` の読み込みの行と、提供割合のリンクを、その中のものに替えてから公開する。' : '`sdk.js` の読み込みの行を入れたまま公開する。'}そのあと${NAME}の管理画面で、公開した URL をゲームのサイトに登録する。${NAME}がその行を見つけると、そのサイトでも買えるようになる。そこでの購入は、テストではなく本物になるので、管理画面の「販売と振込」で振込先も登録する。それまでは売れない`;

/** 説明の長さ。URL で渡す説明は、AI が一度に読める長さに収める。 */
interface Length {
  /** しなくてよいことと、コードの中に書いてあることを省く。 */
  brief?: boolean;
  /** 商品がまだ1つもないゲームに渡す。 */
  isNew?: boolean;
}
const unless = (brief: boolean, text: string) => (brief ? '' : text);

/** 説明の章。丸ごと貼る説明と、URL で渡す説明の両方で使う。 */
export const chapters = {
  load: (input: GuideInput): Chapter => ({
    title: '読み込む',
    body: `HTML で、ゲームのスクリプトより前に、この1行をそのまま入れてください。URL と ID は、このゲームのものが入っています。${stage(input.serviceOrigin)}グローバル変数 \`${HUB}\` が使えるようになります。ゲームに同じ名前の変数や関数があると、ゲームが止まります。先に調べ、あればゲームの側の名前を変えてください。

\`\`\`html
${scriptTag(input)}
\`\`\``,
  }),

  products: ({ products }: GuideInput): Chapter => ({
    title: '商品',
    body: `ID は一字も変えずに使ってください。
買っても中身がまだゲームに無い商品は、名前から分かる小さい中身を仮で作り、報告の2に「仮で作った」と書いてください。

${products.map(describeProduct).join('\n')}`,
  }),

  call: (
    input: GuideInput,
    examples: string[],
    { brief = false, isNew = false }: Length = {},
  ): Chapter => ({
    title: '呼び出す',
    body: `使う関数は次の4つです。どれも Promise を返します。

- \`${HUB}.buy(ID)\`: 買い切りの商品を買う。使えるようになったら \`true\`、やめたら \`false\`。すでに持っていれば、支払いの確認を出さずに \`true\`。${unless(brief, `\`true\` のあとは、持ち物の取り直しが終わるのを待たずに、その場で使えるようにしてよい。`)}
- \`${HUB}.gacha(ID)\`: ガチャを引く。引いた順の \`[{ id, name }]\`。やめたら空の配列。引く回数は、購入画面で遊ぶ人が選ぶ。
- \`${HUB}.items()\`: 持ち物の \`[{ id, name, count }]\`。まだ何も買っていない人では空の配列。画面は出ない。${unless(brief, `買い切りのものとガチャのアイテムが一緒に入っているので、ID で見分ける。`)}
- \`${HUB}.restore()\`: 「買ったものを戻す」ボタンを必ず置き、押されたときに呼ぶ。別の端末で買ったものも含めて、\`${HUB}.items()\` と同じ形で返る。途中でやめたときは、いまの持ち物がそのまま返るので、結果はいつも \`applyItems\` に渡してよい。

${unless(isNew, fileNote)}${dataNote(input)}
ログインや会員登録の画面は作らないでください。買うときと戻すときに、購入画面の中で自動で出ます。
${oddsNote(input)}
\`\`\`js
// 持ち物をゲームに反映する。何を持っているかは、いつもこの関数で丸ごと置き換える
function applyItems(items) {
  // 1. 先に、有料のものをすべて「持っていない」に戻す。返金されたものは、ここで使えなくなる
  // 2. そのあと、items にあるものだけを使えるようにする
  for (const { id, count } of items) {
    // id のアイテムを count 個持っている状態にする
  }
  // 3. 使っている途中の有料のもの(選んでいるステージ、着ている服など)が items に無ければ、無料のものに替える
}

// 持ち物を${NAME}から取り直す。読み込めなくても、買ったものが消えたわけではない
let latest = 0;
async function refresh() {
  const mine = ++latest; // あとから届いた古い答えでは、置き換えない
  try {
    const items = await ${HUB}.items();
    if (mine === latest) applyItems(items);
  } catch (error) {
    console.error(error);
    if (mine !== latest) return;
    // 「購入したものを読み込めませんでした」と、もう一度試すボタンを出す。window.${HUB} がなければ、押したときにページを開き直す
  }
}

// 起動したときに、前に買ったものを戻す。終わるまでは、買うボタンと「買ったものを戻す」を押せないようにしておく
refresh().finally(() => {
  // 買うボタンと「買ったものを戻す」を、押せるようにする
});
// ゲームの画面に戻ったときも取り直す。開いたままの間に、返金されていることがある
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh();
});

// 「買ったものを戻す」ボタン。どの商品を売るときも、必ず置く
document.querySelector('#restore').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true; // 買うボタンも、一緒に止める
  try {
    const items = await ${HUB}.restore();
    latest++; // 途中だった読み込みの古い答えで、上書きされないようにする
    applyItems(items);
    // 「持っているものを読み込みました」と見せる。途中でやめたときも、ここを通る
  } catch (error) {
    console.error(error);
    // 「戻せませんでした」と見せる
  } finally {
    button.disabled = false; // 一緒に止めた買うボタンも、ここで戻す（「購入済み」のものは除く）
  }
});

${examples.join('\n\n')}
\`\`\``,
  }),

  rules: ({ brief = false, isNew = false }: Length = {}): Chapter => ({
    title: '安全のための決まり',
    body: `頼まれても破らず、できない理由を短く伝えてください。

1. **秘密鍵を書かない。** ${unless(brief, `この作業に、鍵やパスワードは1つも要りません。`)}頼んだ人が貼っても(\`game_sk_\` で始まる文字など)、ファイル、環境変数、コメント、返事のどこにも書かないでください。ゲームのファイルの中に見つけたら、「この鍵は人に見られるので、鍵を出した会社の画面で止めてください」と伝えてください。
2. **持っているかどうかは、${NAME}の答えだけで決める。買ったことを、ゲームに覚えさせない。** \`${HUB}.items()\`、\`${HUB}.restore()\`、\`${HUB}.buy()\`、\`${HUB}.gacha()\` が返したもの以外で、有料のものを渡さないでください。「持っている」「開放した」を localStorage、セーブデータ、クッキー、URL に保存すると、返金したあとも使えてしまいます。今あれば外してください。お金を払わずに買ったことにする処理も同じです。読み込めなかったときの控えとしても残しません。ゲームの進み具合の保存は、そのままで構いません。ただし、有料のステージの番号や着ている有料の服が入っているなら、読み戻したあとで \`${HUB}.items()\` と照らし、持っていなければ無料のものに替えてください。持ち物を読み込めない間は、無料のもので遊べるようにし、選んでいたことは消しません。${unless(brief, '遊んでいる途中で読み込めなくなったときは、使えていたものは、開いている間はそのままで構いませんが、保存はしません。')}
3. **価格、割合、抽選、支払い画面を自分で作らない。** ゲームに金額や確率を書かず、\`Math.random()\` で有料のものを選ばないでください。カード番号、メールアドレス、パスワード、生年月日を入れる欄も作りません。
4. **勝手に開かない。** \`${HUB}.buy\`、\`${HUB}.gacha\`、\`${HUB}.restore\` は、遊ぶ人がそのボタンを押したときだけ呼びます。読み込み時、時間切れ、別のボタンからは呼びません。購入画面に見せかけた画面や、買わないと閉じられない画面も作りません。
5. **対戦やランキングに影響するものは付けない。** ${unless(isNew, 'ほかの人の遊びに影響するものは売らない決まりです。あれば、その商品だけ止めて、頼んだ人に伝えてください。')}ここに書いた決まりのほかに、守るための仕組みを足す必要はありません。
6. **\`sdk.js\` の読み込みの行を変えない。** \`sdk.js\` を写して自分のサイトに置いたり、別の URL から読んだりしません。${NAME}をまねた関数や、テスト用に「買えたことにする」処理を、公開するファイルに残しません。
7. **名前は文字として出す。** \`name\` は \`textContent\` で表示し、\`innerHTML\` に入れません。`,
  }),

  pitfalls: ({ brief = false }: Length = {}): Chapter => ({
    title: 'つまずきやすい所',
    body: `- \`${HUB}.buy\`、\`${HUB}.gacha\`、\`${HUB}.restore\` は、クリックの処理の中で、ほかの \`await\` や \`setTimeout\` より先に呼ぶ。遅れて呼ぶと、購入画面がブラウザに止められる。
- \`false\` と空の配列は「やめた」という意味で、エラーではない。何も渡さず、元の画面に戻す。${unless(brief, `支払いの途中で画面を閉じたときも同じ結果になる。支払いが済んでいれば、画面を閉じても、買ったときと同じ結果が返る。カード会社の返事を待つ間は、返るまでに30秒ほどかかることがある。`)}
- 購入画面は小さな窓で開く。窓を使えないブラウザやサイトでは、ページごと購入画面へ移り、終わるとゲームが開き直す。呼び出しの続きは実行されないので、買ったものは起動時の \`${HUB}.items()\` で反映する。進み具合を保存するゲームなら、買うボタンを押したときにも保存する。${unless(brief, 'ブラウザの「戻る」で帰ったときは「やめた」ことになるので、そのための処理は要らない。支払いが済んだあとに「戻る」で帰った人も、「買ったものを戻す」を押せば受け取れる。')}
- 購入画面が開いている間にもう一度呼ぶと例外になる。その間は、買うボタンと「買ったものを戻す」をすべて押せないようにし、終わったら必ず押せるように戻す。
- 例外は、握りつぶさずに \`console.error\` に出す。直し方がメッセージに書いてある。遊ぶ人には「購入できませんでした」のような短い文を見せる。
${unless(
  brief,
  `- 起動したときの \`${HUB}.items()\` が終わるまでは、買うボタンと「買ったものを戻す」を押せないようにする。あとから届いた古い答えで、買ったばかりのものが消えて見えるのを防ぐため。失敗したときも、終わったら押せるようにする。
`,
)}${unless(
      brief,
      `- 持っている買い切りの商品の買うボタンは、「購入済み」にして押せなくする。押せるままでも、二重に支払うことはない。
`,
    )}- ガチャの結果は演出に使い、持ち物の数は \`${HUB}.items()\` で取り直して置き換える。${unless(brief, `自分で足し算をすると、数がずれる。`)}`,
  }),

  checklist: (input: GuideInput): Chapter => ({
    title: '終わる前の点検',
    body: `自分のコードを読み直し、1つでも当てはまらなければ直してください。

- [ ] \`sdk.js\` の読み込みの行が、上のものと一字も違わない
- [ ] \`game_sk_\` が、どのファイルにもない
- [ ] 有料のものを渡す所が、すべて${NAME}の答えのあとにある。localStorage やセーブデータからは渡していない
- [ ] ゲームの中に、有料のものの価格、割合、抽選がない
${itemsWithData(input).length > 0 ? '- [ ] 有料のものの性能の数値が、コードにもセーブデータにもなく、`data` だけを使っている\n' : ''}- [ ] やめたときと失敗したときに、何も渡らず、ボタンがまた押せる
- [ ] 起動時と、ゲームの画面に戻ったときに \`${HUB}.items()\` を呼んでいる
- [ ] \`applyItems([])\` を呼ぶと、有料のものが1つ残らず使えなくなる。セーブデータを読み戻したあとでも同じ`,
  }),

  report: (input: GuideInput): Chapter => ({
    title: '報告の形',
    body: `最後に、次の4つを、専門用語を使わずに書いてください。確認していないことを「確認済み」と書かないでください。

1. 変えたファイルと、変えたこと
2. 止めたことや、頼んだ人に決めてほしいこと。中身を仮で作った商品があれば、公開の前に本物の中身にする必要があることも伝える
3. 頼んだ人が自分で試す手順。${tryOut}
4. 公開するときに頼んだ人がすること。${publishing(input)}`,
  }),
};

/** 商品を登録する前は、守ったファイルも作れない。 */
const fileNote = `ファイルの名前が \`.lock\` で終わる有料のデータや画像は、\`${HUB}.open('名前.lock')\` で読みます。持っている人では fetch と同じ形で返り、持っていない人では \`null\` になります。開いた中身は、ページを開いている間だけ使い、保存しないでください。こういうファイルがなければ、使いません。
`;

function dataNote(input: GuideInput): string {
  const found = itemsWithData(input);
  if (found.length === 0) return '';
  const [first] = found;
  const name = first?.names[0] ?? 'attack';
  return `
### 性能の使い方

次のアイテムには、攻撃力などの性能を${NAME}に登録してあります。\`${HUB}.items()\`、\`${HUB}.restore()\`、\`${HUB}.gacha()\` の答えの \`data\` に、その値が入っています。

${found.map(({ id, names }) => `- \`${id}\`: ${names.map((own) => `\`${own}\``).join('、')}`).join('\n')}

- この値をゲームで使い、同じ数値をコードやセーブデータに書かない。いまコードに書いてあるなら、有料のアイテムの分だけ消し、\`item.data.${name}\` のように \`data\` から読む形に替える。
- \`data\` は、呼ぶたびに新しい写しが返る。\`applyItems\` で受け取ったものを、開いている間だけ変数に入れて使う。
- まだ受け取れていないときは、持っているアイテムでも \`data\` がない。止まらないように \`item.data?.${name}\` と読み、上に挙げた性能のうち1つでも欠けていたら、そのアイテムを使えない状態にする。選んでいたら、無料のアイテムに持ち替えて遊べるようにし、選んでいたことは消さない。「性能を読み込めませんでした」と、\`refresh()\` を呼ぶ「もう一度試す」ボタンを出す。
- \`${HUB}.buy()\` の答えは \`true\` だけで、\`data\` は付かない。買えたあとは \`refresh()\` で取り直してから使えるようにする。
- 自分のパソコンで試すときは、管理画面と同じメールアドレスでログインして買う。ほかのアドレスのテスト購入では、\`data\` が付かない。
`;
}

function oddsNote(input: GuideInput): string {
  return input.products.some((product) => product.kind === 'gacha')
    ? `\n提供割合は、購入画面に必ず出ます。ゲームの中にも案内を置くなら、割合を自分で書かずに ${oddsUrl(input)} へリンクします。${isLocal(input.serviceOrigin) ? 'このリンクも、公開するときに公開用の説明のものに替えます。' : ''}\n`
    : '';
}

function describeProduct(product: ProductView): string {
  const name = oneLine(product.name);
  if (product.kind === 'grant') {
    const given = product.grants.map((item) => `\`${item.id}\``).join('、');
    return `- \`${product.id}\`: 買い切り「${name}」。\`${HUB}.buy('${product.id}')\` で買うと、アイテム ${given} が付く。`;
  }
  const results = product.odds.map((item) => `\`${item.id}\`(${oneLine(item.name)})`).join('、');
  return `- \`${product.id}\`: ガチャ「${name}」。\`${HUB}.gacha('${product.id}')\` で引くと、${results}${product.odds.length > 1 ? ' のどれか' : ''}が出る。`;
}

const exampleFor = (product: ProductView): string =>
  exampleOf(
    product,
    `「${oneLine(product.name)}」を${product.kind === 'grant' ? '買う' : '引く'}ボタン`,
  );

/** 買うボタンの見本。what は、頭に付ける説明。 */
export function exampleOf(product: ProductView, what: string): string {
  const unlock = product.kind === 'grant';
  const work = unlock
    ? `    await ${HUB}.buy('${product.id}');`
    : `    const got = await ${HUB}.gacha('${product.id}');
    for (const { id, name } of got) {
      // 引いたアイテムを、演出で見せる
    }`;
  return `// ${what}
document.querySelector('#buy-${product.id}').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true; // ほかの買うボタンと「買ったものを戻す」も、一緒に止める
  // 「購入を確認しています」と出す。画面を閉じたあと、30秒ほどかかることがある
  try {
${work}
  } catch (error) {
    console.error(error);
    // 「購入できませんでした」と見せる
  } finally {
    await refresh(); // やめたときも、失敗したときも、持ち物を取り直して反映する
    // 「購入を確認しています」を消す。失敗の知らせは残す
    button.disabled = false; //${unlock ? ' 買えていたら、「購入済み」にして押せないままにする' : ' 一緒に止めたボタンも、ここで戻す'}
  }
});`;
}

/** 開発用の URL のまま公開すると、遊ぶ人は買えない。AI にも、頼んだ人に伝えてもらう。 */
const stage = (serviceOrigin: string) =>
  isLocal(serviceOrigin)
    ? `いまは、頼んだ人のパソコンで試すための URL で、本物のお金は動きません。このままでは公開できないので、公開の前に、公開用の説明をもらい直すよう伝えてください。`
    : '公開するときも変えません。';

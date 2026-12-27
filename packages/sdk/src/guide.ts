import type { ProductView } from '@game-api/contracts';
import { SDK_GLOBAL, SERVICE_NAME } from './service.ts';

export interface GuideInput {
  serviceOrigin: string;
  game: { id: string; name: string };
  products: ProductView[];
}

export const scriptTag = ({ serviceOrigin, game }: Pick<GuideInput, 'serviceOrigin' | 'game'>) =>
  `<script src="${serviceOrigin}/sdk.js" data-game="${game.id}"></script>`;

/**
 * AI に貼って渡す、組み込みの説明。ゲームと商品に合わせて作る。
 * 載せるコードが本当に動くことは、テストで実際に実行して確かめている。
 */
export function integrationGuide(input: GuideInput): string {
  const { game, products } = input;
  return `# ゲームに課金を付ける

このゲーム「${oneLine(game.name)}」に、アイテムの購入とガチャを付けてください。
支払い、価格と提供割合の表示、抽選、購入の記録は、すべて外部のサービス「${SERVICE_NAME}」がします。サーバーは要りません。

## 1. 読み込む

HTML で、ゲームのスクリプトより前に、この1行をそのまま入れてください。URL と ID は、このゲームのものが入っているので、公開するときも変えません。グローバル変数 \`${SDK_GLOBAL}\` が使えるようになります。

\`\`\`html
${scriptTag(input)}
\`\`\`

## 2. 商品

ID は一字も変えずに使ってください。

${products.map(describeProduct).join('\n')}

## 3. 呼び出す

使う関数は次の3つです。どれも Promise を返します。

- \`${SDK_GLOBAL}.buy(ID)\`: アンロックを買う。使えるようになったら \`true\`、やめたら \`false\`。すでに持っていれば、支払いの確認を出さずに \`true\`。
- \`${SDK_GLOBAL}.gacha(ID)\`: ガチャを引く。引いた順の \`[{ id, name }]\`。やめたら空の配列。引く回数は、購入画面でプレイヤーが選ぶ。
- \`${SDK_GLOBAL}.items()\`: 持ち物の \`[{ id, name, count }]\`。まだ何も買っていない人では空の配列。画面は出ない。アンロックとガチャのアイテムが一緒に入っているので、ID で見分ける。

「買ったものを戻す」ボタンも置くなら、押されたときに \`${SDK_GLOBAL}.restore()\` を呼びます。ログインの画面が開き、別の端末で買ったものも含めて、\`${SDK_GLOBAL}.items()\` と同じ形で返ります。

遊ぶ人の名前を出したいときや、買う前にログインしてほしいときだけ、次も使えます。課金を付けないゲームでも使えます。使わなくても、買うときに自動でログインの画面が出ます。

- \`${SDK_GLOBAL}.login()\`: ログインの画面を開く。クリックなどの処理の中で呼ぶ。\`{ id, name }\` が返り、やめたら \`null\`。\`id\` はこのゲーム専用の番号、\`name\` は本人が付けた名前。別の人に替えるボタンでは \`${SDK_GLOBAL}.login({ change: true })\` と呼ぶ。
- \`${SDK_GLOBAL}.user()\`: 画面を出さずに、いまログインしている人を同じ形で返す。いなければ \`null\`。
${oddsNote(input)}
\`\`\`js
${products.map(exampleFor).join('\n\n')}

// ゲームの起動時に、前に買ったものを戻す
${SDK_GLOBAL}.items().then((items) => {
  for (const { id, count } of items) {
    // id のアイテムを count 個持っている状態にする
  }
});
\`\`\`

## 守ること

- \`${SDK_GLOBAL}.buy\` と \`${SDK_GLOBAL}.gacha\` は、クリックなどの処理の中で、ほかの \`await\` より先に呼ぶ。遅れて呼ぶと、購入の画面がブラウザに止められる。
- 価格、提供割合、確認画面、支払い画面、抽選を自分で作らない。${SERVICE_NAME}が出す。
- 買ったことを localStorage などに自分で保存しない。起動時に \`${SDK_GLOBAL}.items()\` で取り直す。
- \`false\` と空の配列は「やめた」という意味で、エラーではない。支払いの途中で画面を閉じたときも同じ結果になる。支払いが済んでいれば、次の \`${SDK_GLOBAL}.items()\` に入る。
- 購入の画面が開いている間にもう一度呼ぶと例外になる。その間は、買うボタンを押せないようにする。
- \`name\` は遊ぶ人が自由に付けた文字なので、\`innerHTML\` に入れない。\`textContent\` で表示する。
- 自分でログインやパスワードの画面を作らない。メールアドレスや年齢を聞かない。
- 例外は、握りつぶさずに \`console.error\` に出す。直し方がメッセージに書いてある。遊ぶ人には「購入できませんでした」のような短い文を見せる。

## 確かめる

1. \`npx serve\` などを使い、\`http://localhost\` から開く。ファイルを直接開くと動かない。
2. 買うボタンを押し、購入画面で支払うと、結果がゲームに反映される。
3. ページを読み込み直しても、買ったものが戻る。
4. 上の1行を入れたまま公開し、開発者に「管理画面でゲームのサイトを登録し直して」と伝える。その行が見つかると、公開したサイトでも買えるようになる。
`;
}

export const oddsUrl = ({ serviceOrigin, game }: Pick<GuideInput, 'serviceOrigin' | 'game'>) =>
  `${serviceOrigin}/games/${game.id}/odds`;

function oddsNote(input: GuideInput): string {
  return input.products.some((product) => product.kind === 'gacha')
    ? `\n提供割合は、購入画面に必ず出ます。ゲームの中にも案内を置くなら、割合を自分で書かずに ${oddsUrl(input)} へリンクします。\n`
    : '';
}

function describeProduct(product: ProductView): string {
  const name = oneLine(product.name);
  if (product.kind === 'grant') {
    const given = product.grants.map((item) => `\`${item.id}\``).join('、');
    return `- \`${product.id}\`: アンロック「${name}」。\`${SDK_GLOBAL}.buy('${product.id}')\` で買うと、アイテム ${given} が付く。`;
  }
  const results = product.odds.map((item) => `\`${item.id}\`(${oneLine(item.name)})`).join('、');
  return `- \`${product.id}\`: ガチャ「${name}」。\`${SDK_GLOBAL}.gacha('${product.id}')\` で引くと、${results} のどれかが出る。`;
}

function exampleFor(product: ProductView): string {
  const name = oneLine(product.name);
  const button = `document.querySelector('#buy-${product.id}')`;
  return product.kind === 'grant'
    ? `// 「${name}」を買うボタン
${button}.addEventListener('click', async () => {
  if (await ${SDK_GLOBAL}.buy('${product.id}')) {
    // 使えるようになったので、ゲームに反映する
  }
});`
    : `// 「${name}」を引くボタン
${button}.addEventListener('click', async () => {
  const got = await ${SDK_GLOBAL}.gacha('${product.id}');
  for (const { id, name } of got) {
    // 引いたアイテムを、ゲームに反映して見せる
  }
});`;
}

/** 名前に改行や記号が入っていても、説明の形が崩れたり、別の指示に見えたりしないようにする。 */
const oneLine = (text: string) => text.replace(/[\s`#*<>[\]]+/g, ' ').trim();

import { LOCKED } from '@game-api/contracts/locked';
import { oneLine } from './guide-parts.ts';
import { SDK_GLOBAL as HUB, SERVICE_NAME as NAME } from './service.ts';

/** 守ったファイル。path は、元のファイルの名前。フォルダごと選んだときは、その中の場所も入る。 */
export interface LockedFile {
  path: string;
  item: { id: string; name: string };
}

const EXAMPLE = 200;

/** ファイルを守ったあとに、読み込み方を直してもらうために AI に貼る文。 */
export function lockedGuide(files: LockedFile[]): string {
  const [first] = files;
  const example = `${oneLine(first?.path ?? 'stage2.json')}`;
  const list = files
    .slice(0, EXAMPLE)
    .map(
      ({ path, item }) =>
        `- \`${oneLine(path)}${LOCKED}\`: \`${item.id}\`（${oneLine(item.name)}）を持っている人だけが開ける`,
    );
  if (files.length > EXAMPLE) {
    list.push(`- ほか${files.length - EXAMPLE}個。名前が \`${LOCKED}\` で終わるもの`);
  }
  return `# 有料のファイルを、買った人だけが開けるようにする

このゲームの有料のファイルを、${NAME}の管理画面で、買った人だけが開ける形（\`${LOCKED}\`）に変えました。ゲームの読み込みを、この形に合わせて直してください。
頼んでいる人は、プログラミングを知りません。コードはあなたがすべて書き、専門用語を使わずに報告してください。

## 1. 新しいファイルを置く

${list.join('\n')}

- 頼んだ人が管理画面で保存したもの。ダウンロードのフォルダなどにある。2個以上なら \`(商品の ID)${LOCKED}.zip\` に入っているので、開いて使う。見つからなければ、置く場所を伝えて待つ。
- 元のファイルの隣に置く。上の場所は、頼んだ人が選んだフォルダから見たもの。ゲームの中の場所と合わなければ、同じ名前の元のファイルを探す。
- 一覧のものがすべてそろうまでは、元のファイルを動かさない。

## 2. 読み込みを替える

元のファイルを読んでいる所を、\`${HUB}.open\` に替えてください。fetch と同じように使えます。場所は、ページから見たものを書きます。

\`\`\`js
// 前: const response = await fetch('${example}');
// 持っていると分かったあとで呼ぶ
const opened = new Map(); // 一度開いたものは、ページを開いている間は使い回す
async function openPaid(name) {
  if (!opened.has(name)) {
    const file = await ${HUB}.open(name);
    if (!file) return null; // 持っているはずなのに開けない
    opened.set(name, await file.blob());
  }
  return opened.get(name);
}

const paid = await openPaid('${example}${LOCKED}');
if (paid) {
  // データなら JSON.parse(await paid.text())
  // 画像や音声なら URL.createObjectURL(paid) を src に入れる
} else {
  // 「開けませんでした。『買ったものを戻す』を押してください」と見せる
}
\`\`\`

- 呼ぶのは、\`${HUB}.items()\`、\`${HUB}.buy()\`、\`${HUB}.gacha()\` の答えで、持っていると分かったあと。買うボタンの処理では、\`${HUB}.buy\`、\`${HUB}.gacha\`、\`${HUB}.restore\` より先に \`${HUB}.open\` を待たない。先に待つと、購入画面がブラウザに止められる。
- \`<img src>\`、CSS の \`url()\`、\`import\`、先に全部を読んでおく処理も探す。元のファイルを指している所を、1つも残さない。
- \`import\` で読んでいたものは、ビルドした結果に中身がそのまま入る。\`${LOCKED}\` を、変換せずに配るフォルダ(\`public\` など)に置き、上の形で読む。
- 開いた中身を、localStorage や IndexedDB などに保存しない。返金したあとも使えてしまう。持ち物から消えたら、画面からも外す。
- ファイルがないか壊れているときは例外になる。握りつぶさずに \`console.error\` に出し、遊ぶ人には「読み込めませんでした」と見せる。直し方はメッセージに書いてある。

## 3. 元のファイルを、公開しない場所に移す

- 読み込みを替え終わってから、元のファイル（\`${example}\` など）をゲームのフォルダの外に移す。\`${LOCKED}\` から元には戻せないので、捨てない。
- ビルドの結果や、公開用のフォルダに入った写しは消す。残っていると、だれでも見られる。
- 元のファイルが公開の Git リポジトリに入っていたなら、消しても履歴から見られる。自分では履歴を書き換えずに、そのことを報告に書く。

## 4. 確かめて報告する

次のことを確かめ、専門用語を使わずに報告してください。確かめていないことを「確認済み」と書かないでください。

1. 一覧の \`${LOCKED}\` のファイルが、すべてゲームの中にある
2. 元のファイルが、公開する場所のどこにも残っていない。どこに移したかも書く
3. 持っていない人の画面で、エラーが出ずに遊べる
4. 頼んだ人が試す手順。\`http://localhost\` でゲームを開き、管理画面と同じメールアドレスでログインしてテスト購入すると、守った中身が使える。ほかのアドレスのテスト購入では開かない。もう買ってあるのに開かないときは、「買ったものを戻す」を押し、管理画面と同じメールアドレスでログインする
5. 頼んだ人が公開のあとにすること。公開中のサイトに元のファイルが残っていれば消し、前の URL を開いて、出ないことを見る
`;
}

/** 住所の中の、日本語の名前などを読める形に戻す。戻すと見えない字や空白が混ざるものは、そのまま見せる。 */
export function shownPath(path: string): string {
  try {
    const text = decodeURI(path);
    return /[\p{C}\s`]/u.test(text) ? path : text;
  } catch {
    return path;
  }
}

/** 守る前のファイルがサイトに残っているとき、消してもらうために AI に貼る文。files は、サイトの中の場所。 */
export function exposedRequest(files: string[]): string {
  const [first = ''] = files;
  return `# 公開されたままの、有料のファイルの元を消す

このゲームの有料のファイルは、買った人だけが開ける形（\`${LOCKED}\`）に変えました。ところが、元のファイルも公開中のサイトに残っていて、買わなくても中身を見られます。元のファイルだけを、公開する場所から外してください。
頼んでいる人は、プログラミングを知りません。専門用語を使わずに報告してください。

残っているファイル（サイトの中の場所）:

${files.map((file) => `- \`${shownPath(file)}\``).join('\n')}

- 名前が \`${LOCKED}\` で終わるファイルは、消さない。買った人が使っている。
- 先に、ゲームのコードが元のファイルを読んでいないかを探す。読んでいる所があれば、\`${HUB}.open('${shownPath(first.split('/').at(-1) ?? '')}${LOCKED}')\` のように、\`${LOCKED}\` のほうを読む形に替える。
- 元のファイルは捨てずに、ゲームのフォルダの外へ移す。\`${LOCKED}\` から元には戻せない。
- ビルドの結果や公開用のフォルダ（\`dist\`、\`public\` など）に写しがあれば、それも消す。
- 元のファイルが公開の Git リポジトリに入っていたなら、消しても履歴から見られる。自分では履歴を書き換えずに、そのことを報告に書く。
- 終わったら、移した先と、もう一度公開する手順を伝える。公開のあとに上の場所を開き、出ないことを見てもらう。
`;
}

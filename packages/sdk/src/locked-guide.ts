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

## 1. ファイルを入れ替える

${list.join('\n')}

- \`${LOCKED}\` のファイルを、元のファイルと同じ場所に置く。頼んだ人の手元(ダウンロードのフォルダなど)にあって見つからなければ、置く場所を伝えて待つ。
- 元のファイル（\`${example}\` など）を、公開する場所から消す。残っていると、だれでも見られる。ビルドの結果や、公開用のフォルダに入った写しも消す。
- 消す前に、公開しない場所(ゲームのフォルダの外)に控えを移す。直すときに要る。
- 元のファイルが公開の Git リポジトリに入っていたなら、消しても履歴から見られる。自分では履歴を書き換えずに、そのことを報告に書く。

## 2. 読み込みを替える

元のファイルを読んでいる所を、\`${HUB}.open\` に替えてください。fetch と同じように使えます。その商品を持っていない人では \`null\` になります。

\`\`\`js
// 前: const response = await fetch('${example}');
const file = await ${HUB}.open('${example}${LOCKED}');
if (file) {
  // データなら await file.json() や await file.text()
  // 画像や音声なら URL.createObjectURL(await file.blob()) を、src に入れる
} else {
  // 持っていない。何もしない
}
\`\`\`

- 呼ぶのは、\`${HUB}.items()\`、\`${HUB}.buy()\`、\`${HUB}.gacha()\` の答えで、持っていると分かったあと。
- \`<img src>\`、CSS の \`url()\`、\`import\`、先に全部を読んでおく処理も探す。元のファイルを指している所を、1つも残さない。
- \`import\` で読んでいたものは、ビルドした結果に中身がそのまま入る。\`${LOCKED}\` を、変換せずに配るフォルダ(\`public\` など)に置き、上の形で読む。
- 開いた中身は、ページを開いている間だけ使う。localStorage や IndexedDB などに保存しない。返金したあとも使えてしまう。
- 失敗したときは例外になる。握りつぶさずに \`console.error\` に出し、遊ぶ人には「読み込めませんでした」と見せる。直し方はメッセージに書いてある。

## 3. 確かめて報告する

次の3つを確かめ、専門用語を使わずに報告してください。確かめていないことを「確認済み」と書かないでください。

1. 元のファイルが、公開する場所のどこにも残っていない
2. 持っていない人の画面で、エラーが出ずに遊べる
3. 頼んだ人が試す手順。\`http://localhost\` でゲームを開き、管理画面と同じメールアドレスでログインしてテスト購入すると、守った中身が使える。ほかのアドレスのテスト購入では開かない。もう買ってあるなら「買ったものを戻す」を押す
`;
}

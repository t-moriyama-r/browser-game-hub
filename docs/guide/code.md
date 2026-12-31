<!-- pnpm guide で作ったもの。直すのは src の下。 -->

# コードを書ける人へ

[目次に戻る](README.md#目次)

> 開発中の下書きです。まだ使えません。画像は、お金が動かない練習用の画面です。料金などの数字と、サービスの名前は、まだ仮のものです。

AIに頼む人は読まなくて大丈夫です。AIに渡す説明に、同じことが入っています。

<details>
<summary>読み込みと5つの関数</summary>

ゲームのスクリプトより前に、次の1行を置きます。

```html
<script src="http://localhost:8787/v1/sdk.js" data-game="YOUR_GAME_ID"></script>
```

| 呼び方 | 返るもの |
| --- | --- |
| `await gameShop.buy('stage2')` | 使えるようになったら `true`、やめたら `false` |
| `await gameShop.gacha('weapon-gacha')` | 引いた順の `[{ id, name }]`。やめたら空の配列。回数は購入画面で選ぶ |
| `await gameShop.items()` | 持ち物の `[{ id, name, count, data }]`。画面は出ない。`data` は、管理画面で登録した性能。なければ付かない |
| `await gameShop.restore()` | ログインしてもらい、別の端末の分も含めて `items` と同じ形で返す |
| `await gameShop.open('stage2.json.lock')` | 管理画面で守ったファイルを、`fetch` と同じ形で返す。持っていなければ `null` |

- `buy`、`gacha`、`restore` は、ボタンを押したときの処理の中で、ほかの `await` より先に呼びます。
- `items` は、起動したときとゲームの画面に戻ったときに呼び、持ち物を丸ごと置き換えます。「買った」とゲームに保存しないでください。返金がゲームに反映されず、確認でそれが分かった商品は販売できません。
- 購入画面の結果を出さず、自分の演出だけを見せるときは、`gameShop.gacha(id, { showResult: false })` と呼びます。
- 支払ったあとに購入画面を閉じても、買ったときと同じ答えが返ります。30秒ほどかかることがあります。
- `http://localhost` では、いつもテスト購入になります。ファイルを直接開くと動きません。

</details>

<details>
<summary>エラーの一覧</summary>

エラーには `error.code` と `error.message` があり、`error.message` に直し方が入っています。

| code | 起きたこと | 直し方 |
| --- | --- | --- |
| `setup` | `data-game` がない、またはファイルを直接開いた | 1行を直す。`http://localhost` で開く |
| `origin_not_allowed` | 登録していないサイトで動いている | 1行を入れて公開し、サイトを登録する |
| `not_found` | 商品かゲームのID、守ったファイルがない | メッセージに並ぶIDを使う。ファイルを置く |
| `invalid_request` | `buy` と `gacha` の取り違えなど | メッセージにある呼び方に直す |
| `conflict` | 購入画面が開いたまま、また呼んだ | 終わるまで買うボタンを押せなくする |
| `locked_file` | 守ったファイルが壊れているか、別のゲームのもの | 管理画面で作り直す |
| `popup_blocked` | ブラウザが購入画面を止めた | ボタンを押したらすぐに呼ぶ |
| `game_suspended` | 販売が止められている | ツケタスに連絡する |
| `unauthorized` | ログインが切れた | もう一度買うか、「買ったものを戻す」を押してもらう |
| `secret_key_exposed` | 秘密の鍵がゲームに書かれている | 鍵を消して、使えないように止める |
| `internal` | ツケタスの側の問題 | 時間をおく |

次の3つは、購入画面の中に出ます。遊ぶ人が閉じると、ゲームには `false` か空の配列が返ります。

- 確認か振込先の登録がまだ、または今月の上限に届いた: 管理画面を見る
- 年齢や1か月に払える額など、買える条件に合わない: 直すところはない
- 短い時間に何度も買おうとした: 時間をおいてもらう

</details>

<details>
<summary>購入画面がすぐ閉じたことになるとき</summary>

サイトが `Cross-Origin-Opener-Policy: same-origin` を返すと、ゲームと購入画面の小さな窓がやり取りできなくなります。サイトを登録するときにツケタスが見つけて、ページごと移動する形に変えます。この設定をあとから付けたときは、サイトを登録し直してください。

</details>

<details>
<summary>だれでも開けるURL</summary>

- `http://localhost:8787/games/(ゲームのID)/odds`: ガチャの割合。ゲームの中からリンクできます。
- `http://localhost:8787/v1/games/(ゲームのID)/guide.md`: AIに渡す説明。英語にするには、終わりに `?lang=en` を付けます。

</details>

<details>
<summary>自分のサーバーから使うAPI</summary>

最初の版にはありません。対戦やランキングのあるゲームで売りたいという声が出たら作ります。いま付けたものは、直さずに使えるようにします。

</details>

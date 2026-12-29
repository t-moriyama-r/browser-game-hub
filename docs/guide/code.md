<!-- pnpm guide で作ったもの。直すのは src の下。 -->

# コードを書ける人へ

[目次に戻る](README.md#目次)

> 開発中の下書きです。まだ使えません。画面は、お金の動かない練習用を撮ったものです。料金などの数字と、サービスの名前は、まだ仮のものです。

AIに頼む人は、読まなくて大丈夫です。AIに渡す文に、同じことが入っています。

<details>
<summary>読み込みと、5つの関数</summary>

ゲームのスクリプトより前に、1行を置きます。

```html
<script src="http://localhost:8787/v1/sdk.js" data-game="YOUR_GAME_ID"></script>
```

| 呼び方 | 返る物 |
| --- | --- |
| `await gameShop.buy('stage2')` | 使えるようになったら `true`、やめたら `false` |
| `await gameShop.gacha('weapon-gacha')` | 引いた順の `[{ id, name }]`。やめたら空の配列。回数は購入画面で選ぶ |
| `await gameShop.items()` | 持ち物の `[{ id, name, count, data }]`。画面は出ない。`data` は、管理画面で登録した性能。なければ付かない |
| `await gameShop.restore()` | ログインしてもらい、別の端末の分も含めて `items` と同じ形で返す |
| `await gameShop.open('stage2.json.lock')` | 管理画面で守ったファイルを、`fetch` と同じ形で返す。持っていなければ `null` |

- `buy`、`gacha`、`restore` は、押した処理の中で、ほかの `await` より先に呼びます。
- `items` は、起動したときと、画面に戻ったときに呼び、持ち物を丸ごと置き換えます。「買った」と保存すると、返金したあとも使えてしまい、売れません。
- `gameShop.gacha(id, { showResult: false })` で、購入画面の結果を出さずに、自分の演出だけにできます。
- 支払ったあとに購入画面を閉じても、買ったときと同じ答えが返ります。30秒ほどかかることがあります。
- `http://localhost` では、いつもテスト購入です。ファイルを直接開くと動きません。

</details>

<details>
<summary>エラーの一覧</summary>

`error.code` と、直し方の入った `error.message` があります。

| code | 起きたこと | 直し方 |
| --- | --- | --- |
| `setup` | `data-game` がない、ファイルを直接開いた | 1行を直す。`http://localhost` で開く |
| `origin_not_allowed` | 登録していないサイトで動いている | 1行を入れて公開し、サイトを登録する |
| `not_found` | 商品かゲームのID、守ったファイルがない | メッセージに並ぶIDを使う。ファイルを置く |
| `invalid_request` | `buy` と `gacha` の取り違えなど | メッセージの呼び方に直す |
| `conflict` | 購入画面が開いたまま、また呼んだ | 終わるまで買うボタンを止める |
| `locked_file` | 守ったファイルが壊れているか、別のゲームのもの | 管理画面で作り直す |
| `popup_blocked` | ブラウザが購入画面を止めた | 押してすぐに呼ぶ |
| `game_suspended` | 販売が止められている | ツケタスに連絡する |
| `unauthorized` | ログインが切れた | もう一度買うか、「買ったものを戻す」 |
| `secret_key_exposed` | 秘密の鍵がゲームに書かれている | 消して、鍵を止める |
| `internal` | ツケタスの側の問題 | 時間をおく |

次の3つは、購入画面の中に出ます。遊ぶ人が閉じると、ゲームには `false` か空の配列が返ります。

- 確認か振込先の登録がまだ、または今月の上限: 管理画面を見る
- 年齢や、1か月に払える額など、買える条件に合わない: 直す所はない
- 短い時間に何度も買おうとした: 時間をおいてもらう

</details>

<details>
<summary>購入画面が、すぐ閉じたことになる</summary>

サイトが `Cross-Origin-Opener-Policy: same-origin` を返すと、小さな窓と話せなくなります。サイトを登録するときに見つけて、ページごと移動する形に変えます。あとから設定を付けたら、サイトを登録し直してください。

</details>

<details>
<summary>だれでも開ける住所</summary>

- `http://localhost:8787/games/(ゲームのID)/odds`: ガチャの割合。ゲームの中からリンクできます。
- `http://localhost:8787/v1/games/(ゲームのID)/guide.md`: AIに渡す文。英語は、終わりに `?lang=en` を付けます。

</details>

<details>
<summary>自分のサーバーから使うAPI</summary>

最初の版にはありません。対戦やランキングのあるゲームで売りたい、という声が出たら作ります。いま付けた物は、直さずに使えるようにします。

</details>

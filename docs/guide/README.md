<!-- pnpm guide で作ったもの。直すのは src の下。 -->

# あなたのゲームに「買う」ボタンを付ける

[ツケタスの README に戻る](../../README.md)

> 開発中の下書きです。まだ使えません。画面は、お金の動かない練習用を撮ったものです。料金などの数字と、英字の名前(tsuketasu)は、まだ仮のものです。

コードはAIが書きます。あなたは、画面を押して、文を貼るだけです。

| いまのゲーム | ツケタスを付けたあと |
| --- | --- |
| <img src="img/before.webp" width="380" alt="いまのゲーム。お店はまだない"> | <img src="img/after.webp" width="380" alt="お店のボタンが付いたゲーム"> |

## することは3つ

| 1. 売る物の名前と値段を入れる | 2. 出てきた文を、AIに貼る | 3. 試しに買って、公開する |
| --- | --- | --- |
| <img src="img/card-product.webp" width="260" alt="商品の名前と値段を入れる画面"> | <img src="img/card-copy.webp" width="260" alt="「AIに渡す説明をコピー」のボタンを赤い枠で示した画面"> | <img src="img/card-selling.webp" width="260" alt="商品の一覧に「販売中」と出ている画面"> |

**[付け方を見る](setup.md)**

## 遊ぶ人には、こう見えます

| ボタンを押す | 値段と割合を見て買う | 結果が出る | すぐ使える |
| --- | --- | --- | --- |
| <img src="img/buy-game.webp" width="200" alt="ゲームの「色ガチャを引く」ボタン"> | <img src="img/buy-gacha.webp" width="200" alt="値段と出る割合が並んだ購入画面"> | <img src="img/buy-result.webp" width="200" alt="引いた5回の結果"> | <img src="img/buy-used.webp" width="200" alt="買った黒い金魚が使えている"> |

黒い画面は、ツケタスが出します。支払い、会員登録、ガチャの抽選は、あなたもAIも作りません。

## 目次

**はじめる**

- [付け方](setup.md)
- [AIに貼る文](prompts.md)

**困ったとき・お金**

- [困ったとき](trouble.md)
- [お金の受け取り](money.md)
- [遊ぶ人に見える画面](players.md)

**知っておくこと**

- [やってはいけないこと](rules.md)
- [いま動く物](status.md)
- [コードを書ける人へ](code.md)

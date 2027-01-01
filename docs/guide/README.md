<!-- pnpm guide で作ったもの。直すのは src の下。 -->

# あなたのゲームに「買う」ボタンを付ける

[ツケタスの README に戻る](../../README.md)

> 開発中の下書きです。まだ使えません。画像は、お金が動かない練習用の画面です。料金などの数字と、サービスの名前は、まだ仮のものです。

売るものを決めるのも、コードを書くのも、動くか確かめるのも、AIがします。あなたがするのは、ボタンを押すことと、AIに貼ることだけです。

| いまのゲーム | ツケタスを付けたあと |
| --- | --- |
| <img src="img/before.webp" width="380" alt="いまのゲーム。お店はまだない"> | <img src="img/after.webp" width="380" alt="お店のボタンが付いたゲーム"> |

## することは3つ

| 1. 「コピー」を押す | 2. AIに貼ると、買うボタンが付く | 3. AIの報告にあるリンクを押す |
| --- | --- | --- |
| <img src="img/card-copy.webp" width="260" alt="「コピー」のボタンを赤い枠で示した画面"> | <img src="img/after-mark.webp" width="260" alt="ゲームに付いた2つの買うボタン"> | <img src="img/card-sale.webp" width="260" alt="「この内容で売る」のボタンを赤い枠で示した画面"> |

**[付け方を見る](setup.md)**

## 遊ぶ人に見える画面

| ボタンを押す | 値段と割合を見て買う | 結果が出る | すぐ使える |
| --- | --- | --- | --- |
| <img src="img/buy-game.webp" width="200" alt="ゲームの「色ガチャを引く」ボタン"> | <img src="img/buy-gacha.webp" width="200" alt="値段と出る割合が並んだ購入画面"> | <img src="img/buy-result.webp" width="200" alt="引いた5回の結果"> | <img src="img/buy-used.webp" width="200" alt="買った黒い金魚が使えている"> |

黒い画面はツケタスが表示します。支払い、会員登録、ガチャの抽選は、あなたもAIも作る必要がありません。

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
- [いま動くもの](status.md)
- [コードを書ける人へ](code.md)

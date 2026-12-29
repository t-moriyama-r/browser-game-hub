# ゲームに付ける

[README に戻る](../README.md)

自分のサイトで公開しているゲームに、2行足すだけです。一覧への掲載も要りません。
会員登録、確認、支払い、提供割合の表示、抽選は、このサービスの画面が受け持ちます。

```html
<script src="http://localhost:8787/v1/sdk.js" data-game="ゲームのID"></script>
<button onclick="tsuketasu.gacha('weapon-gacha').then((got) => showItems(got))">
  ガチャを引く
</button>
```

覚える関数は4つだけです。

| 呼び出し                                | 返るもの                                                               |
| --------------------------------------- | ---------------------------------------------------------------------- |
| `await tsuketasu.buy('stage2')`         | 使えるようになったら `true`、やめたら `false`                          |
| `await tsuketasu.gacha('weapon-gacha')` | 引いた順の `[{ id, name }]`、やめたら空。回数は確認画面で選ぶ          |
| `await tsuketasu.items()`               | 持ち物の `[{ id, name, count }]`。起動時に呼ぶと、前に買ったものが戻る |
| `await tsuketasu.restore()`             | 「買ったものを戻す」ボタン用。別の端末で買ったものも、同じ形で返る     |

ログインは購入画面の中で済みます。ゲームに渡るのは、そのゲーム専用の番号と、そこで買ったものだけです。

結果の演出を自分で作るときは、`tsuketasu.gacha('weapon-gacha', { showResult: false })` と呼びます。

AI にゲームを作らせている人は、`GET /v1/games/(ゲームのID)/guide.md` の文章を AI に貼れば済みます。英語の説明は、終わりに `?lang=en` を付けます。管理画面でも、どちらも写せます。
ゲームの ID、商品、足すコード、守ること、確かめ方が入っています。見本は [AI_GUIDE.md](../examples/gacha-game/AI_GUIDE.md) と [英語](../examples/gacha-game/AI_GUIDE.en.md) です。

## 手元で試す

ゲームを `http://localhost` で開くと、必ずテスト購入になります。お金は動かず、購入画面に「テスト」と出ます。
公開したサイトでの持ち物とは、別に数えます。
開発者が自分のゲームで買うときは、公開したサイトでもテスト購入になります。

## 商品とサイトを登録する

ログインした会員なら、誰でも開発者として登録できます。招待も承認もありません。登録できるゲームは1人5本までです。
管理画面(`/console`)でゲームの名前と商品を入れると、AIに貼る説明と、自分で書く人のための2行が出ます。
画面の裏では次の API を呼びます。会員の Cookie で呼び、秘密の鍵は使いません。

| 呼び出し                                           | すること                                           |
| -------------------------------------------------- | -------------------------------------------------- |
| `POST /app/developer`                              | 開発者として登録する                               |
| `POST /app/developer/games`                        | ゲームを作る                                       |
| `PUT /app/developer/games/(ID)/catalog`            | 商品を置き換える                                   |
| `PUT /app/developer/games/(ID)/products/(商品)`    | 商品を1つだけ登録するか、書き換える                |
| `DELETE /app/developer/games/(ID)/products/(商品)` | 販売を止める。買った人の権利は残る                 |
| `PUT /app/developer/games/(ID)/sites`              | 公開しているサイトを置き換え、本人のものか確かめる |
| `GET /app/developer/games`                         | ゲームの一覧と、テスト購入が通った時刻             |
| `GET /app/developer/games/(ID)/logs`               | 商品やサイトを、いつ誰が変えたか                   |
| `POST /app/developer/selling`                      | 振込先と本人確認の入力を始めるか、続きから開く     |
| `POST /app/developer/bank`                         | 口座を替える入力を開く。先にパスキーで確かめる     |
| `POST /app/developer/bank/check`                   | 口座が替わったかを、振込の会社に聞く               |
| `POST /app/developer/bank/request`                 | 口座を替えたいと、運営に申し込む                   |
| `DELETE /app/developer/bank/request`               | 申し込みを取り消す                                 |
| `POST /app/developer/passkeys/(手順)`              | パスキーを足すか、パスキーで本人と確かめる         |
| `POST /app/developer/closing`                      | 販売をやめるか、もう一度始める                     |
| `GET /app/developer/sales`                         | 今月の売上、受け取り分、上限までの残り             |
| `GET /app/developer/payouts`                       | これまでの振込                                     |

商品は次の形です。提供割合の合計がちょうど100%でなければ登録できません。

```json
{
  "items": { "sword": { "name": "剣" }, "shield": { "name": "盾" } },
  "products": {
    "stage2": { "name": "ステージ2", "price": 300 },
    "weapon-gacha": {
      "name": "武器ガチャ",
      "prices": { "5": 50, "10": 100 },
      "odds": { "sword": 10, "shield": 90 }
    }
  }
}
```

1回の支払いは、決済会社の最低額の50円からです。1回10円のガチャは、5回50円のようにまとめ引きで売ります。

サイトは `{ "sites": ["https://example.com/my-game/"] }` の形で送ります。ここに無いサイトからの呼び出しは断ります。
送ると、そのページに SDK を読み込む行があるかを見に行き、見つかればゲームの開発者のサイトと確かめたことにします。
まだ無ければ、入れる行が `problems` に返ります。行を入れて公開してから、同じ内容をもう一度送ってください。
小窓との通信を切る設定(`Cross-Origin-Opener-Policy: same-origin`)のサイトでは、ページごと購入画面へ移る形に自動で変わります。

ガチャの提供割合は `/games/(ゲームのID)/odds` で誰でも見られます。登録した内容から作るので、ゲームからリンクするだけで済みます。

動く見本は2つあります。[examples/gacha-game](../examples/gacha-game) は、購入画面が小窓で開きます。
[examples/goldfish](../examples/goldfish) は、小窓との通信を切ってあり、ページごと購入画面へ移ります。

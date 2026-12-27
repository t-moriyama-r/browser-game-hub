# ゲームハブ(仮称)

個人のゲーム開発者が、ブラウザゲームにガチャやアンロックを付けるためのAPIと、ゲーム用のSDKです。
開発中で、本物のお金は動きません。サービス名は未定です。決まったら [service.ts](packages/sdk/src/service.ts) の2行を変えます。
このファイルと見本のゲームに古い名前が残っていれば、テストが知らせます。

## ゲームに付ける

自分のサイトで公開しているゲームに、2行足すだけです。一覧への掲載も要りません。
確認、支払い、提供割合の表示、抽選は、このサービスの画面が受け持ちます。

```html
<script src="http://localhost:8787/v1/sdk.js" data-game="ゲームのID"></script>
<button onclick="hub.gacha('weapon-gacha').then((got) => showItems(got))">ガチャを引く</button>
```

覚える関数は3つだけです。

| 呼び出し                          | 返るもの                                                               |
| --------------------------------- | ---------------------------------------------------------------------- |
| `await hub.buy('stage2')`         | 使えるようになったら `true`、やめたら `false`                          |
| `await hub.gacha('weapon-gacha')` | 引いた順の `[{ id, name }]`、やめたら空。回数は確認画面で選ぶ          |
| `await hub.items()`               | 持ち物の `[{ id, name, count }]`。起動時に呼ぶと、前に買ったものが戻る |

「買ったものを戻す」ボタンを置くなら `await hub.restore()` を呼びます。別の端末で買ったものも戻ります。

結果の演出を自分で作るときは、`hub.gacha('weapon-gacha', { showResult: false })` と呼びます。

AI にゲームを作らせている人は、`GET /v1/games/(ゲームのID)/guide.md` の文章を AI に貼れば済みます。
ゲームの ID、商品、足すコード、守ること、確かめ方が入っています。見本は [AI_GUIDE.md](examples/gacha-game/AI_GUIDE.md) です。

### 商品とサイトを登録する

JSON を送って登録します。提供割合の合計がちょうど100%でなければ登録できません。

```json
{
  "items": { "sword": { "name": "剣" }, "shield": { "name": "盾" } },
  "products": {
    "stage2": { "name": "ステージ2", "price": 300 },
    "weapon-gacha": {
      "name": "武器ガチャ",
      "pay": "both",
      "prices": { "1": 10, "5": 50, "10": 100 },
      "odds": { "sword": 10, "shield": 90 }
    }
  }
}
```

`pay` は払い方です。`direct`(都度払い、省いたとき)、`coin`(コイン)、`both`(買う人が選ぶ)から品ごとに選べ、変えてもゲームのコードはそのままです。
都度払いには決済会社の最低額があるので、それより安い回数はコインだけで払えます。

```sh
curl -X PUT "$API/v1/games/$GAME_ID/catalog" -H "Authorization: Bearer $SECRET_KEY" --data @catalog.json
curl -X PUT "$API/v1/games/$GAME_ID/sites" -H "Authorization: Bearer $SECRET_KEY" \
  --data '{ "sites": ["https://example.com/my-game/"] }'
```

`sites` は、課金を使ってよいサイトです。ここに無いサイトからの呼び出しは断ります。
送ると、そのページに SDK を読み込む行があるかを見に行き、見つかればゲームの開発者のサイトと確かめたことにします。
まだ無ければ、入れる行が `problems` に返ります。行を入れて公開してから、同じ内容をもう一度送ってください。
一覧にも載せるときは、同じ JSON に `"listingUrl"` でゲームのページの URL を足します。

ガチャの提供割合は `/games/(ゲームのID)/odds` で誰でも見られます。登録した内容から作るので、ゲームからリンクするだけで済みます。

動く見本は [examples/gacha-game](examples/gacha-game) にあります。

## 動かす

Node.js 22.18 以上、pnpm、PostgreSQL 16 が要ります。
データベースは一時フォルダに自動で立ちます。別のものを使うときは `DATABASE_URL` を指定します。

```sh
pnpm install
pnpm dev      # 開発用の画面と見本のゲーム。開く場所は起動すると出る
pnpm verify   # 書式、型、テスト
```

### Stripe のテスト環境で払う

鍵を渡さなければ、お金の動かない疑似の決済で動きます。
Stripe のテスト用の鍵を渡すと、確認画面の中に Stripe のカード入力欄が出ます。本番用の鍵では起動しません。

```sh
stripe listen --forward-to localhost:8787/webhooks/payments/stripe   # whsec_… が表示される
STRIPE_SECRET_KEY=sk_test_… STRIPE_PUBLISHABLE_KEY=pk_test_… STRIPE_WEBHOOK_SECRET=whsec_… pnpm dev
```

## 構成

| 場所                 | 中身                                                        |
| -------------------- | ----------------------------------------------------------- |
| `packages/contracts` | API の入出力の形                                            |
| `packages/payments`  | 決済手段の差し替え口、Stripe、疑似の決済                    |
| `packages/db`        | テーブルと移行の SQL                                        |
| `packages/core`      | 商品、注文、通知、権利、抽選、台帳の処理。HTTP には頼らない |
| `packages/sdk`       | ゲーム用の SDK と、購入画面の側の受け口                     |
| `apps/api`           | HTTP の API。標準の Request / Response で動く               |

## 守っていること

- **ゲームは課金を始められない。** ゲームが頼めるのは「この商品の画面を出して」だけ。注文、支払い、コインを使うことは、ログインした本人が購入画面で行う。
- **登録したサイトでだけ動く。** ゲームのトークンはサイトと結び付いていて、別のサイトに漏れても使えない。登録から外すとすぐに止まる。
- **見せた割合で引く。** 価格と提供割合は版として残し、注文が版を指す。後から変えても、注文済みの分には影響しない。
- **抽選は後から検算できる。** 1回ごとに乱数と結果を残す。
- **通知は何度届いても、順番が逆でも、結果は同じ。** 付与、抽選、コイン、台帳を1つのトランザクションで書く。
- **コインは二重に使えない。** 期限の近いものから減り、返金すると元の期限のまま戻る。購入が取り消されると残りが止まる。
- **お金の記録は書き換えられない。** 台帳、抽選の記録、商品の版は、データベースが更新と削除を断る。

本番の確認画面を作るときは、ほかのサイトに埋め込まれないよう `frame-ancestors 'none'` を必ず付け、
`Cross-Origin-Opener-Policy: same-origin` は付けない(ゲームとの通信が切れるため)。

## 決まるまで外してあること

| 決まっていないこと               | いまの置き場所                                                                |
| -------------------------------- | ----------------------------------------------------------------------------- |
| 決済会社                         | `PaymentProvider`。Stripe と疑似の決済があり、`createCore` に渡すもので決まる |
| コインの単価、枚数、期限、上限   | `createCore` の `coins`。`null` にすると、コインを使わない                    |
| コインを全ゲーム共通にするか     | 同じく `coins` の `scope`                                                     |
| 期限の切れたコインの会計         | 台帳の `coins:outstanding` に残したままにし、何もしない                       |
| 売り手とサービスの取り分         | 売上は台帳の `game:(ID):unallocated` に入れたままにし、分けない               |
| ログインの方式                   | API は `createApp` の `authenticateUser`、画面は `servePopup` の `signIn`     |
| 年齢の確認、上限額、不正対策     | `createCore` の `purchaseGuard`                                               |
| 使うと減るアイテムを売ってよいか | `createCore` の `allowConsumables`                                            |

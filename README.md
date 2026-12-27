# ブラウザゲーム課金API(仮称)

個人のゲーム開発者が、ブラウザゲームにガチャやアンロックを付けるためのAPIと、ゲーム用のSDKです。
開発中で、本物のお金は動きません。製品名は未定で、`@hub/*` は仮の名前です。

## ゲームに付ける

読み込みを1行、購入を1行書けば動きます。確認と支払いの画面はハブが出します。

```html
<script src="http://localhost:8787/sdk.js"></script>
<button onclick="hub.buy('gacha').then(({ items }) => alert(items[0]?.name))">ガチャを引く</button>
```

商品は、JSON を1つ送って登録します。価格と確率はサーバーが持つので、ゲームの側からは変えられません。

```json
{
  "items": {
    "stage2": { "name": "ステージ2" },
    "sword": { "name": "剣" },
    "shield": { "name": "盾" }
  },
  "products": {
    "stage2": { "name": "ステージ2を開く", "price": 300, "grants": { "stage2": 1 } },
    "gacha": { "name": "武器ガチャ", "price": 10, "odds": { "sword": 1, "shield": 9 } }
  }
}
```

```sh
curl -X PUT "$HUB/v1/games/$GAME_ID/catalog" \
  -H "Authorization: Bearer $SECRET_KEY" --data @hub.json
```

| 呼び出し            | できること                                 |
| ------------------- | ------------------------------------------ |
| `hub.buy('gacha')`  | 買う。アンロックもガチャも同じ             |
| `hub.has('stage2')` | 持っているかを確かめる                     |
| `hub.items()`       | 持ち物の一覧                               |
| `hub.use('potion')` | 使うと減るアイテムを使う                   |
| `hub.products()`    | 商品の一覧。価格とガチャの確率が入っている |

動く見本は [examples/gacha-game](examples/gacha-game) にあります。

## 動かす

Node.js 22.18 以上、pnpm、PostgreSQL 16 が要ります。
データベースは一時フォルダに自動で立ちます。別のものを使うときは `DATABASE_URL` を指定します。

```sh
pnpm install
pnpm dev      # http://localhost:8787 に開発用のハブと見本のゲーム
pnpm verify   # 書式、型、テスト
```

## 構成

| 場所                 | 中身                                                        |
| -------------------- | ----------------------------------------------------------- |
| `packages/contracts` | API の入出力の形                                            |
| `packages/payments`  | 決済手段の差し替え口と、疑似の決済                          |
| `packages/db`        | テーブルと移行の SQL                                        |
| `packages/core`      | 商品、注文、通知、権利、抽選、台帳の処理。HTTP には頼らない |
| `packages/sdk`       | ゲーム用の SDK と、ハブの側の受け口                         |
| `apps/api`           | HTTP の API。標準の Request / Response で動く               |

## 守っていること

- **ゲームは課金を始められない。** ゲームのトークンでできるのは注文を作るところまで。支払いは、ハブにログインした本人がハブの画面で始める。
- **見せた確率で引く。** 価格と確率は版として残し、注文が版を指す。後から変えても、注文済みの分には影響しない。
- **抽選は後から検算できる。** 1回ごとに乱数と結果を残す。
- **通知は何度届いても、順番が逆でも、結果は同じ。** 付与、抽選、台帳を1つのトランザクションで書く。
- **お金の記録は書き換えられない。** 台帳、抽選の記録、商品の版は、データベースが更新と削除を断る。

## 決まるまで外してあること

| 決まっていないこと               | いまの置き場所                                                           |
| -------------------------------- | ------------------------------------------------------------------------ |
| 決済会社                         | `PaymentProvider`。会社ごとに1つ実装して `createCore` に渡す             |
| 10円の払い方                     | 1回ごとと前払い残高は `PaymentProvider` の中、まとめ買いは商品の `draws` |
| 売り手とハブの取り分             | 売上は台帳の `game:(ID):unallocated` に入れたままにし、分けない          |
| ログインの方式                   | `createApp` の `authenticateHubUser`                                     |
| 年齢の確認、上限額、不正対策     | `createCore` の `purchaseGuard`                                          |
| 使うと減るアイテムを売ってよいか | `createCore` の `allowConsumables`                                       |

# ブラウザゲーム課金API(仮称)

個人のゲーム開発者が、ブラウザゲームにガチャやアンロックを付けるためのAPIと、ゲーム用のSDKです。
開発中で、本物のお金は動きません。製品名は未定で、`@hub/*` は仮の名前です。

## ゲームに付ける

足すのは2行です。確認、支払い、提供割合の表示、抽選はハブが受け持ちます。

```html
<script src="http://localhost:8787/sdk.js"></script>
<button onclick="hub.gacha('weapon-gacha').then((got) => showItems(got))">ガチャを引く</button>
```

覚える関数は3つだけです。

| 呼び出し                          | 返るもの                                                               |
| --------------------------------- | ---------------------------------------------------------------------- |
| `await hub.buy('stage2')`         | 使えるようになったら `true`、やめたら `false`                          |
| `await hub.gacha('weapon-gacha')` | 引いた順の `[{ id, name }]`、やめたら空。回数はハブの画面で選ぶ        |
| `await hub.items()`               | 持ち物の `[{ id, name, count }]`。起動時に呼ぶと、前に買ったものが戻る |

結果の演出を自分で作るときは、`hub.gacha('weapon-gacha', { showResult: false })` と呼びます。

商品は、JSON を1つ送って登録します。提供割合の合計がちょうど100%でなければ登録できません。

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

```sh
curl -X PUT "$HUB/v1/games/$GAME_ID/catalog" \
  -H "Authorization: Bearer $SECRET_KEY" --data @hub.json
```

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

- **ゲームは課金を始められない。** ゲームが頼めるのは「この商品の画面を出して」だけ。注文と支払いは、ハブにログインした本人がハブの画面で行う。
- **見せた割合で引く。** 価格と提供割合は版として残し、注文が版を指す。後から変えても、注文済みの分には影響しない。
- **抽選は後から検算できる。** 1回ごとに乱数と結果を残す。
- **通知は何度届いても、順番が逆でも、結果は同じ。** 付与、抽選、台帳を1つのトランザクションで書く。
- **お金の記録は書き換えられない。** 台帳、抽選の記録、商品の版は、データベースが更新と削除を断る。

## 決まるまで外してあること

| 決まっていないこと               | いまの置き場所                                                            |
| -------------------------------- | ------------------------------------------------------------------------- |
| 決済会社                         | `PaymentProvider`。会社ごとに1つ実装して `createCore` に渡す              |
| 10円の払い方                     | 1回ごととまとめ引きは商品の `prices`、前払い残高は `PaymentProvider` の中 |
| 売り手とハブの取り分             | 売上は台帳の `game:(ID):unallocated` に入れたままにし、分けない           |
| ログインの方式                   | `createApp` の `authenticateHubUser`                                      |
| 年齢の確認、上限額、不正対策     | `createCore` の `purchaseGuard`                                           |
| 使うと減るアイテムを売ってよいか | `createCore` の `allowConsumables`                                        |

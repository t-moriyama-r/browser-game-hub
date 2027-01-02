# 構成

[README に戻る](../README.md)

サービスの名前は仮で、[service.ts](../packages/sdk/src/service.ts) の1か所で決めています。替えるときは、次の順に進めます。

1. `service.ts` の `SERVICE_NAME` と `SERVICE_NAME_EN` を直します。画面、メール、AI に渡す文が替わります。
2. README の文を直します。
3. `pnpm test tests/guide.test.ts -u` で見本の AI_GUIDE を、そのあと `pnpm guide` で使い方のページを作り直します。
4. 画像を撮り直します。README の分は `pnpm shots` で撮れます。使い方のページの分(`docs/guide/img`)は、手で撮ります。

ゲームに貼るコードの `gameShop` は、名前を替えても変えません。変えると、組み込んだゲームが動かなくなります。

| 場所                 | 中身                                                                                                |
| -------------------- | --------------------------------------------------------------------------------------------------- |
| `packages/contracts` | API の入出力の形                                                                                    |
| `packages/payments`  | 決済と振込の差し替え口、Stripe、疑似の決済と振込                                                    |
| `packages/payouts`   | 返金と振込のプログラムの中身。記録の突き合わせ、送ってよいかの判定、振込の控え                      |
| `packages/checks`    | 品が動くかの確認。AI とブラウザの差し替え口、練習用の代わり                                         |
| `packages/db`        | テーブルと移行の SQL                                                                                |
| `packages/auth`      | ログイン。メールの6桁の番号と SSO                                                                   |
| `packages/core`      | 会員、商品、注文、通知、抽選、台帳の処理。HTTP には頼らない                                         |
| `packages/aws`       | AWS の部品。SQS の列、DynamoDB の印と振込の控え、データベースに入る15分だけの鍵、使い捨てのブラウザ |
| `packages/mail`      | SMTP でのメールの送り方                                                                             |
| `packages/sdk`       | ゲーム用の SDK と、購入画面の側の受け口                                                             |
| `apps/api`           | HTTP の API。標準の Request / Response で動く                                                       |
| `apps/window`        | 購入画面。文は [text.ts](../apps/window/src/text.ts) にまとめた                                     |
| `apps/ops`           | 運営の画面。要対応、返金、販売の停止、振込の承認、操作の記録                                        |
| `apps/approve`       | 返金と振込を承認する画面。サーバーとは別の住所に置く                                                |
| `apps/server`        | 本番の入口。設定の点検、画面と API のサーバー、裏の仕事を回すワーカー、返金と振込                   |
| `apps/console`       | 開発者の管理画面。ゲームと商品の登録、組み込みの確認。会員のマイページもここ                        |
| `infra`              | AWS に置く部品を作るコード(CDK)。[作り方](running.md#aws-の部品を作る)                              |

## 部品を入れるとき

公開から3日たっていない部品は、`pnpm install` でも選ばれず、自動処理でも断ります。不正なコードが混ざった版は、公開から数日のうちに見つかって消えることが多いためです。
弱点の直しなど、待てないわけがあるときは、[early-packages.json](../scripts/early-packages.json) に `"名前@版": "わけ"` を書きます。`pnpm-workspace.yaml` の `minimumReleaseAgeExclude` にも名前を足してください。3日たったら、両方から消します。

自動処理は、`pnpm-lock.yaml` を pnpm がいつも書く形だけで読みます。`overrides` など、いま使っていない設定を足すと断るので、[check-ages.ts](../scripts/check-ages.ts) も一緒に直してください。

## 決まるまで外してあること

| 決まっていないこと                         | いまの置き場所                                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| 決済会社                                   | `PaymentProvider`。Stripe と疑似の決済があり、`createCore` に渡すもので決まる                    |
| サービスの取り分、国ごとの最低入金額と実費 | `createCore` の `payoutRules`                                                                    |
| 振込の会社                                 | 口座の登録は `PayoutProvider`、送金と返金は `PayoutSender`。海外の分はまだない                   |
| 開発者の月の上限と、自動で止める数         | `createCore` の `sellerRules`                                                                    |
| 申し立てで失うおそれのある額の上限         | `createCore` の `lossRule`。本番の値は設定の `SERVICE_RULES` に入れ、リポジトリに書かない        |
| 売上を待たせる件数と額                     | `createCore` の `payoutHolds`。本番の値は設定の `SERVICE_RULES` に入れ、リポジトリに書かない     |
| 接続元の国の調べ方                         | `createApp` の `countryOf`。本番ではプロキシのヘッダー、`pnpm dev` ではいつも日本                |
| 年齢と、1か月に払える上限                  | `createCore` の `minimumAge` と `monthlyLimit`                                                   |
| カードごとの上限と、止めておく日数         | `createCore` の `cardRule`。本番の値は設定の `SERVICE_RULES` に入れ、リポジトリに書かない        |
| 保存したカードで、1日に買える回数          | `createCore` の `cardRule.savedPerDay`。`null` なら、カードを保存する欄を出さない                |
| 続けて買える枠の額と、締める日             | `createCore` の `holdRule`。`null` なら、品の額だけを押さえる                                    |
| 確認コードを送る回数                       | `createMemberAuth` の `limits`。本番の値は設定の `SERVICE_RULES` の `codes` に入れる             |
| 1日に送れるメールの数                      | `createCore` の `mailsPerDay`。本番の値は設定の `SERVICE_RULES` に入れる。書かなければ起動しない |
| 不正対策の追加の決まり                     | `createCore` の `purchaseGuard`                                                                  |
| 使うと減るアイテムを売ってよいか           | `createCore` の `allowConsumables`                                                               |
| 規約、個人情報、販売者のページ             | `windowPages` の `links`                                                                         |
| 自動で返金する範囲と、手数料の率           | `createCore` の `checks.refunds` と `payoutRules.paymentFeePercent`                              |
| 品を確かめる AI                            | `Reviewer`。練習用だけがあり、`createCore` の `checks` に渡すもので決まる                        |
| 外貨                                       | 注文と台帳は通貨を持つ。いま入るのは円だけ                                                       |

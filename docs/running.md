# 動かす

[README に戻る](../README.md)

Node.js 22.18 以上、pnpm、PostgreSQL 16 が要ります。
データベースは一時フォルダに自動で立ちます。別のものを使うときは `DATABASE_URL` を指定します。

```sh
pnpm install
pnpm dev      # 見本のゲーム、購入画面、管理画面。開く場所は起動すると出る
pnpm verify   # 書式、型、テスト
```

買う流れは、本物のブラウザでも確かめます。自動テストでは、Chromium、Firefox、WebKit(Safari のもと)の3つで流します。

```sh
pnpm exec playwright-core install firefox   # chromium、firefox、webkit から選ぶ
E2E_BROWSER=firefox pnpm e2e
```

ログインの番号は、メールの代わりに起動した端末に出ます。[メールサーバー](mail.md#メールサーバーにつなぐ)につなぐと、本物のメールで届きます。

設定の値は、[.env.example](../.env.example) を `.env` に写して入れます。`.env` は Git に入りません。

## 本番として動かす

置き場所は、まだ決まっていません。どこでも動くように、[Dockerfile](../Dockerfile) から2つのイメージを作り、3つの役で動かします。設定はすべて環境変数で渡し、イメージには入れません。

```sh
docker build --target service -t game-hub .          # 画面と API の web、裏の仕事の worker
docker build --target browser -t game-hub-browser .  # 品を確かめるブラウザ
docker run --rm game-hub keys                        # 鍵を4つ作る。出た値は、置き場所の秘密の欄へ
docker run --rm --env-file hub.env game-hub migrate  # データベースの形を合わせる。版を上げるたびに、先に1回
docker run --env-file hub.env -p 8787:8787 game-hub web
docker run --env-file hub.env game-hub worker
docker run --rm --env-file hub.env game-hub invite 名前   # 運営の人を招待する URL
```

`hub.env` は、下の名前を `名前=値` で1行ずつ書いたものです。リポジトリには入れません。

| 名前                                                                | 入れるもの                                                                                                      |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `SERVICE_MODE`                                                      | `trial`(お金の動かない試しの環境)か `production`(本番)                                                          |
| `SERVICE_ORIGIN`                                                    | サービスの住所。`https://` で始まり、`/` で終わらない                                                           |
| `FORMER_ORIGINS`                                                    | 省ける。[前に使っていた住所](#住所を替える)。コンマで区切って、いくつでも                                       |
| `DATABASE_URL`                                                      | PostgreSQL の接続先。別の機械なら `?sslmode=verify-full` を付ける                                               |
| `SIGNING_KEY`、`AUTH_SECRET`、`PROXY_SECRET`                        | `keys` が出した値                                                                                               |
| `CLIENT_IP_HEADER`、`COUNTRY_HEADER`                                | 前に置くプロキシが、接続元と国を書くヘッダーの名前。Cloudflare なら `cf-connecting-ip` と `cf-ipcountry`        |
| `STRIPE_SECRET_KEY`、`STRIPE_PUBLISHABLE_KEY`                       | 試しの環境ではテスト用、本番では本番用の鍵                                                                      |
| `STRIPE_WEBHOOK_SECRET`、`STRIPE_ACCOUNT_WEBHOOK_SECRET`            | 支払いと、[振込の口座](selling.md#stripe-での振込)の、通知の受け口の鍵                                          |
| `SMTP_HOST`、`SMTP_PORT`、`SMTP_USER`、`SMTP_PASSWORD`、`MAIL_FROM` | [メールサーバー](mail.md#メールサーバーにつなぐ)                                                                |
| `SUPPORT_EMAIL`、`OPERATOR_EMAIL`                                   | 問い合わせ先と、運営への知らせの宛先                                                                            |
| `TERMS_URL`、`PRIVACY_URL`、`SELLER_URL`                            | 規約、個人情報、販売者のページ                                                                                  |
| `SERVICE_RULES`                                                     | 上限や手数料の値。形は [rules.ts](../apps/server/src/rules.ts) の JSON。試しの環境では `practice` の1語でもよい |
| `REVIEWER`                                                          | 品を確かめる AI。いまは `practice` だけ                                                                         |
| `BROWSER_URL`、`BROWSER_SECRET`                                     | ブラウザの入れ物の住所(`ws://browser:8787` など)と、`keys` が出した値                                           |
| `PORT`、`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`                  | 省ける。`PORT` は 8787。Google でのログインを出すときは、2つとも入れる                                          |

- **足りなければ起動しません。** 直す所の名前だけを、まとめて出します。入れた値は出しません。
- **本番には、練習用のものが混ざると起動しません。** テスト用の決済の鍵、練習用の AI、公開している練習用の上限の値を断ります。本物の AI がまだないので、いまは本番としては起動しません。
- **プロキシを通った依頼だけを受けます。** 直接つながれると、国と接続元を好きに書かれてしまいます。プロキシで、`x-proxy-secret` のヘッダーに `PROXY_SECRET` の値を付けてください。利用者が送ってきた同じ名前のヘッダーは、上書きします。
- **生きているかは、プロキシを通らずに見られます。** `web` は `/up` と、データベースまで見る `/ready`。`worker` は `/up` で、1時間のあいだ1つも進まない仕事があると 503 を返します。
- **止める合図(SIGTERM)のあとは、途中の処理を終えてから止まります。** 25秒で待ちきれなければ止まり、残りは次に動いたものがやり直します。
- **ワーカーはいくつ動かしても構いません。** 月末の精算と台帳の突き合わせは、そのうちの1つだけが、1回だけ動かします。月末に止まっていたら、次に動いた日に同じ分を片付けます。精算でつまずいた人が知らせに出たら、直してから `settle` で動かし直せます。
- **よそのゲームを開くブラウザは、鍵を持たない別の入れ物で動かします。** 渡すのは `BROWSER_SECRET` だけで、ほかの鍵を渡すと起動しません。1回の確認ごとに新しいブラウザを立ち上げ、終われば捨てます。外へは出られない、内側だけの網に置いてください。
- **ブラウザの入れ物だけは、利用者の名前空間を使える設定が要ります。** Docker の初めの設定では使えません。付けるものは [check-image.ts](../scripts/check-image.ts) にあります。使えないときは、ワーカーの記録に `[browser]` と出て、品の確認は人が見るまで待ちます。`CHROMIUM_NO_SANDBOX=1` で閉じ込めを切れますが、手元で試すときだけにしてください。

## 住所を替える

ゲームに組み込んだ1行は、組み込んだときの住所を指し続けます。開発者に直してもらわずに済むよう、前の住所も、同じサーバーで動かし続けます。
前の住所から新しい住所への転送だけでは足りません。ブラウザの事前の確認と、決済会社の通知は、転送を追いません。

1. 新しい住所を、同じサーバーにつなぎます。前の住所は、そのまま残します。プロキシは、開かれた住所(`Host`)を変えずに渡してください。書き換えると、前の住所の窓での操作を、すべて断ります。
2. Google のログインの設定に、新しい住所の `/auth/callback/google` を足します。前の住所の分も残します。
3. `SERVICE_ORIGIN` を新しい住所にし、`FORMER_ORIGINS` に前の住所を入れて、web と worker を起動し直します。
4. 決済会社の通知の受け口は、前の住所のままで届きます。急いで替えなくて構いません。
5. 運営の人を、新しい住所で招待し直します。パスキーは、作った住所でしか使えません。招待し直した人は、操作の記録では、前とは別の人として残ります。

うまくいかずに戻すときは、`SERVICE_ORIGIN` を元の住所に戻し、新しい住所のほうを `FORMER_ORIGINS` に入れてください。替えていた間に組み込んだゲームも、そのまま動きます。

- 前の住所の1行のゲームは、購入の窓も前の住所で開き、いままで通り買えます。会員は、新しい住所ではもう一度ログインします。
- 管理画面、マイページ、運営の画面は、前の住所で開いても新しい住所へ移ります。AI に貼る説明とメールのリンクは、新しい住所だけになります。
- **`FORMER_ORIGINS` に入れてよいのは、自分が持ち続けている住所だけです。** 手放すと、次に持った人が、その1行を入れたゲームに好きなものを読み込ませられます。
- 前の住所を手放すときは、その前に、次をすべて済ませてください。
  1. 残っているゲームの1行を、開発者に替えてもらいます。
  2. 決済会社の通知の受け口を、新しい住所に作ります。支払いと、振込の口座の、2つともです。鍵も入れ替え、届くのを確かめてから、前の受け口を消します。
  3. Google のログインの設定から、前の住所の `/auth/callback/google` を消します。
  4. `FORMER_ORIGINS` から外して、web と worker を起動し直します。

## Stripe のテスト環境で払う

鍵を渡さなければ、お金の動かないテスト購入だけが動きます。
Stripe のテスト用の鍵を渡すと、確認画面の中に Stripe のカード入力欄が出ます。本番用の鍵では起動しません。

```sh
stripe listen --forward-to localhost:8787/webhooks/payments/stripe   # whsec_… が表示される
STRIPE_SECRET_KEY=sk_test_… STRIPE_PUBLISHABLE_KEY=pk_test_… STRIPE_WEBHOOK_SECRET=whsec_… pnpm dev
```

## 届かなかった通知を取り直す

通知の受け口が止まっても、支払いは決済会社で済んでいます。`recoverPayments()` を5分おきに動かすと、届かなかった通知を起きた順に取り直します。同じ通知は1回だけ処理するので、同時に動かしても、あとから届いてもかまいません。

- 起きて5分たったものから取り直します。止まっていた間の分も、30日前まで続きから見ます。
- カードの入力が済んで30分たっても品が付かない注文は、払われているかを決済会社に確かめます。
- 通知の処理の失敗、取り直した件数、取り直せなかったこと、払われたのに品が付かない注文を、運営に知らせます。同じ故障の知らせは3時間に1回までです。
- 払われたのに品が付かない注文と、カードの枠を押さえたまま引き落とせていない注文は、見つけて10分待ち、それでも片付かなければ知らせます。
- 決済会社につながらないときは例外を投げます。次の回に続きから取り直すので、そのまま動かし続けてください。
- Stripe の受け口に登録する通知の種類は [stripe.ts](../packages/payments/src/stripe.ts) の `EVENT_TYPES` にあります。
- Stripe の鍵の権限を絞るときは、引き落としと取り消しに使う PaymentIntents の書き込みと、Events と Checkout Sessions の読み取りを足してください。一覧の中身は、口座の既定の API の版で作られます。受け口の版も同じにしてください。
- `createCore` の `providers` から外した決済会社の分は、取り直しません。残った注文が片付くまでは、外さないでください。

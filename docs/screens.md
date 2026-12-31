# 画面

[README に戻る](../README.md)

## 言葉

購入画面とマイページは、日本語と英語で出ます。ブラウザの設定で決まり、右上の欄で替えられます。どちらでもない言葉の人には英語で出します。選んだ言葉は、次に開いたときも続きます。断られたときのわけも、カードの入力欄も、同じ言葉です。確認コードと、買った人へのメールも、番号を頼んだときと注文したときの画面の言葉で届きます。管理画面、運営の画面、開発者へのメールは、まだ日本語だけです。

## マイページ

マイページ(`/account`)では、購入履歴、つないだゲームと持ち物を見られます。連携を外す、すべての端末でログアウトする、退会するのもここからです。退会の前には、使えなくなる持ち物を出し、登録したアドレスに届く確認コードを入れてもらいます。つないで7日以上たった SSO があれば、その SSO でログインし直しても退会できます。LINE をつないだ人は、LINE でログインすると、連携の解除も一緒に終わります。

「ログイン方法」には、つないだ Google、LINE、GitHub と、つないだ日時が並びます。登録したアドレスに届く確認コードを入れると外せます。外すと、ほかの端末とゲームでは、もう一度ログインが必要になります。「すべての端末でログアウト」を押しても、つないだ方法からはまたログインできるので、押す前と押したあとにも同じ一覧を出します。

## 開発者の管理画面

商品を登録し、出てきた説明を AI に貼るか、2行を自分で足します。

![開発者の管理画面。商品の名前、種類、価格、販売の状態が並ぶ](images/console.png)

![ゲームに付けるための画面。AIに渡す説明と、自分で足す2行が出る](images/console-attach.png)

## 運営の画面

注文を調べ、返金や販売の停止をします。

![運営の画面。注文の一覧から返金できる](images/ops.png)

## 画像を撮り直す

画面を変えたら、README の画像を、同じプルリクエストで撮り直します。撮る順番は [shots.ts](../scripts/shots.ts) に書いてあります。
[evidence-capture](https://github.com/t-moriyama-r/evidence-capture)、Chromium、ffmpeg が要ります。録画には、Playwright の ffmpeg も使います(`pnpm --filter @game-api/checks exec playwright-core install ffmpeg`)。

```sh
EVIDENCE_CAPTURE=../evidence-capture/evidence-capture CHROMIUM_PATH=/usr/bin/chromium pnpm shots
```

## 使い方のページを直す

登録から公開までを画像で見せる [使い方のページ](guide/README.md) は、[文](guide/src/pages)と、[AI に貼る文](guide/src/prompts)と、[画像](guide/img)から作ります。`docs/guide` のすぐ下にある `.md` と `index.html` は、手で直さないでください。直したら、作り直します。

```sh
pnpm guide
```

- GitHub で読む `.md` と、いつか公開するときに使う `index.html` の2通りができます。中身は同じです。
- 書くときの決まりは README と同じです。画像が中心で、してもらうことは貼る文で頼み、コードは折りたたみの中に置きます。
- 画像は `pnpm guide:shots` で撮り直します。登録から返金までを、実際のブラウザで順番に操作します([guide-shots.ts](../scripts/guide-shots.ts))。Chromium、ffmpeg、PostgreSQL が要ります。`pnpm dev` と同じ番号を使うので、動かしていたら先に止めます。決済、振込、商品の確認は代わりのもので、お金は動きません。名前やアドレスは、`example.com` のような見本だけを写します。

  ```sh
  CHROMIUM_PATH=/usr/bin/chromium pnpm guide:shots && pnpm guide
  ```

  画像の大きさが `index.html` に入るので、撮ったあとに `pnpm guide` も動かします。root やコンテナの中では、`CHROMIUM_NO_SANDBOX=1` も付けます。

- サービスの名前は [service.ts](../packages/sdk/src/service.ts) から入ります。値段、手数料、振込、年齢の数字を変えたのに文を直し忘れると、[guide-pages.test.ts](../tests/guide-pages.test.ts) が落ちます。
- 返金の範囲、振込の保留、確認の回数など、不正の手がかりになる数字は書きません。
- 人の名前や住所が入っていないかは、テストでは見つけきれません。直すたびに、文と画像を人が見ます。

## README を直すときの決まり

README を読むのは、開発のことを知らずに、AI でゲームを作っている人です。

- 画像を上から追うだけで分かるようにする。1つの手順に、見出し、1文か2文、実際の画面の画像を1枚。押す所は赤で囲む
- してもらうことは、AI に貼る文で頼む。コピーのボタンが出る形で開いたまま見せ、自分で替える所は【 】で示す
- コードは、折りたたみの中にだけ置く
- 専門の言葉を使わない。詳しい説明は docs/ に書き、README には1行のリンクだけを置く
- 本物のお金が動くまで、すぐ使えるようには見せない

並べ方は、初めての人向けの [First Contributions](https://github.com/firstcontributions/first-contributions) を手本にしています。破ると [readme.test.ts](../tests/readme.test.ts) が落ちます。

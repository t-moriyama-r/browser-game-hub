import type { Context } from 'hono';
import { html } from 'hono/html';
import type { GameView, ProductView } from '@game-api/contracts';

/**
 * ガチャの提供割合を、誰でも見られるページにする。ゲームの中からリンクできる。
 * 購入画面と抽選と同じ登録内容から作るので、書き間違いや直し忘れが起きない。
 * 名前は開発者が付けたものなので、html`` が必ずエスケープする。
 */
export function oddsPage(c: Context, game: GameView, products: ProductView[]) {
  const gachas = products.filter((product) => product.kind === 'gacha');
  c.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
  return c.html(
    html`<!doctype html>
      <html lang="ja">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width" />
          <title>${game.name}の提供割合</title>
        </head>
        <body>
          <h1>${game.name}の提供割合</h1>
          ${gachas.length === 0 ? html`<p>販売中のガチャはありません。</p>` : ''}
          ${gachas.map(
            ({ name, options, odds }) => html`
              <h2>${name}</h2>
              <p>${options.map(({ draws, price }) => `${draws}回${price}円`).join('、')}</p>
              <table>
                <thead>
                  <tr>
                    <th>アイテム</th>
                    <th>1回ごとの割合</th>
                  </tr>
                </thead>
                <tbody>
                  ${odds.map(
                    (item) =>
                      html`<tr>
                        <td>${item.name}</td>
                        <td>${item.percent}%</td>
                      </tr>`,
                  )}
                </tbody>
              </table>
            `,
          )}
        </body>
      </html>`,
  );
}

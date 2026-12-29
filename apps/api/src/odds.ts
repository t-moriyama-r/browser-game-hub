import type { Context } from 'hono';
import { html } from 'hono/html';
import { pageLanguage, type GameView, type ProductView } from '@game-api/contracts';

const texts = {
  ja: {
    title: (name: string) => `${name}の提供割合`,
    none: '販売中のガチャはありません。',
    option: (draws: number, price: number) => `${draws}回${price}円`,
    separator: '、',
    columns: ['アイテム', '1回ごとの割合'],
  },
  en: {
    title: (name: string) => `Chances in ${name}`,
    none: 'No gacha is on sale.',
    option: (draws: number, price: number) =>
      `${draws} ${draws === 1 ? 'draw' : 'draws'} for JPY ${price}`,
    separator: ', ',
    columns: ['Item', 'Chance for each draw'],
  },
};

/**
 * ガチャの提供割合を、誰でも見られるページにする。ゲームの中からリンクできる。
 * 購入画面と抽選と同じ登録内容から作るので、書き間違いや直し忘れが起きない。
 * 名前は開発者が付けたものなので、html`` が必ずエスケープする。
 */
export function oddsPage(c: Context, game: GameView, products: ProductView[]) {
  const lang = pageLanguage(c.req.raw.headers);
  const t = texts[lang];
  c.header('vary', 'accept-language, cookie');
  const gachas = products.filter((product) => product.kind === 'gacha');
  c.header('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
  return c.html(
    html`<!doctype html>
      <html lang="${lang}">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width" />
          <title>${t.title(game.name)}</title>
        </head>
        <body>
          <h1>${t.title(game.name)}</h1>
          ${gachas.length === 0 ? html`<p>${t.none}</p>` : ''}
          ${gachas.map(
            ({ name, options, odds }) => html`
              <h2>${name}</h2>
              <p>${options.map(({ draws, price }) => t.option(draws, price)).join(t.separator)}</p>
              <table>
                <thead>
                  <tr>
                    ${t.columns.map((column) => html`<th>${column}</th>`)}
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

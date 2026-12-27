// 動作を確かめるための仮の確認画面。本番の画面は、画面イメージに沿って別に作る。
const element = (name, text, props = {}) =>
  Object.assign(document.createElement(name), { textContent: text, ...props });

/** 疑似決済。本物では、ここで決済会社の画面に移る。 */
async function pay(api, order) {
  await api.startCheckout(order.id);
  if (order.payWith === 'coin') return;
  const paid = await fetch(`/dev/pay/${order.id}`, { method: 'POST' });
  if (!paid.ok) throw new Error('疑似決済に失敗しました');
}

export function purchase(product, { api, origin }) {
  const dialog = document.createElement('dialog');
  document.body.append(dialog);

  return new Promise((resolve) => {
    const finish = (result) => {
      dialog.remove();
      resolve(result);
    };
    const attempt = (work) => async () => {
      try {
        await work();
      } catch (error) {
        await render(error.message);
      }
    };

    async function render(message = '') {
      const coins = await api.getCoins();
      const options = product.options ?? [product];
      const buttons = options.flatMap(({ draws, price, payWith, coins: cost }) =>
        payWith.map((method) => {
          const label = method === 'coin' ? `コイン${cost}枚` : `${price}円`;
          return element('button', `${draws ? `${draws}回 ` : ''}${label}`, {
            onclick: attempt(async () => {
              const order = await api.createOrder(product.id, { draws, payWith: method });
              await pay(api, order);
              finish({ orderId: order.id });
            }),
          });
        }),
      );
      const packs = coins.packs.map((pack) =>
        element('button', `コイン${pack.coins}枚を${pack.price}円で買う`, {
          onclick: attempt(async () => {
            await pay(api, await api.createCoinOrder(pack.coins));
            await render('コインを買いました');
          }),
        }),
      );
      const odds = element('ul', '');
      odds.append(...(product.odds ?? []).map((o) => element('li', `${o.name} ${o.percent}%`)));
      dialog.replaceChildren(
        element('p', `${product.name}(${origin})`),
        odds,
        ...buttons,
        element(
          'p',
          `持っているコイン ${coins.balance}枚。買った日から${coins.validMonths}か月使えます`,
        ),
        ...packs,
        element('button', 'やめる', { onclick: () => finish(null) }),
        element('p', message),
      );
    }

    dialog.oncancel = (event) => {
      event.preventDefault();
      finish(null);
    };
    void render().then(() => dialog.showModal());
  });
}

export const signIn = () => Promise.reject(new Error('開発用のハブでは、いつもログインしています'));

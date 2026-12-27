// 動作を確かめるための仮の確認画面。本番の画面は、画面イメージに沿って別に作る。
const element = (name, text, props = {}) =>
  Object.assign(document.createElement(name), { textContent: text, ...props });

async function pay(api, order, dialog) {
  const { action } = await api.startCheckout(order.id);
  if (order.payWith === 'coin') return;
  if (action.type === 'stripe') await payWithStripe(action, dialog);
  else {
    const paid = await fetch(`/dev/pay/${order.id}`, { method: 'POST' });
    if (!paid.ok) throw new Error('疑似決済に失敗しました');
  }
  if (!(await api.waitForPayment(order.id))) {
    throw new Error(
      '支払いの確認に時間がかかっています。あとでゲームを開き直すと、買ったものが入ります',
    );
  }
}

/** Stripe の入力欄を、この画面の中に出す。カード番号はこのページを通らない。 */
async function payWithStripe({ publishableKey, clientSecret }, dialog) {
  if (!window.Stripe) {
    await new Promise((resolve, reject) => {
      const script = element('script', '', { src: 'https://js.stripe.com/endive/stripe.js' });
      script.onload = resolve;
      script.onerror = () => reject(new Error('Stripe を読み込めませんでした'));
      document.head.append(script);
    });
  }
  const box = element('div', '');
  dialog.append(box);
  let checkout;
  try {
    await new Promise((resolve, reject) => {
      window
        .Stripe(publishableKey)
        .createEmbeddedCheckoutPage({
          fetchClientSecret: () => Promise.resolve(clientSecret),
          onComplete: resolve,
        })
        .then((created) => {
          checkout = created;
          checkout.mount(box);
        })
        .catch(reject);
    });
  } finally {
    checkout?.destroy();
    box.remove();
  }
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
              await pay(api, order, dialog);
              finish({ orderId: order.id });
            }),
          });
        }),
      );
      const packs = coins.packs.map((pack) =>
        element('button', `コイン${pack.coins}枚を${pack.price}円で買う`, {
          onclick: attempt(async () => {
            await pay(api, await api.createCoinOrder(pack.coins), dialog);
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

export const signIn = () => Promise.reject(new Error('開発用の画面では、いつもログインしています'));

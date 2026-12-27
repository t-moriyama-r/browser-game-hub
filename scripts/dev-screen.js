// 動作を確かめるための仮の確認画面。本番の画面は、画面イメージに沿って別に作る。
const element = (name, text, props = {}) =>
  Object.assign(document.createElement(name), { textContent: text, ...props });

async function pay(api, order, dialog) {
  const { action } = await api.startCheckout(order.id);
  if (order.payWith === 'coin' || order.isTest) return;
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

/** 画面を1つ開く。done に渡した値が結果になり、やめると null になる。 */
function openDialog(render) {
  const dialog = document.createElement('dialog');
  document.body.append(dialog);
  return new Promise((resolve) => {
    const done = (result) => {
      dialog.remove();
      resolve(result);
    };
    dialog.oncancel = (event) => {
      event.preventDefault();
      done(null);
    };
    void Promise.resolve(render(dialog, done)).then(() => dialog.showModal());
  });
}

const cancelButton = (done) => element('button', 'やめる', { onclick: () => done(null) });

/** 1つだけ入れてもらう画面。submit が例外を投げたら、その文を出してもう一度入れてもらう。 */
const ask = (label, props, submit) =>
  openDialog((dialog, done) => {
    const input = element('input', '', { required: true, ...props });
    const message = element('p', '');
    const form = element('form', '', {
      onsubmit: async (event) => {
        event.preventDefault();
        try {
          await submit(input.value);
          done(input.value);
        } catch (error) {
          message.textContent = error.message;
        }
      },
    });
    form.append(element('label', label), input, element('button', '続ける'));
    dialog.append(form, message, cancelButton(done));
  });

async function send(method, path, body) {
  const response = await fetch(path, {
    ...{ method, headers: { 'content-type': 'application/json' } },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(result?.error?.message ?? result?.message ?? 'できませんでした');
}

const currentMe = async () => {
  const response = await fetch('/app/me');
  return response.ok ? response.json() : null;
};

export async function signIn({ change }) {
  if (change || !(await currentMe())) {
    const email = await ask('メールアドレス', { type: 'email' }, (value) =>
      send('POST', '/auth/email-otp/send-verification-otp', { email: value, type: 'sign-in' }),
    );
    if (!email) return false;
    const code = await ask('届いた6桁の番号', { inputMode: 'numeric' }, (value) =>
      send('POST', '/auth/sign-in/email-otp', { email, otp: value.trim() }),
    );
    if (!code) return false;
  }
  if ((await currentMe())?.name) return true;
  const name = await ask('ニックネーム(ゲームにも見えます)', {}, (value) =>
    send('PATCH', '/app/me', { name: value }),
  );
  return name !== null;
}

export const consent = async ({ game, me }) =>
  (await openDialog((dialog, done) => {
    dialog.append(
      element('p', `「${game.name}」とつなぎますか`),
      element('p', `渡すもの: ニックネーム(${me.name})と、このゲームだけの番号`),
      element('p', '渡さないもの: メールアドレス、生年月日、カード'),
      element('button', 'つないで続ける', { onclick: () => done(true) }),
      cancelButton(done),
    );
  })) === true;

export const purchase = (product, { api, origin, isTest }) =>
  openDialog((dialog, finish) => {
    const attempt = (work) => async () => {
      try {
        await work();
      } catch (error) {
        if (error.code !== 'birth_date_required') return render(error.message);
        const saved = await ask('生年月日(購入は18歳からです)', { type: 'date' }, (birthDate) =>
          send('PATCH', '/app/me', { birthDate }),
        );
        await render(saved ? 'もう一度押してください' : '');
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
        element('p', isTest ? 'テスト購入です。お金は動きません' : ''),
        element('p', `${product.name}(${origin})`),
        odds,
        ...buttons,
        element(
          'p',
          `持っているコイン ${coins.balance}枚。買った日から${coins.validMonths}か月使えます`,
        ),
        ...packs,
        cancelButton(finish),
        element('p', message),
      );
    }

    return render();
  });

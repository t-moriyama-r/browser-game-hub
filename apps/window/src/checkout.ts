import { FLAG_REASONS, type FlagReason } from '@game-api/contracts';
import type {
  CheckoutView,
  MeView,
  OrderView,
  PriceView,
  ProductView,
  UndeliveredOrder,
  Words,
} from '@game-api/contracts';
import { screenLanguage, type PurchaseScreen } from '@game-api/sdk/host';
import {
  alertBox,
  attempt,
  el,
  heading,
  note,
  primary,
  reasonOf,
  SaidError,
  secondary,
  submit as send,
  textButton,
} from './dom.ts';
import { watchCalm } from './calm.ts';
import { nameOf } from './language.ts';
import { accountNote, type loginScreens } from './login.ts';
import type { Stage, WindowConfig } from './stage.ts';
import type { WindowText } from './text.ts';

type Choice = PriceView & { draws?: number };

type PurchaseContext = Pick<Parameters<PurchaseScreen>[1], 'api' | 'game' | 'me'>;

/** 支払いの画面の終わり方。other は、別のカードでやり直す。 */
type CardResult = 'done' | 'left' | 'other';

/** 買う前の画面に出す、払うカード。number は番号を入れて払うが、保存したカードもあるとき。 */
type ShownCard = 'saved' | 'number' | 'spent';

/** 支払いの途中で本人がやめた。画面に理由は出さない。 */
class Canceled extends Error {}

/** 保存したカードでは払えなかった。 */
class SavedCardError extends SaidError {}

export function purchaseScreens(
  stage: Stage,
  config: WindowConfig,
  text: WindowText,
  {
    birthDate: askBirthDate,
    enterCode,
  }: Pick<ReturnType<typeof loginScreens>, 'birthDate' | 'enterCode'>,
) {
  const money: WindowText['money'] = (...price) => text.money(...price);
  const testBanner = ({ game }: PurchaseContext) =>
    game.isTest &&
    el(
      'p',
      { className: 'test' },
      ...[el('b', { textContent: text.test.label }), text.test.detail],
      game.keepsLocked && el('span', { textContent: text.test.locked }),
    );

  const sellerLink = () =>
    el('a', {
      ...{ href: config.links.seller, target: '_blank', rel: 'noopener' },
      textContent: text.purchase.seller,
    });

  /** 生年月日がまだなら聞いて、同じ依頼をもう一度する。 */
  async function createOrder<T>(me: MeView, create: () => Promise<T>): Promise<T> {
    try {
      return await create();
    } catch (error) {
      if ((error as { code?: string }).code !== 'birth_date_required') throw error;
      if (!(await askBirthDate(me))) throw new Canceled();
      return create();
    }
  }

  /**
   * 支払いを済ませる。カードなら入力欄を出す。サーバーが支払いを確かめるまで戻らない。
   * 別のカードで払うと選んだら、この注文を取り消して other を返す。
   */
  async function pay(
    order: OrderView,
    title: string,
    context: PurchaseContext,
    otherCard: boolean,
  ): Promise<'done' | 'other'> {
    const { api } = context;
    const { action, savedCard } = await api.startCheckout(order.id, otherCard ? { otherCard } : {});
    if (action.type === 'redirect') throw new SaidError(() => text.purchase.unsupported);
    if (action.type === 'stripe') {
      const ended = await payByCard(action, order, title, savedCard);
      if (ended !== 'done') {
        // 入力欄はもう無いが、支払いと行き違いになることはある。そのときは品が付き、運営が確かめる。
        await api.cancelOrder(order.id).catch(() => undefined);
        if (ended === 'left') throw new Canceled();
        return ended;
      }
    }
    // 通知を待つ間に閉じられても、支払いの続きだと分かるようにしておく。
    void api.markSubmitted(order.id).catch(() => undefined);
    if (!(await waiting(api.waitForPayment(order.id)))) {
      const { refused } = await api.getOrder(order.id);
      if (refused === 'saved_card') throw new SavedCardError(() => text.notCharged(refused));
      throw new SaidError(() => (refused ? text.notCharged(refused) : text.purchase.late));
    }
    return 'done';
  }

  /** メールに届いた確認コードで、保存したカードをこのブラウザでも使えるようにする。やめたら false。 */
  async function allowSavedCard({ api, me }: PurchaseContext): Promise<boolean> {
    await api.sendCardCode();
    return (
      (await enterCode(me.email ?? '', {
        resend: async () => void (await api.sendCardCode()),
        finish: async (code) => void (await api.useSavedCard(code)),
        ...{ submit: text.savedCard.submit, other: text.savedCard.back, canFixEmail: false },
      })) === true
    );
  }

  const waiting = async <T>(work: Promise<T>): Promise<T> => {
    let finish: (value: null) => void = () => {};
    void stage.show<null>((done) => {
      finish = done;
      return el(
        'section',
        { className: 'panel', aria: { live: 'polite' } },
        el('p', { className: 'waiting', textContent: text.purchase.waiting }),
      );
    });
    try {
      return await work;
    } finally {
      finish(null);
    }
  };

  /** 決済会社の入力欄を、この画面の中に出す。カード番号はこのサービスを通らない。 */
  async function payByCard(
    { publishableKey, clientSecret }: Extract<CheckoutView['action'], { type: 'stripe' }>,
    { amount, currency }: OrderView,
    title: string,
    savedCard: CheckoutView['savedCard'],
  ): Promise<CardResult> {
    const t = text.savedCard;
    const Stripe = await loadStripe(() => text.purchase.cardFailed);
    let checkout: EmbeddedCheckout | undefined;
    try {
      return await stage.show<CardResult>(
        (done) => {
          const box = el('div', { className: 'card-form' });
          const wait = note(t.wait);
          const screen = el(
            'section',
            { className: 'panel' },
            el(
              'p',
              { className: 'summary' },
              title,
              el('b', { textContent: money(amount, currency) }),
            ),
            savedCard === 'shown' && wait,
            box,
            alertBox(),
            savedCard === 'shown' && secondary(t.other, () => done('other')),
            secondary(text.leave, () => done('left')),
          );
          // 番号を入れずに払えるので、押した勢いで払わせない。枠ごと消さないと、キー操作が中に届く。
          if (savedCard === 'shown') {
            box.hidden = true;
            watchCalm(screen, (isCalm) => {
              wait.hidden = isCalm;
              box.hidden = !isCalm;
              // 隠しただけでは、枠の中がキーを受け取り続ける。
              const active = document.activeElement;
              if (!isCalm && box.contains(active)) (active as HTMLElement).blur();
            });
          }
          void attempt(
            screen,
            async () => {
              checkout = await Stripe(publishableKey).createEmbeddedCheckoutPage({
                fetchClientSecret: () => Promise.resolve(clientSecret),
                onComplete: () => done('done'),
              });
              checkout.mount(box);
            },
            text,
          );
          return screen;
        },
        { fixed: true },
      );
    } finally {
      checkout?.destroy();
    }
  }

  /** どのカードで払うか。押すと、もう一方に替える。 */
  const cardRow = (card: ShownCard, change: () => void) => {
    const t = text.savedCard;
    if (card === 'spent') return note(t.spent);
    return el(
      'div',
      { className: 'pay-with' },
      el('span', { textContent: card === 'saved' ? t.pay : t.number }),
      textButton(card === 'saved' ? t.other : t.pay, change),
    );
  };

  /** 最終確認の画面。分量、価格、使える時期、取り消しの条件を、押す前にすべて見せる。 */
  const confirm = (
    product: ProductView,
    choices: Choice[],
    context: PurchaseContext,
    {
      draws,
      error,
      again,
      card,
    }: { draws?: number; error: unknown; again: boolean; card: ShownCard | null },
  ) => {
    let choice = choices.find((c) => c.draws === draws) ?? choices[0];
    return stage.show<(Choice & { then?: 'flag' | 'card' }) | 'switch' | null>((done) => {
      const price = (c: Choice) => money(c.price, product.currency);
      const submit = primary('');
      const wait = note(text.savedCard.wait);
      wait.id = 'wait';
      // ゲームで連打している人が、出たばかりの画面で買ってしまわないようにする。
      submit.disabled = true;
      submit.setAttribute('aria-describedby', wait.id);
      const label = () => {
        if (!choice) return;
        submit.textContent = choice.draws
          ? text.purchase.draw(choice.draws, price(choice))
          : text.purchase.buy(price(choice));
      };
      label();
      const alert = alertBox();
      if (error) alert.textContent = reasonOf(error, text);
      const form = el(
        'form',
        { className: 'panel' },
        testBanner(context),
        el(
          'div',
          { className: 'product' },
          el(
            'div',
            {},
            el('small', { textContent: context.game.name }),
            el('h1', { textContent: product.name }),
          ),
          product.kind === 'grant' &&
            el('b', { textContent: money(product.price, product.currency) }),
        ),
        contents(product),
        product.kind === 'gacha' &&
          el(
            'div',
            { className: 'gacha' },
            el(
              'div',
              { className: 'choices', role: 'radiogroup', aria: { label: text.purchase.draws } },
              el('small', { textContent: text.purchase.draws }),
              ...choices.map((c) =>
                radio('draws', c === choice, [text.purchase.times(c.draws ?? 1), price(c)], () => {
                  choice = c;
                  label();
                }),
              ),
            ),
            oddsTable(product.odds, text.purchase.odds),
          ),
        card && cardRow(card, () => done(choice ? { ...choice, then: 'card' } : null)),
        el(
          'div',
          { className: 'row' },
          secondary(text.purchase.cancel, () => done(null)),
          submit,
        ),
        wait,
        alert,
        note(
          text.purchase.payment,
          product.kind === 'gacha'
            ? text.purchase.gacha(nameOf(config.serviceName))
            : text.purchase.unlock,
          el('br'),
          sellerLink(),
        ),
        note(text.purchase.given),
        // 続けて引く途中で人が替わると、前の人が引いたものを渡せない。
        !again && accountNote(text, context.me, () => done('switch')),
        note(textButton(text.flag.open, () => done(choice ? { ...choice, then: 'flag' } : null))),
      );
      form.onsubmit = (event) => {
        event.preventDefault();
        if (!submit.disabled) done(choice ?? null);
      };
      watchCalm(form, (isCalm) => {
        submit.disabled = !isCalm;
        wait.style.visibility = isCalm ? 'hidden' : '';
        // 見えなくしても、付けたままでは読み上げられる。
        if (isCalm) submit.removeAttribute('aria-describedby');
        else submit.setAttribute('aria-describedby', wait.id);
      });
      return form;
    });
  };

  /** 通報を送り、確認の画面に戻る。 */
  async function flag(product: ProductView, { api, game }: PurchaseContext): Promise<void> {
    const t = text.flag;
    let reason: FlagReason | null = null;
    const sent = await stage.show<boolean>((done) => {
      const comment = el('input', { name: 'comment', type: 'text', maxLength: 200 });
      const form = el(
        'form',
        { className: 'panel' },
        heading(t.title, t.lead(game)),
        el(
          'div',
          { className: 'choices', role: 'radiogroup', aria: { label: t.lead(game) } },
          ...FLAG_REASONS.map((value) =>
            radio('reason', value === reason, [t.reasons[value]], () => (reason = value)),
          ),
        ),
        el('label', { className: 'field' }, t.comment, comment),
        el(
          'div',
          { className: 'row' },
          secondary(t.back, () => done(false)),
          primary(t.submit),
        ),
        alertBox(),
        note(t.note),
      );
      form.querySelector('input')?.setAttribute('data-focus', '');
      form.onsubmit = (event) => {
        event.preventDefault();
        void send(
          form,
          async () => {
            if (!reason) throw new Error(t.choose);
            if (reason === 'other' && comment.value.trim() === '') throw new Error(t.explain);
            await api.flagGame({ reason, comment: comment.value, product: product.id });
            done(true);
          },
          text,
        );
      };
      return form;
    });
    if (!sent) return;
    await stage.show<null>((done) => {
      // 読み上げで、送れたことが伝わるようにする。
      const title = heading(t.done, t.thanks);
      title.tabIndex = -1;
      title.dataset.focus = '';
      return el(
        'section',
        { className: 'panel' },
        title,
        primary(t.back, () => done(null)),
      );
    });
  }

  /** 買ったものを見せる。もう一度引くなら true。 */
  const result = (order: OrderView, context: PurchaseContext) =>
    stage.show<boolean>((done) => {
      const gacha = order.product.kind === 'gacha';
      return el(
        'section',
        { className: 'panel' },
        testBanner(context),
        el('h1', {
          textContent: gacha
            ? text.result.gacha(order.draws ?? 1)
            : text.result.unlock(order.product),
        }),
        gacha &&
          el(
            'ul',
            { className: 'results' },
            ...order.received.map(({ name }) => el('li', { textContent: name })),
          ),
        el(
          'div',
          { className: 'row' },
          gacha && secondary(text.result.again, () => done(true)),
          primary(text.backToGame, () => done(false)),
        ),
        note(text.result.saved),
      );
    });

  /** 前に払った分があるとき。receive は受け取って戻る、buy は受け取ったうえで買い足す。 */
  const showUndelivered = (
    product: ProductView,
    found: UndeliveredOrder[],
    context: PurchaseContext,
  ) =>
    stage.show<'receive' | 'buy'>((done) => {
      const t = text.undelivered;
      return el(
        'section',
        { className: 'panel' },
        testBanner(context),
        heading(t.title),
        note(t.lead),
        el(
          'ul',
          { className: 'bought' },
          ...found.map(({ createdAt, draws, amount, currency, received }) =>
            el(
              'li',
              {},
              t.line(text.time(createdAt), product.name, draws, money(amount, currency)),
              draws !== null &&
                el('small', {
                  textContent: (received ?? []).map(({ name }) => name).join(text.separator),
                }),
            ),
          ),
        ),
        el(
          'div',
          { className: 'answers' },
          primary(t.receive, () => done('receive')),
          secondary(t.again, () => done('buy')),
        ),
      );
    });

  const showPending = (context: PurchaseContext) =>
    stage.show<boolean>((done) => {
      const t = text.undelivered;
      return el(
        'section',
        { className: 'panel' },
        testBanner(context),
        heading(t.pendingTitle),
        note(t.pending),
        el(
          'div',
          { className: 'answers' },
          primary(text.backToGame, () => done(false)),
          secondary(t.payAnyway, () => done(true)),
        ),
      );
    });

  /**
   * 払う前に、同じ商品の、ゲームに届いていない購入を片付ける。
   * 済んだ分は orderIds に足し、続けて買ってよければ true を返す。known は、もう本人に見せた分。
   */
  async function settleBefore(
    product: ProductView,
    context: PurchaseContext,
    { orderIds, known }: { orderIds: string[]; known: Set<string> },
  ): Promise<boolean> {
    const { api } = context;
    const find = async () =>
      (await api.getUndelivered(product.id)).filter(
        ({ id }) => !known.has(id) && !orderIds.includes(id),
      );
    let found = await find();
    const pending = found.filter(({ received }) => received === null);
    if (pending.length > 0) {
      await waiting(Promise.all(pending.map(({ id }) => api.waitForPayment(id))));
      found = await find();
    }
    const paid = found.filter(({ received }) => received !== null);
    if (paid.length > 0) {
      orderIds.push(...paid.map(({ id }) => id));
      if ((await showUndelivered(product, paid, context)) === 'receive') return false;
    }
    const late = found.filter(({ received }) => received === null);
    if (late.length === 0) return true;
    for (const { id } of late) known.add(id);
    return showPending(context);
  }

  /** 開発者本人なら、アカウントを替えるとテスト購入ができる。 */
  const refused = (reason: Words, me: MeView) =>
    stage.show<'switch' | null>((done) =>
      el(
        'section',
        { className: 'panel' },
        heading(reason[screenLanguage()]),
        primary(text.backToGame, () => done(null)),
        accountNote(text, me, () => done('switch')),
      ),
    );

  const purchase: PurchaseScreen = async (product, { showResult, ...context }) => {
    const { api, game, me } = context;
    if (game.notForSale) return refused(game.notForSale.reason, me);
    const choices = (product.kind === 'gacha' ? product.options : [product]).filter(
      ({ payable }) => payable,
    );
    if (choices.length === 0) throw new Error(text.purchase.noPrice(product.id));
    const orderIds: string[] = [];
    const bought = () => (orderIds.length > 0 ? { orderIds } : null);
    const seen = { orderIds, known: new Set<string>() };
    if (!(await settleBefore(product, context, seen))) return bought();
    let draws: number | undefined;
    let failure: unknown = null;
    // 保存したカードで断られたら、次は番号を入れてもらう。
    let otherCard = false;
    for (;;) {
      // 分からなければ、何も出さない。支払いの画面で、サーバーがもう一度決める。
      const choice = game.isTest ? null : await api.getCardChoice().catch(() => null);
      const state = choice?.savedCard ?? null;
      const isSaved: boolean = state === 'shown' && !otherCard;
      const chosen = await confirm(product, choices, context, {
        ...(draws === undefined ? {} : { draws }),
        ...{ error: failure, again: orderIds.length > 0 },
        card: state === null || state === 'spent' ? state : isSaved ? 'saved' : 'number',
      });
      if (chosen === null) return bought();
      if (chosen === 'switch') return chosen;
      draws = 'draws' in chosen ? chosen.draws : undefined;
      if (chosen.then === 'card') {
        failure = null;
        otherCard = isSaved;
        if (state !== 'new_browser') continue;
        // やめても、番号を入れて払える。
        await allowSavedCard(context).catch((error: unknown) => (failure = error));
        continue;
      }
      if (chosen.then === 'flag') {
        await flag(product, context);
        failure = null;
        continue;
      }
      try {
        // 見せている間に、前の支払いの通知が届いていることもある。
        if (!(await settleBefore(product, context, seen))) return bought();
        const options = draws === undefined ? {} : { draws };
        let order: OrderView;
        for (;;) {
          order = await createOrder(context.me, () =>
            api.createOrder(product.id, { ...options, otherCard }),
          );
          const ended = await pay(order, product.name, context, otherCard);
          if (ended === 'done') break;
          otherCard = true;
        }
        orderIds.push(order.id);
        otherCard = false;
        const paid = showResult ? await api.getOrder(order.id) : null;
        if (!paid || !(await result(paid, context))) return { orderIds };
        failure = null;
      } catch (error) {
        failure = error instanceof Canceled ? null : error;
        // やめて戻っただけなら、選んだカードはそのままにする。
        if (error instanceof SavedCardError) otherCard = true;
      }
    }
  };

  return { purchase };
}

/** 何がいくつ付くか。商品と同じ名前のものが1つ付くだけなら、書かない。 */
function contents(product: ProductView) {
  if (product.kind === 'gacha') return null;
  const [only, ...rest] = product.grants;
  if (rest.length === 0 && only?.count === 1 && only.name === product.name) return null;
  return el(
    'ul',
    { className: 'contents' },
    ...product.grants.map(({ name, count }) => el('li', { textContent: `${name} ×${count}` })),
  );
}

function radio(name: string, checked: boolean, labels: string[], onchange: () => void) {
  return el(
    'label',
    { className: 'choice' },
    el('input', { type: 'radio', name, checked, onchange }),
    ...labels.map((text) => el('span', { textContent: text })),
  );
}

const oddsTable = (odds: { name: string; percent: number }[], caption: string) =>
  el(
    'table',
    { className: 'odds' },
    el('caption', { textContent: caption }),
    el(
      'tbody',
      {},
      ...odds.map(({ name, percent }) =>
        el(
          'tr',
          {},
          el('th', { scope: 'row', textContent: name }),
          el('td', { textContent: `${percent}%` }),
        ),
      ),
    ),
  );

interface EmbeddedCheckout {
  mount(target: HTMLElement): void;
  destroy(): void;
}
type StripeFactory = (publishableKey: string) => {
  createEmbeddedCheckoutPage(options: {
    fetchClientSecret: () => Promise<string>;
    onComplete: () => void;
  }): Promise<EmbeddedCheckout>;
};

const STRIPE_SCRIPT = 'https://js.stripe.com/endive/stripe.js';

function loadStripe(failed: () => string): Promise<StripeFactory> {
  const loaded = () => (window as unknown as { Stripe?: StripeFactory }).Stripe;
  const ready = loaded();
  if (ready) return Promise.resolve(ready);
  return new Promise((resolve, reject) => {
    const fail = () => reject(new SaidError(failed));
    const script = el('script', {
      src: STRIPE_SCRIPT,
      onload: () => {
        const factory = loaded();
        if (factory) resolve(factory);
        else fail();
      },
      onerror: fail,
    });
    document.head.append(script);
  });
}

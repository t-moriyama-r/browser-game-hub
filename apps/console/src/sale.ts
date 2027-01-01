import type { SaleProduct, SaleView, StartSaleInput } from '@game-api/contracts';
import { TITLE_LENGTH } from '@game-api/contracts/names';
import { MAX_PRICE, PLAN_DRAWS, PLAN_PROBLEMS } from '@game-api/contracts/plan';
import { alertBox, el, note } from '@game-api/window/dom';
import { ApiError } from './call.ts';
import { text } from './text.ts';
import { button, copyButton, field, input, linkTo, onSubmit, page } from './ui.ts';

const t = text.sale;
const yen = (price: number) => text.money(price, 'JPY');

interface SalePageOptions {
  view: SaleView;
  /** 1回の支払いの最低額。 */
  minimumAmount: number;
  /** うまくいかないときに、もう一度 AI に貼る文。 */
  request: string;
  /** 商品の一覧の住所。 */
  listing: string;
  read: () => Promise<SaleView>;
  start: (shown: Pick<StartSaleInput, 'shownSite' | 'products'>) => Promise<unknown>;
  onStarted: () => void;
}
type ReadyView = Extract<SaleView, { state: 'ready' }>;
/** 本人が書き直した欄。画面を出し直しても残す。 */
type Edits = Map<string, { name?: string; price?: string }>;

/** AI が書いた「売る内容」を見て、「この内容で売る」を押す画面。開いただけでは、何も登録しない。 */
export function salePage(options: SalePageOptions): HTMLElement {
  const body = el('div', { className: 'sale' });
  const screen = page(t.title, null, body);
  const draw = (view: SaleView, said = '', edits: Edits = new Map()) => {
    const title = screen.querySelector('h1');
    if (title) title.textContent = view.state === 'copy' ? t.notYet : t.title;
    body.replaceChildren(
      view.state === 'copy'
        ? copyAgain(view, options, said)
        : saleForm(view, options, { said, edits, draw }),
    );
  };
  draw(options.view);
  return screen;
}

const gameName = ({ game }: SaleView) => el('h2', { textContent: game.name });

/** 売り始められないとき。することは、コピーして AI に貼ることだけにする。 */
function copyAgain(
  view: Extract<SaleView, { state: 'copy' }>,
  { request, listing }: SalePageOptions,
  said: string,
): HTMLElement {
  const reason = PLAN_PROBLEMS[view.problem.code].ja;
  // 販売を止めた商品は、AI に貼り直しても売り直せない。
  const children =
    view.problem.code === 'stopped'
      ? [el('b', { textContent: reason }), linkTo(t.listing, listing, 'button primary')]
      : [
          el('b', { textContent: t.copyAgain }),
          copyButton(text.handOver.copy, request, true),
          el('details', {}, el('summary', { textContent: t.reason }), note(reason)),
        ];
  const alert = alertBox();
  alert.textContent = said;
  return el('section', { className: 'sale-copy' }, gameName(view), alert, ...children);
}

interface Drawing {
  said: string;
  edits: Edits;
  draw: (view: SaleView, said: string, edits: Edits) => void;
}

function saleForm(
  view: ReadyView,
  { minimumAmount, read, start, onStarted }: SalePageOptions,
  { said, edits, draw }: Drawing,
): HTMLFormElement {
  const cards = view.products.map((product) =>
    product.isNew
      ? newProduct(product, minimumAmount, edits.get(product.id))
      : {
          node: productCard(product),
          read: () => product,
          edits: () => ({}),
          isFilled: () => true,
        },
  );
  const alert = alertBox();
  alert.textContent = said;
  const sell = button(t.sell);
  const form = el(
    'form',
    {},
    gameName(view),
    view.isNewSite
      ? el('p', { className: 'sale-site' }, t.site, el('b', { textContent: view.site }))
      : note(t.knownSite(view.site)),
    ...cards.map(({ node }) => node),
    alert,
    sell,
  );
  const update = () => (sell.disabled = !cards.every(({ isFilled }) => isFilled()));
  form.addEventListener('input', update);
  update();
  onSubmit(form, async () => {
    try {
      await start({ shownSite: view.site, products: cards.map((card) => card.read()) });
    } catch (error) {
      if (!(error instanceof ApiError && error.code === 'conflict')) throw error;
      // 見せたものと、いまの登録やページが違う。見ていない内容では売らず、新しい内容を見せる。
      const kept = view.products.map(({ id }, i) => [id, cards[i]?.edits() ?? {}] as const);
      return draw(await read(), error.message, new Map(kept));
    }
    onStarted();
  });
  return form;
}

/** 大きく出す名前と値段。 */
const productCard = (product: SaleProduct, ...children: (Node | null)[]) =>
  el(
    'section',
    { className: 'sale-product' },
    el('b', { textContent: product.name }),
    product.effect === null ? null : el('span', { textContent: product.effect }),
    ...(children.length > 0 ? children : [priceOf(product)]),
    product.kind === 'grant'
      ? null
      : el(
          'details',
          {},
          el('summary', { textContent: t.prizes }),
          el(
            'ul',
            { className: 'sale-prizes' },
            ...product.prizes.map(({ name, percent }) =>
              el('li', {}, el('span', { textContent: name }), t.percent(percent)),
            ),
          ),
        ),
  );

function priceOf(product: SaleProduct): HTMLElement {
  const draws = product.kind === 'gacha' ? product.options : [];
  const shown =
    product.price === null
      ? null
      : product.kind === 'gacha'
        ? t.each(yen(product.price))
        : yen(product.price);
  return el(
    'div',
    { className: 'sale-price' },
    shown === null ? null : el('strong', { textContent: shown }),
    draws.length === 0
      ? null
      : el('span', {
          textContent: draws
            .map(({ draws: count, price }) => `${text.purchase.times(count)} ${yen(price)}`)
            .join(text.separator),
        }),
  );
}

/** まだ登録していない商品。名前と値段は AI が考えた案なので、ここで変えられる。 */
function newProduct(
  product: SaleProduct,
  minimumAmount: number,
  edit: { name?: string; price?: string } = {},
) {
  const isGacha = product.kind === 'gacha';
  const [min, max] = isGacha
    ? [Math.ceil(minimumAmount / PLAN_DRAWS[0]), Math.floor(MAX_PRICE / PLAN_DRAWS[2])]
    : [minimumAmount, MAX_PRICE];
  const first = product.price === null ? '' : String(product.price);
  const name = input('sale-name', {
    ...{ value: edit.name ?? product.name, required: true, maxLength: TITLE_LENGTH },
  });
  const price = input('sale-price', {
    ...{ type: 'number', inputMode: 'numeric', value: edit.price ?? first, required: true },
    ...{ min: String(min), max: String(max), step: '1' },
  });
  const read = (): SaleProduct => {
    const value = price.value === '' ? null : Number(price.value);
    const common = { name: name.value, price: value };
    if (!isGacha) return { ...product, ...common };
    return { ...product, ...common };
  };
  /** 出すときだけ、引く回数ごとの値段も付ける。 */
  const shown = (): SaleProduct => {
    const one = read();
    if (one.kind === 'grant' || one.price === null) return one;
    const each = one.price;
    return { ...one, options: PLAN_DRAWS.map((draws) => ({ draws, price: each * draws })) };
  };
  const big = el('div');
  const change = el(
    'details',
    { open: first === '' || Object.keys(edit).length > 0 },
    el('summary', { textContent: t.change }),
    field(t.name, name),
    field(isGacha ? t.priceEach : t.price, price),
  );
  const node = productCard(product, big, note(first === '' ? t.emptyPrice : t.suggested), change);
  const title = node.querySelector('b');
  const update = () => {
    if (title) title.textContent = name.value;
    big.replaceChildren(
      price.value === ''
        ? el('p', { className: 'sale-empty', textContent: t.enterPrice })
        : priceOf(shown()),
    );
  };
  node.addEventListener('input', update);
  update();
  return {
    node,
    read,
    edits: () => ({
      ...(name.value === product.name ? {} : { name: name.value }),
      ...(price.value === first ? {} : { price: price.value }),
    }),
    isFilled: () => price.value !== '',
  };
}

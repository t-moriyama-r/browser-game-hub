import {
  SDK_PATH,
  type GameSitesResult,
  type OwnedGameView,
  type PayoutView,
  type ProductView,
  type SellerView,
} from '@game-api/contracts';
import { SDK_GLOBAL } from '@game-api/sdk/service';
import { alertBox, el, note, reasonOf } from '@game-api/window/dom';
import { loginScreens } from '@game-api/window/login';
import { createStage, type WindowConfig } from '@game-api/window/screens';
import { api, ApiError } from './api.ts';
import { bankForm } from './bank-form.ts';
import { productForm } from './product-form.ts';
import { text } from './text.ts';
import { button, codeBlock, copyButton, field, input, linkTo, onSubmit, page } from './ui.ts';

/**
 * 開発者の管理画面。どの画面かは住所の # の後ろで決まるので、読み込み直しても同じ画面が出る。
 * #/、#/new、#/selling、#/(ゲーム)、#/(ゲーム)/site、#/(ゲーム)/add、#/(ゲーム)/edit/(商品)、#/(ゲーム)/code/(商品)
 */
export function startConsole(root: HTMLElement, config: WindowConfig): void {
  const { serviceName } = config;
  let turn = 0;

  const go = (hash: string) => {
    if (window.location.hash === hash) void show();
    else window.location.hash = hash;
  };

  async function show(): Promise<void> {
    turn += 1;
    const mine = turn;
    let content: HTMLElement;
    try {
      content = await route(window.location.hash.slice(2).split('/').map(decodeURIComponent));
    } catch (error) {
      if (error instanceof ApiError && error.code === 'unauthorized') return logIn();
      const reason = reasonOf(error, text);
      content = page(text.failed, linkTo(text.games.title, '#/'), note(reason));
    }
    // 待つ間に別の画面へ移っていたら、古い画面で上書きしない。
    if (mine === turn) root.replaceChildren(content);
  }

  async function logIn(): Promise<void> {
    const { signIn } = loginScreens(createStage(root), config, text);
    while (!(await signIn({ game: { name: serviceName } })));
    await show();
  }

  async function route([first = '', view = '', key = '']: string[]): Promise<HTMLElement> {
    let developer;
    try {
      developer = await api.developer();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'forbidden') return registerPage();
      throw error;
    }
    if (first === 'selling') return frame(null, sellingPage(developer.seller, await api.payouts()));
    const games = await api.games();
    if (first === 'new' || (first === '' && games.length === 0)) {
      return frame(null, sitePage(null, developer.seller));
    }
    if (first === '') return frame(null, gamesPage(games));
    const game = games.find(({ id }) => id === first);
    if (!game) throw new Error(text.games.missing);
    if (view === 'site') return frame(game, sitePage(game, developer.seller));

    const products = await api.products(game.id);
    const product = products.find(({ id }) => id === key);
    if (view === 'code' && product) return frame(game, await codePage(game, product));
    if (view === 'add' || (view === 'edit' && product)) {
      const form = productForm({
        ...{ current: product, taken: products.map(({ id }) => id), serviceName },
        minimumAmount: developer.minimumAmount,
        save: async (id, saved) => {
          await api.saveProduct(game.id, id, saved);
          go(`#/${game.id}/code/${id}`);
        },
        stop: async (id) => {
          await api.stopProduct(game.id, id);
          go(`#/${game.id}`);
        },
        cancel: () => go(`#/${game.id}`),
      });
      return frame(game, form);
    }
    return frame(game, productsPage(game, products));
  }

  /** 左のメニューと中身。 */
  function frame(game: OwnedGameView | null, content: HTMLElement): HTMLElement {
    const item = (label: string, hash: string) => {
      const link = linkTo(label, hash, 'menu');
      if (window.location.hash === hash) link.ariaCurrent = 'page';
      return link;
    };
    return el(
      'div',
      { className: 'frame' },
      el(
        'nav',
        { ariaLabel: text.menu },
        el('b', { textContent: game?.name ?? serviceName }),
        game && item(text.products.title, `#/${game.id}`),
        game && item(text.site.title, `#/${game.id}/site`),
        item(text.games.title, '#/'),
        item(text.selling.title, '#/selling'),
        button(text.logout, () => void api.logout().then(() => go('#/'))),
      ),
      content,
    );
  }

  /** 本物のお金で売るための準備と、これまでの振込。 */
  function sellingPage(seller: SellerView, payouts: PayoutView[]): HTMLElement {
    const t = text.selling;
    const { title, detail, action } = t.states[seller.status];
    const form = el(
      'form',
      { className: `status ${seller.status === 'ready' ? 'good' : 'bad'}` },
      el('b', { textContent: title }),
      el('span', { textContent: detail }),
      seller.monthlySalesLimit === null
        ? null
        : el('span', { textContent: t.limit(text.money(seller.monthlySalesLimit, 'JPY')) }),
      alertBox(),
      action ? button(action) : null,
    );
    form.onsubmit = (event) => {
      event.preventDefault();
      void onSubmit(form, async () => {
        const { action: next } = await api.startSelling('JP');
        if (next.type === 'none') return show();
        const bank = await bankForm(next, {
          // 知らせが届くのを待たずに、いまの状態を聞き直す。
          onExit: () => void api.startSelling('JP').then(show, show),
          failed: t.formFailed,
          restart: async () => {
            const again = await api.startSelling('JP');
            if (again.action.type !== 'stripe') throw new Error(t.formFailed);
            return again.action.clientSecret;
          },
        });
        form.replaceWith(bank);
      });
    };
    return page(
      t.title,
      null,
      form,
      el('h2', { textContent: t.payouts }),
      note(t.payoutsNote),
      payouts.length === 0
        ? note(t.none)
        : table(
            t.columns,
            payouts.map((payout) => [
              dateTime(payout.paidAt ?? payout.createdAt),
              text.money(payout.gross, payout.currency),
              text.money(payout.amount, payout.currency),
              t.payoutStates[payout.status],
            ]),
          ),
    );
  }

  function registerPage(): HTMLElement {
    const t = text.register;
    const name = input('name', { required: true, maxLength: 100 });
    const form = el(
      'form',
      { className: 'form narrow' },
      note(t.lead),
      field(t.name, name, t.nameHint),
      alertBox(),
      button(t.submit),
    );
    form.onsubmit = (event) => {
      event.preventDefault();
      void onSubmit(form, async () => {
        await api.register(name.value);
        go('#/');
      });
    };
    return frame(null, page(t.title, null, form));
  }

  function gamesPage(games: OwnedGameView[]): HTMLElement {
    const t = text.games;
    return page(
      t.title,
      linkTo(t.add, '#/new', 'button primary'),
      table(
        t.columns,
        games.map((game) => [
          linkTo(game.name, `#/${game.id}`, 'link'),
          game.sites.map(({ origin }) => origin).join(text.separator) || t.noSite,
          game.testedAt ? t.tested : t.untested,
        ]),
      ),
    );
  }

  /** ゲームの登録と、登録したあとのサイトの確認。 */
  function sitePage(
    game: OwnedGameView | null,
    seller: SellerView,
    problems: GameSitesResult['problems'] = [],
  ): HTMLElement {
    const t = text.site;
    const name = input('name', { required: true, maxLength: 100, value: game?.name ?? '' });
    name.disabled = game !== null;
    const url = input('url', { type: 'url', value: game?.sites[0]?.url ?? '' });
    url.placeholder = 'https://';
    const terms = input('terms', { type: 'checkbox' });
    const form = el(
      'form',
      { className: 'form' },
      el('div', { className: 'pair' }, field(t.name, name), field(t.url, url, t.urlHint)),
      game ? codeBlock(t.snippet, snippet(game.id)) : note(t.snippetLater),
      el('label', { className: 'check' }, terms, t.terms),
      alertBox(),
      el('div', { className: 'actions' }, button(game ? t.check : t.save)),
    );
    const refresh = () => (terms.required = url.value !== '');
    form.oninput = refresh;
    refresh();
    form.onsubmit = (event) => {
      event.preventDefault();
      void onSubmit(form, async () => {
        if (!game) {
          const address = url.value ? { url: url.value } : {};
          const created = await api.createGame({ name: name.value, ...address });
          return go(`#/${created.id}/add`);
        }
        const others = game.sites.slice(1).map((site) => site.url);
        const saved = await api.saveSites(game.id, url.value ? [url.value, ...others] : others);
        root.replaceChildren(frame(game, sitePage({ ...game, ...saved }, seller, saved.problems)));
      });
    };
    return page(
      game ? t.title : t.addTitle,
      null,
      el('div', { className: 'columns' }, form, game && siteStatus(game, seller, problems)),
    );
  }

  function siteStatus(
    { sites }: OwnedGameView,
    seller: SellerView,
    problems: GameSitesResult['problems'],
  ): HTMLElement {
    const t = text.site;
    const line = (good: boolean, title: string, detail: string) =>
      el(
        'li',
        { className: good ? 'good' : 'bad' },
        el('b', { textContent: title }),
        el('span', { textContent: detail }),
      );
    return el(
      'aside',
      { className: 'status', ariaLive: 'polite' },
      el('h2', { textContent: t.result }),
      el(
        'ul',
        {},
        ...(sites.length === 0 ? [line(false, t.noSite, t.noSiteDetail)] : []),
        ...sites.map(({ origin, verified }) =>
          verified
            ? line(true, t.verified, t.verifiedDetail(origin))
            : line(
                false,
                t.waiting,
                problems.find((p) => p.origin === origin)?.message ?? t.waitingDetail,
              ),
        ),
        sites.length > 0 && seller.status !== 'ready'
          ? line(false, t.notSelling, t.notSellingDetail)
          : null,
      ),
    );
  }

  function productsPage(game: OwnedGameView, products: ProductView[]): HTMLElement {
    const t = text.products;
    return page(
      t.title,
      linkTo(t.add, `#/${game.id}/add`, 'button primary'),
      products.length === 0
        ? note(t.none)
        : table(
            t.columns,
            products.map((product) => [
              linkTo(product.name, `#/${game.id}/edit/${product.id}`, 'link'),
              product.kind === 'gacha' ? t.gacha : t.grant,
              priceLabel(product),
              el('code', { textContent: product.id }),
              linkTo(t.code, `#/${game.id}/code/${product.id}`, 'link'),
            ]),
          ),
    );
  }

  async function codePage(game: OwnedGameView, product: ProductView): Promise<HTMLElement> {
    const t = text.code;
    const guide = await api.guide(game.id);
    const state = game.testedAt
      ? { className: 'good', title: t.done, detail: t.doneDetail(dateTime(game.testedAt)) }
      : { className: 'bad', title: t.waiting, detail: t.waitingDetail };
    return page(
      t.title(product),
      linkTo(text.products.edit, `#/${game.id}/edit/${product.id}`),
      el(
        'section',
        { className: 'code ai' },
        el(
          'header',
          { className: 'between' },
          el('h2', { textContent: t.forAi }),
          copyButton(t.forAiCopy, guide, true),
        ),
        el('p', { textContent: t.forAiNote }),
        el('pre', { textContent: guide }),
      ),
      el('h2', { textContent: t.byHand }),
      codeBlock(t.first, snippet(game.id)),
      codeBlock(t.second, callOf(product)),
      el(
        'section',
        { className: `status ${state.className}` },
        el('b', { textContent: state.title }),
        el('span', { textContent: state.detail }),
        button(t.reload, () => void show()),
      ),
    );
  }

  window.addEventListener('hashchange', () => void show());
  void show();
}

const snippet = (gameId: string) =>
  `<script src="${window.location.origin}${SDK_PATH}" data-game="${gameId}"></script>`;

const callOf = (product: ProductView) =>
  product.kind === 'gacha'
    ? `const got = await ${SDK_GLOBAL}.gacha('${product.id}');\n// ${text.code.gachaResult}`
    : `if (await ${SDK_GLOBAL}.buy('${product.id}')) {\n  // ${text.code.grantResult}\n}`;

function priceLabel(product: ProductView): string {
  if (product.kind === 'grant') return text.money(product.price, product.currency);
  return product.options
    .map((o) => `${text.purchase.times(o.draws)} ${text.money(o.price, product.currency)}`)
    .join(text.separator);
}

const dateTime = (iso: string) =>
  new Date(iso).toLocaleString('ja-JP', { dateStyle: 'medium', timeStyle: 'short' });

const table = (columns: string[], rows: (Node | string)[][]) =>
  el(
    'table',
    {},
    el(
      'thead',
      {},
      el('tr', {}, ...columns.map((textContent) => el('th', { scope: 'col', textContent }))),
    ),
    el(
      'tbody',
      {},
      ...rows.map((cells) => el('tr', {}, ...cells.map((cell) => el('td', {}, cell)))),
    ),
  );

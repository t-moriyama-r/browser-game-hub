import {
  SDK_PATH,
  type DeveloperView,
  type GameSitesResult,
  type OwnedGameView,
  type PayoutView,
  type ProductView,
  type OwnProductView,
  type SalesView,
  type SellerView,
  type GameGuideView,
} from '@game-api/contracts';
import { TITLE_LENGTH } from '@game-api/contracts/names';
import { SDK_GLOBAL } from '@game-api/sdk/service';
import { alertBox, attempt, el, note, reasonOf } from '@game-api/window/dom';
import { loginScreens } from '@game-api/window/login';
import { createStage, type WindowConfig } from '@game-api/window/screens';
import { api } from './api.ts';
import { ApiError } from './call.ts';
import { logoutButton } from './logout.ts';
import { checkNotice } from './check-notice.ts';
import { bankForm } from './bank-form.ts';
import { bankSection } from './bank-section.ts';
import { handOver, requestOf } from './hand-over.ts';
import { productForm } from './product-form.ts';
import { salePage } from './sale.ts';
import { lockSection } from './lock-section.ts';
import { text } from './text.ts';
import {
  button,
  codeBlock,
  copyButton,
  field,
  fixed,
  input,
  linkTo,
  onSubmit,
  page,
  clock,
  dateTime,
  table,
} from './ui.ts';

/**
 * 開発者の管理画面。どの画面かは住所の # の後ろで決まるので、読み込み直しても同じ画面が出る。
 * #/、#/new、#/selling、#/(ゲーム)、#/(ゲーム)/site、#/(ゲーム)/add、#/(ゲーム)/edit/(商品)、#/(ゲーム)/code/(商品)、
 * #/(ゲーム)/sell?k=(合い鍵)&site=(公開したアドレス)
 */
/** 確認が終わったかを見に行く間隔。 */
const FOLLOW_MS = 3_000;

export function startConsole(root: HTMLElement, config: WindowConfig): void {
  const serviceName = config.serviceName.ja;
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
      const [path = ''] = window.location.hash.slice(2).split('?', 1);
      const query = new URLSearchParams(window.location.hash.slice(2 + path.length));
      content = await route(path.split('/').map(decodeURIComponent), query);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'unauthorized') return logIn();
      const reason = reasonOf(error, text);
      content = page(text.failed, linkTo(text.games.title, '#/'), note(reason));
    }
    // 待つ間に別の画面へ移っていたら、古い画面で上書きしない。
    if (mine === turn) root.replaceChildren(content);
  }

  async function logIn(): Promise<void> {
    const { signIn } = loginScreens(createStage(root), config, text, { cancel: false });
    while (!(await signIn({ game: { name: serviceName } })));
    await show();
  }

  async function route(
    [first = '', view = '', key = '']: string[],
    query: URLSearchParams,
  ): Promise<HTMLElement> {
    let developer;
    try {
      developer = await api.developer();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'forbidden') return registerPage();
      throw error;
    }
    if (first === 'selling') {
      const [sales, payouts, all] = await Promise.all([api.sales(), api.payouts(), api.games()]);
      return frame(null, sellingPage(developer, all, sales, payouts));
    }
    const games = await api.games();
    if (first === 'new' || (first === '' && games.length === 0)) {
      return frame(null, sitePage(null, developer.seller));
    }
    if (first === '') return frame(null, gamesPage(games, developer.seller));
    const game = games.find(({ id }) => id === first);
    if (!game) throw new Error(text.games.missing);
    /** 販売が止まっていることは、そのゲームのどの画面でも、いちばん上に出す。 */
    const framed = (content: HTMLElement) => {
      if (game.salesStopped) {
        content.querySelector('header')?.after(stoppedNotice([game], developer.contact));
      }
      if (developer.seller.closed) {
        const { title, elsewhere } = text.selling.closed;
        content
          .querySelector('header')
          ?.after(
            el(
              'section',
              { className: 'status bad notice' },
              el('b', { textContent: title }),
              el('span', { textContent: elsewhere }),
            ),
          );
      }
      return frame(game, content);
    };
    if (view === 'site') return framed(sitePage(game, developer.seller));
    if (view === 'sell') {
      const link = { key: query.get('k'), site: query.get('site') };
      const read = () => api.previewSale(game.id, link);
      const [sale, guide] = await Promise.all([read(), api.guide(game.id)]);
      const mine = turn;
      const isHalted = developer.seller.closed || game.salesStopped !== null;
      return framed(
        salePage({
          ...{ view: sale, read, minimumAmount: developer.minimumAmount },
          request: isHalted ? guide.text.ja : requestOf(guide),
          listing: `#/${game.id}`,
          start: (shown) => api.startSale(game.id, { ...link, ...shown }),
          // 返事を待つ間に別の画面へ移っていたら、引き戻さない。先に一覧へ移っていたら、出し直す。
          onStarted: () => {
            const listing = `#/${game.id}`;
            if (mine === turn || window.location.hash === listing) go(listing);
          },
        }),
      );
    }

    const { products, items } = await api.catalog(game.id);
    const product = products.find(({ id }) => id === key);
    if (view === 'code' && product) return framed(await codePage(game, product, developer.seller));
    if (view === 'add' || (view === 'edit' && product)) {
      const form = productForm({
        ...{ current: product, taken: products.map(({ id }) => id), serviceName },
        items,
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
      return framed(form);
    }
    // 止めた商品だけのゲームでは、渡す説明より先に、売り直してもらう。
    const hasGuide = products.length === 0 || products.some(({ active }) => active);
    // 説明を読めなくても、商品の一覧は使えるようにする。
    const guide = hasGuide
      ? await api.guide(game.id).catch((error: unknown) => {
          if (error instanceof ApiError && error.code === 'unauthorized') throw error;
          return null;
        })
      : null;
    void follow(game.id, products, turn);
    return framed(productsPage(game, products, guide, developer.seller));
  }

  /** 確かめている間は、終わったら画面に出るように、ときどき見に行く。書きかけの欄があるときは触らない。 */
  async function follow(gameId: string, shown: OwnProductView[], mine: number): Promise<void> {
    const before = JSON.stringify(shown);
    let latest = shown;
    while (latest.some(({ check }) => check?.pending)) {
      await new Promise((resolve) => setTimeout(resolve, FOLLOW_MS));
      if (mine !== turn) return;
      latest = await api.catalog(gameId).then(
        ({ products }) => products,
        () => latest,
      );
      if (mine !== turn) return;
      if (JSON.stringify(latest) !== before && !root.querySelector('form')) return show();
    }
  }

  /** 左のメニューと中身。 */
  function frame(
    game: OwnedGameView | null,
    content: HTMLElement,
    { registered = true } = {},
  ): HTMLElement {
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
        game && el('hr'),
        registered && item(text.games.list, '#/'),
        registered && item(text.selling.title, '#/selling'),
        logoutButton(text, () => go('#/')),
      ),
      content,
    );
  }

  /** 本物のお金で売るための準備と、これまでの振込。 */
  function sellingPage(
    { seller, bank, contact }: DeveloperView,
    games: OwnedGameView[],
    sales: SalesView,
    payouts: PayoutView[],
  ): HTMLElement {
    const t = text.selling;
    const stopped = games.filter(({ salesStopped }) => salesStopped);
    const yen = (amount: number) => text.money(amount, 'JPY');
    const { title, detail, action } = seller.closed
      ? t.closed
      : seller.status === 'ready' && stopped.length > 0
        ? t.others
        : t.states[seller.status];
    // お金の条件は、登録する前に見せる。
    const { cost } = sales.closing;
    const rules = [
      t.shareRule(100 - sales.servicePercent),
      t.minimumRule(yen(sales.minimumPayout)),
      t.closingRule(yen(cost.fixed), cost.percent),
      t.refundRule(sales.refundFeePercent),
    ];
    const form = el(
      'form',
      { className: `status ${seller.status === 'ready' && !seller.closed ? 'good' : 'bad'}` },
      el('b', { textContent: title }),
      el('span', { textContent: detail }),
      seller.closed && restOf(sales),
      action && !seller.closed && el('span', { textContent: t.needed }),
      action &&
        !seller.closed &&
        el('ul', { className: 'rules' }, ...rules.map((rule) => el('li', {}, rule))),
      seller.monthlySalesLimit === null || seller.closed
        ? null
        : el('span', {
            textContent: `${t.limit(yen(seller.monthlySalesLimit))}。${
              seller.limitRises ? t.limitRises(yen(sales.minimumPayout)) : t.limitStays(contact)
            }`,
          }),
      alertBox(),
      action ? button(action) : null,
    );
    onSubmit(form, async () => {
      if (seller.closed) {
        await api.setClosed(false);
        return show();
      }
      const { action: next } = await api.startSelling('JP');
      if (next.type === 'none') return show();
      const entry = await bankForm(next, {
        // 知らせが届くのを待たずに、いまの状態を聞き直す。
        onExit: () => void api.startSelling('JP').then(show, show),
        failed: t.formFailed,
        restart: async () => {
          const again = await api.startSelling('JP');
          if (again.action.type !== 'stripe') throw new Error(t.formFailed);
          return again.action.clientSecret;
        },
      });
      form.replaceWith(entry);
    });
    return page(
      t.title,
      null,
      stopped.length > 0 ? stoppedNotice(stopped, contact) : null,
      // 売れるゲームが1つもないのに「販売できます」とは出さない。
      seller.status === 'ready' &&
        !seller.closed &&
        stopped.length === games.length &&
        games.length > 0
        ? null
        : form,
      el('h2', { textContent: t.month }),
      el(
        'ul',
        { className: 'figures' },
        figure(t.total, sales.total),
        figure(t.share, sales.share),
        sales.remaining === null ? null : figure(t.remaining, sales.remaining),
        figure(t.unpaid, sales.unpaid),
      ),
      sales.refundFees > 0 ? note(t.refundFees(yen(sales.refundFees))) : null,
      sales.refundFees < 0 ? note(t.feesBack(yen(-sales.refundFees))) : null,
      sales.held > 0 ? note(t.held(yen(sales.held))) : null,
      sales.unpaid < 0 ? note(t.owed) : null,
      !seller.closed && sales.unpaid > 0 && sales.unpaid < sales.minimumPayout
        ? note(t.carried(yen(sales.minimumPayout - sales.unpaid)))
        : null,
      sales.products.length === 0
        ? note(t.nothingSold)
        : table(
            t.soldColumns,
            sales.products.map((sold) => [
              sold.name,
              sold.gameName,
              t.times(sold.count),
              fixed(text.money(sold.total, 'JPY')),
            ]),
          ),
      el('h2', { textContent: t.payouts }),
      action && !seller.closed
        ? null
        : el('ul', { className: 'rules' }, ...rules.map((rule) => el('li', {}, rule))),
      payouts.length === 0
        ? note(t.none)
        : table(
            t.columns,
            payouts.map((payout) => [
              ...[
                dateTime(payout.paidAt ?? payout.createdAt),
                text.money(payout.gross, payout.currency),
              ].map(fixed),
              payout.fee > 0 || payout.refundFees !== 0
                ? t.withFees(yen(payout.amount), [
                    ...(payout.fee > 0 ? [t.payoutFee(yen(payout.fee))] : []),
                    ...(payout.refundFees > 0 ? [t.returnFee(yen(payout.refundFees))] : []),
                    ...(payout.refundFees < 0 ? [t.returnFeeBack(yen(-payout.refundFees))] : []),
                  ])
                : fixed(yen(payout.amount)),
              t.payoutStates[payout.status],
            ]),
          ),
      bank.registered ? bankSection({ bank, contact }, show) : null,
      seller.status === 'none' || seller.closed ? null : closingForm(sales),
    );
  }

  /** いま販売をやめると、残りがどうなるか。振り込まれないときは、見落とさないように目立たせる。 */
  function restOf({ unpaid, closing: { amount, date } }: SalesView): HTMLElement {
    const t = text.selling.closing;
    const yen = (value: number) => text.money(value, 'JPY');
    if (unpaid <= 0) return note(t.nothing);
    if (amount === 0)
      return el('p', { className: 'caution', textContent: t.tooSmall(yen(unpaid)) });
    const day = text.day(date);
    return note(
      amount === unpaid ? t.whole(yen(unpaid), day) : t.reduced(yen(unpaid), yen(amount), day),
    );
  }

  /** 販売をやめる。残りがいくら振り込まれるかを見せ、2回押してもらう。 */
  function closingForm(sales: SalesView): HTMLElement {
    const t = text.selling.closing;
    const lost = sales.unpaid > 0 && sales.closing.amount === 0;
    const section = el(
      'section',
      { className: 'closing' },
      el('h2', { textContent: t.title }),
      note(t.detail),
      restOf(sales),
      alertBox(),
    );
    const stop = button(t.submit, () => {
      if (!stop.dataset.asked) {
        stop.dataset.asked = 'yes';
        stop.textContent = lost ? t.confirmLost(text.money(sales.unpaid, 'JPY')) : t.confirm;
        return;
      }
      void attempt(
        section,
        async () => {
          await api.setClosed(true);
          await show();
        },
        text,
      );
    });
    section.append(stop);
    return section;
  }

  function registerPage(): HTMLElement {
    const t = text.register;
    const name = input('name', { required: true, maxLength: 100 });
    const form = el(
      'form',
      { className: 'form narrow' },
      note(t.lead),
      field(t.name, name, t.nameHint),
      note(
        el('a', {
          ...{ href: config.links.terms, target: '_blank', rel: 'noopener' },
          textContent: t.terms,
        }),
        t.agree,
      ),
      alertBox(),
      button(t.submit),
    );
    onSubmit(form, async () => {
      await api.register(name.value);
      go('#/');
    });
    return frame(null, page(t.title, null, form), { registered: false });
  }

  function gamesPage(games: OwnedGameView[], seller: SellerView): HTMLElement {
    const t = text.games;
    return page(
      t.title,
      linkTo(t.add, '#/new', 'button primary'),
      table(
        t.columns,
        games.map((game) => [
          linkTo(game.name, `#/${game.id}`, 'link'),
          game.sites.map(({ origin }) => origin).join(text.separator) || t.noSite,
          game.testedAt ? t.tested : game.isConfirmed ? t.confirmed : t.untested,
          seller.closed ? t.closed : game.salesStopped ? t.stopped : t.sales[seller.status],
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
    const name = input('name', {
      required: true,
      maxLength: TITLE_LENGTH,
      value: game?.name ?? '',
    });
    name.disabled = game !== null;
    const url = input('url', { type: 'url', value: game?.sites[0]?.url ?? '' });
    url.placeholder = 'https://';
    const terms = input('terms', { type: 'checkbox', checked: url.value !== '' });
    const agree = el('label', { className: 'check' }, terms, t.terms);
    // 確かめ済みの住所のままなら、もう一度は聞かない。
    let agreedUrl = url.value;
    const form = el(
      'form',
      { className: 'form' },
      el('div', { className: 'pair' }, field(t.name, name), field(t.url, url, t.urlHint)),
      agree,
      alertBox(),
      el('div', { className: 'actions' }, button(game ? t.check : t.save)),
    );
    const refresh = () => {
      if (terms.checked && url.value !== agreedUrl) {
        if (agreedUrl !== '') terms.checked = false;
        agreedUrl = url.value;
      }
      terms.required = url.value !== '';
      agree.hidden = url.value === '';
    };
    form.oninput = refresh;
    refresh();
    onSubmit(form, async () => {
      if (!game) {
        const address = url.value ? { url: url.value } : {};
        const created = await api.createGame({ name: name.value, ...address });
        return go(`#/${created.id}`);
      }
      const others = game.sites.slice(1).map((site) => site.url);
      const saved = await api.saveSites(game.id, url.value ? [url.value, ...others] : others);
      root.replaceChildren(frame(game, sitePage({ ...game, ...saved }, seller, saved.problems)));
    });
    return page(
      game ? t.title : t.addTitle,
      null,
      el('div', { className: 'columns' }, form, game && siteStatus(game, seller, problems)),
      game && codeBlock(t.snippet, snippet(game.id)),
    );
  }

  function siteStatus(
    { sites, shared }: OwnedGameView,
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
        ...sites.map(({ origin, verified }) => {
          if (verified) return line(true, t.verified, t.verifiedDetail(origin));
          const problem = problems.find((p) => p.origin === origin)?.message;
          const item = line(false, t.waiting, problem ?? t.waitingDetail);
          // 直すのは AI なので、そのまま渡せるようにする。
          if (problem) item.append(copyButton(t.copyProblem, problem));
          return item;
        }),
        ...shared.map((origin) => line(false, t.shared, t.sharedDetail(origin))),
        sites.length > 0 && seller.status !== 'ready' && !seller.closed
          ? line(false, t.notSelling, t.notSellingDetail)
          : null,
      ),
    );
  }

  function productsPage(
    game: OwnedGameView,
    products: OwnProductView[],
    guide: GameGuideView | null,
    seller: SellerView,
  ): HTMLElement {
    const t = text.products;
    const halted = seller.closed || game.salesStopped !== null;
    const stateOf = ({ active, check }: OwnProductView) => {
      if (!active) return t.stopped;
      if (halted) return t.gameStopped;
      if (!check) return t.selling;
      if (check.state === 'passed' && seller.status !== 'ready') return text.check.ready;
      if (check.state === 'waiting' && check.startsAt) {
        const isLater = Date.parse(check.startsAt) > Date.now();
        return isLater ? text.check.startsAt(clock(check.startsAt)) : text.check.queued;
      }
      return text.check.states[check.state];
    };
    const isNew = products.length === 0;
    const isStopped = !isNew && !products.some(({ active }) => active);
    const handed = () => {
      // 販売をやめている間は、お試しが動かない。再開のしかたは、いちばん上に出ている。
      if (isNew && seller.closed) return null;
      if (!guide) return note(isStopped ? t.allStopped : t.noGuide);
      if (isNew) return handOverFor(game, guide, seller, isNew);
      const copy = copyButton(text.handOver.copy, halted ? guide.text.ja : requestOf(guide));
      copy.ariaLabel = t.copyGuide;
      return el('div', { className: 'between status' }, el('span', { textContent: t.guide }), copy);
    };
    const checked = products.filter(({ active, check }) => active && check);
    const row = (product: OwnProductView) => [
      product.name,
      product.kind === 'gacha' ? t.gacha : t.grant,
      priceLabel(product),
      stateOf(product),
      el(
        'div',
        { className: 'actions' },
        ...(product.active
          ? [
              linkTo(t.edit, `#/${game.id}/edit/${product.id}`),
              linkTo(t.code, `#/${game.id}/code/${product.id}`),
            ]
          : [button(t.resume, () => void resume(product.id))]),
      ),
    ];
    const alert = alertBox();
    const content = page(
      t.title,
      // 売るものがまだなければ、AI に任せるほうを大きく見せる。
      isNew
        ? linkTo(t.addByHand, `#/${game.id}/add`, 'button')
        : linkTo(t.add, `#/${game.id}/add`, 'button primary'),
      handed(),
      alert,
      checked.some(({ check }) => check?.state === 'untested') ? note(text.check.lead) : null,
      ...checked.map((product) => checkNotice(game.id, product, checked, show)),
      products.length === 0 ? null : table(t.columns, products.map(row)),
    );
    const resume = (id: string) =>
      attempt(
        content,
        async () => {
          await api.resumeProduct(game.id, id);
          await show();
        },
        text,
      );
    return content;
  }

  /** AI に貼る2行をコピーする所。 */
  function handOverFor(
    game: OwnedGameView,
    guide: GameGuideView,
    seller: SellerView,
    isNew: boolean,
  ): HTMLElement {
    const mine = turn;
    return handOver({
      ...{ guide, isNew, isStopped: seller.closed || game.salesStopped !== null },
      read: () => api.guide(game.id),
      renew: () => api.renewGuide(game.id),
      // 作り直している間に移った画面には、前の URL が残ることがある。書きかけの欄があるときは触らない。
      onSettled: () => {
        if (mine !== turn && !root.querySelector('form')) void show();
      },
    });
  }

  async function codePage(
    game: OwnedGameView,
    product: ProductView,
    seller: SellerView,
  ): Promise<HTMLElement> {
    const t = text.code;
    const guide = await api.guide(game.id);
    const state = game.testedAt
      ? { className: 'good', title: t.done, detail: t.doneDetail(dateTime(game.testedAt)) }
      : game.isConfirmed
        ? { className: 'good', title: t.confirmed, detail: t.confirmedDetail }
        : { className: 'bad', title: t.waiting, detail: t.waitingDetail };
    return page(
      t.title(product),
      linkTo(text.products.edit, `#/${game.id}/edit/${product.id}`),
      handOverFor(game, guide, seller, false),
      el('h2', { textContent: t.byHand }),
      codeBlock(t.first, snippet(game.id)),
      codeBlock(t.second, callOf(product)),
      lockSection(game.id, product),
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

/** 販売が止まったゲームと、そのわけ、次にすること。 */
const stoppedNotice = (games: OwnedGameView[], contact: string) => {
  const t = text.stopped;
  return el(
    'section',
    { className: 'status bad notice' },
    el('b', { textContent: t.title }),
    ...games.map(({ name, salesStopped }) =>
      el('span', { textContent: `「${name}」: ${t.causes[salesStopped ?? 'operator']}` }),
    ),
    el('span', { textContent: t.detail }),
    el('span', { textContent: t.contact(contact) }),
  );
};

const figure = (label: string, amount: number) =>
  el(
    'li',
    {},
    el('small', { textContent: label }),
    el('b', { textContent: text.money(amount, 'JPY') }),
  );

function priceLabel(product: ProductView): string {
  if (product.kind === 'grant') return text.money(product.price, product.currency);
  return product.options
    .map((o) => `${text.purchase.times(o.draws)} ${text.money(o.price, product.currency)}`)
    .join(text.separator);
}

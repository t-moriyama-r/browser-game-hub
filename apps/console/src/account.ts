import {
  REPORT_SYMPTOMS,
  SIGN_IN_NAMES,
  cameBackCookie,
  readCameBack,
  type CameBack,
  type ConnectionView,
  type HistoryItem,
  type HistoryView,
  type MeView,
  type RecheckKind,
  type ReportInput,
  type SavedCardView,
  type ReportSymptom,
  type SignInProvider,
} from '@game-api/contracts';
import { alertBox, attempt, el, note, reasonOf } from '@game-api/window/dom';
import { languagePicker, nameOf } from '@game-api/window/language';
import { loginScreens } from '@game-api/window/login';
import { createStage, type WindowConfig } from '@game-api/window/screens';
import {
  cardSection,
  forgetLinks,
  gamesSection,
  leavingSection,
  linkedList,
  signInSection,
  type AccountActions,
} from './account-actions.ts';
import { ApiError, call } from './call.ts';
import { text, useLanguage } from './account-text.ts';
import { logoutButton } from './logout.ts';
import { button, field, fixed, input } from './ui.ts';

const api = {
  me: () => call<MeView>('GET', '/app/me'),
  history: (before?: string | null) =>
    call<HistoryView>('GET', `/app/orders${before ? `?before=${before}` : ''}`),
  report: (orderId: string, input: ReportInput) =>
    call('POST', `/app/orders/${orderId}/report`, input),
  reportAgain: (orderId: string) => call('POST', `/app/orders/${orderId}/report/again`),
  games: async () =>
    (await call<{ connections: ConnectionView[] }>('GET', '/app/connections')).connections,
  disconnect: (gameId: string) => call('DELETE', `/app/connections/${gameId}`),
  signOutEverywhere: () => call('POST', '/app/me/sign-out-everywhere'),
  // 画面を出したあとで読むので、ほかの操作を待たせる知らせは出さない。
  card: () => call<SavedCardView>('GET', '/app/me/card', undefined, { isQuiet: true }),
  removeCard: () => call('DELETE', '/app/me/card'),
  sendCode: (kind: Exclude<RecheckKind, 'card'>) =>
    call('POST', `/app/me/${kind === 'leaving' ? 'leave' : 'unlink'}/code`),
  unlink: (link: string, code: string) => call('POST', '/app/me/unlink', { link, code }),
  sendChange: (email: string) => call('POST', '/app/me/email/code', { email }),
  changeEmail: (codes: { code: string; newCode: string }) => call('POST', '/app/me/email', codes),
  startLeaving: (provider: SignInProvider) =>
    call<{ url: string }>('POST', '/app/me/leave/sso', { provider }),
  revokeLine: () => call<{ url: string }>('POST', '/auth/revoke/line'),
  leave: (code: string) => call('POST', '/app/me/leave', { code }),
};

/** 確かめている間に見に行く間隔。長くかかるものは、まばらにする。 */
const SOON_MS = 3_000;
const LATER_MS = 30_000;
const SOON_TIMES = 40;
const isSoon = ({ report }: HistoryItem) => report === 'checking';
/** 人が決めるか、1日に1回の返金を待っている。いつかは変わるので、まばらに見に行く。 */
const isOpen = ({ report }: HistoryItem) =>
  ['checking', 'person', 'refunding', 'refund_late'].includes(report ?? '');

/** 買った人のマイページ。購入履歴、「使えないとき」の知らせ、つないだゲームと持ち物、退会。 */
export function startAccount(root: HTMLElement, config: WindowConfig): void {
  const t = text.account;
  const stage = createStage(root);
  let isLoggingIn = false;
  root.before(
    languagePicker((lang) => {
      useLanguage(lang);
      root.ownerDocument.title = text.login.title({ name: nameOf(config.serviceName) });
      if (isLoggingIn) stage.redraw();
      else void show();
    }),
  );
  let turn = 0;
  let updateItems: (games: ConnectionView[]) => void = () => undefined;
  /** いま出している注文と、それを取ってきたときの続きの印。 */
  const shown = new Map<string, { order: HistoryItem; row: HTMLElement; before: string | null }>();

  /** message は、画面を作り直したあとに出す、済んだことの知らせ。left は、そのとき連携を外したゲーム。more は、その下に続けるもの。 */
  async function show(
    message?: string,
    left: ConnectionView['game'][] = [],
    /** SSO から戻って、退会できなかったわけ。 */
    refused?: string,
    ...more: (Node | null)[]
  ): Promise<void> {
    const mine = (turn += 1);
    try {
      const [me, history, games] = await Promise.all([api.me(), api.history(), api.games()]);
      if (mine !== turn) return;
      shown.clear();
      root.replaceChildren(accountPage(me, history, games, { message, left, refused, more }));
      void follow(mine);
    } catch (error) {
      if (mine !== turn) return;
      if (error instanceof ApiError && error.code === 'unauthorized') {
        // 別のブラウザに戻ったか、もう退会が済んでいる。
        const why = refused === undefined ? message : t.leaving.signedOut;
        return why === undefined ? logIn() : finish(why, left, ...more);
      }
      const said = refused ?? message;
      root.replaceChildren(
        el(
          'section',
          { className: 'page' },
          said === undefined ? null : note(said),
          ...more,
          note(reasonOf(error, text)),
        ),
      );
    }
  }

  /** 確かめ終わるか返金が済んだら、読み込み直さなくても画面に出す。変わった行だけを替え、開いている欄は閉じない。 */
  async function follow(mine: number): Promise<void> {
    // 返金が済むと、持ち物も減る。取り直せるまで、次の回でも試す。
    let isStale = false;
    for (let times = 0; ; times += 1) {
      const isWaiting = isStale || [...shown.values()].some(({ order }) => isSoon(order));
      const isQuick = times < SOON_TIMES && isWaiting;
      await new Promise((resolve) => setTimeout(resolve, isQuick ? SOON_MS : LATER_MS));
      if (mine !== turn) return;
      if (document.hidden) continue;
      const open = [...shown.values()].filter(({ order }) => isOpen(order));
      for (const before of new Set(open.map((one) => one.before))) {
        const page = await api.history(before).catch(() => null);
        if (mine !== turn) return;
        for (const order of page?.orders ?? []) {
          const now = shown.get(order.id);
          if (!now || JSON.stringify(now.order) === JSON.stringify(order)) continue;
          now.row.replaceWith(orderRow(order, now.before));
          isStale = true;
        }
      }
      if (!isStale) continue;
      const games = await api.games().catch(() => null);
      if (mine !== turn) return;
      if (!games) continue;
      updateItems(games);
      isStale = false;
    }
  }

  async function logIn(): Promise<void> {
    const { signIn } = loginScreens(stage, config, text, { cancel: false });
    isLoggingIn = true;
    // 言葉を替えて作り直したときに、名前も替わるようにする。
    const game = {
      get name() {
        return nameOf(config.serviceName);
      },
    };
    while (!(await signIn({ game })));
    isLoggingIn = false;
    await show();
  }

  /** ログインが切れたあとに出す、済んだことの知らせ。 */
  function finish(
    message: string,
    left: ConnectionView['game'][] = [],
    ...more: (Node | null)[]
  ): void {
    turn += 1;
    root.replaceChildren(
      el(
        'section',
        { className: 'page' },
        el('p', { role: 'status', textContent: message }),
        ...more,
        forgetLinks(left),
        button(t.logIn, () => void show()),
      ),
    );
  }

  const unless = (code: ApiError['code']) => (error: unknown) => {
    if (!(error instanceof ApiError) || error.code !== code) throw error;
    return code;
  };

  /** 返事だけが届かず、押し直したときや、ほかの端末で先に済ませたときも、済んだと分かるようにする。 */
  async function leaveWith(
    work: () => Promise<unknown>,
    message: string,
    left: ConnectionView['game'][] = [],
    ...more: (Node | null)[]
  ): Promise<void> {
    const ended = await work().catch(unless('unauthorized'));
    finish(ended === 'unauthorized' ? t.done.already : message, left, ...more);
  }

  /** 番号で退会した人に、LINE に残った連携の外し方を出す。 */
  function lineSteps(lead: string | null = t.line.stays): HTMLElement {
    const box = el(
      'div',
      {},
      lead === null ? null : el('p', { textContent: lead }),
      alertBox(),
      config.providers.includes('line')
        ? button(t.line.signIn, () => {
            const go = async () => window.location.assign((await api.revokeLine()).url);
            void attempt(box, go, text);
          })
        : null,
      note(t.line.byHand),
    );
    return box;
  }

  const actions: AccountActions = {
    load: async () => {
      const [me, games] = await Promise.all([api.me(), api.games()]);
      return { me, games };
    },
    disconnect: async (game) => {
      // ほかの画面で先に外してあっても、済んだことに変わりはない。
      await api.disconnect(game.id).catch(unless('not_found'));
      await show(t.games.done(game.name), [game]);
    },
    signOutEverywhere: (linked) =>
      leaveWith(
        api.signOutEverywhere,
        t.done.everywhere,
        [],
        ...(linked.length > 0
          ? [note(t.linked.stay), linkedList(linked), note(t.linked.removeLater)]
          : []),
      ),
    unlink: async ({ id, provider }, name, code) => {
      // 返事だけが届かずに押し直したときも、外れたことに変わりはない。
      const ended = await api
        .unlink(id, code)
        .catch(unless('not_found'))
        .catch(unless('unauthorized'));
      if (ended === 'unauthorized') return finish(t.done.already);
      const steps = provider === 'line' ? [note(t.linked.lineOnly), lineSteps(null)] : [];
      await show(t.linked.done(name), [], undefined, ...steps);
    },
    sendCode: async (kind) => {
      const ended = await api.sendCode(kind).catch(unless('unauthorized'));
      if (ended === 'unauthorized') finish(t.done.already);
    },
    sendChange: async (to) => {
      const ended = await api.sendChange(to).catch(unless('unauthorized'));
      if (ended === 'unauthorized') finish(t.done.already);
    },
    changeEmail: async (codes, before) => {
      const ended = await api
        .changeEmail(codes)
        .catch(unless('unauthorized'))
        .catch(async (error: unknown) => {
          // 変わった返事だけが届かないことがある。番号はもう使えないので、いまのアドレスを見て決める。
          const now = await api.me().catch(() => null);
          if (!now || now.email === before) throw error;
        });
      if (ended === 'unauthorized') return finish(t.done.already);
      await show(t.change.done);
    },
    leave: (games, code, hasLine) =>
      leaveWith(
        () => api.leave(code),
        t.done.left,
        games.map(({ game }) => game),
        hasLine ? lineSteps() : null,
      ),
    providers: config.providers,
    leaveWith: async (provider, games) => {
      const { url } = await api.startLeaving(provider);
      // 戻ってきたときには退会が済んでいて、どのゲームだったかをサーバーに聞けない。
      keepGames(games.map(({ game }) => game));
      window.location.assign(url);
    },
  };

  function accountPage(
    me: MeView,
    history: HistoryView,
    games: ConnectionView[],
    {
      message,
      left,
      refused,
      more: below,
    }: {
      message?: string | undefined;
      left: ConnectionView['game'][];
      refused?: string | undefined;
      more: (Node | null)[];
    },
  ): HTMLElement {
    const list = el(
      'ul',
      { className: 'history' },
      ...history.orders.map((order) => orderRow(order, null)),
    );
    let { next } = history;
    const more = button(t.more, () => {
      void attempt(
        section,
        async () => {
          const before = next;
          const page = await api.history(before);
          list.append(...page.orders.map((order) => orderRow(order, before)));
          ({ next } = page);
          more.hidden = next === null;
        },
        text,
      );
    });
    more.hidden = next === null;
    const own = gamesSection(games, actions);
    updateItems = own.update;
    const section = el(
      'section',
      { className: 'page' },
      message ? el('p', { role: 'status', textContent: message }) : null,
      ...below,
      forgetLinks(left),
      el('h2', { textContent: t.history }),
      history.orders.length === 0 ? note(t.none) : list,
      alertBox(),
      more,
      own.element,
      cardSection(api.card(), async () => {
        // ほかの画面で先に消してあっても、済んだことに変わりはない。
        await api.removeCard().catch(unless('not_found'));
        await show(t.card.done);
      }),
      signInSection(me, actions),
      leavingSection(actions, refused),
    );
    const { terms, privacy, seller } = config.links;
    const link = (textContent: string, href: string) => el('a', { textContent, href });
    return el(
      'div',
      { className: 'account' },
      el(
        'aside',
        {},
        el('b', { textContent: nameOf(config.serviceName) }),
        el('h1', { textContent: t.title }),
        el('p', { textContent: t.lead }),
        el('p', { textContent: me.email ?? '' }),
        logoutButton(text, () => void show()),
        el(
          'footer',
          {},
          ...[link(t.terms, terms), link(t.privacy, privacy), link(t.seller, seller)],
        ),
      ),
      section,
    );
  }

  function orderRow(order: HistoryItem, before: string | null): HTMLElement {
    const { name, draws, game, amount, currency, createdAt } = order;
    const label = draws === null ? name : `${name} ${text.purchase.times(draws)}`;
    const row = el(
      'li',
      {},
      el(
        'div',
        { className: 'bought' },
        el('b', { textContent: label }),
        el('span', { textContent: [game.name, t.day(createdAt)].join(t.gap) }),
        fixed(text.money(amount, currency)),
        stateOf(order, label, (panel) => row.append(panel)),
      ),
      order.report === 'answered' ? stepsPanel(order.id) : null,
    );
    shown.set(order.id, { order, row, before });
    return row;
  }

  const describe = ({ status, refused }: HistoryItem) =>
    refused ? t.notCharged(refused) : t.states[status];

  function stateOf(order: HistoryItem, label: string, open: (panel: HTMLElement) => void) {
    if (order.report === 'available') {
      const ask = button(t.broken, () => {
        ask.disabled = true;
        open(reportPanel(order.id, label, () => (ask.disabled = false)));
      });
      ask.classList.add('link');
      return ask;
    }
    return el('span', {
      className: isOpen(order) ? 'warn' : '',
      textContent: order.report ? t.reports[order.report] : describe(order),
    });
  }

  /** 動いていたとき。使い方を出し、それで直らなければ、押すだけで運営に回す。 */
  function stepsPanel(orderId: string): HTMLElement {
    const panel = el(
      'div',
      { className: 'caution' },
      el('p', { textContent: t.steps }),
      el('ol', {}, ...t.usage.map((step) => el('li', { textContent: step }))),
      el('p', { textContent: t.stillBroken }),
      alertBox(),
      el(
        'div',
        { className: 'actions' },
        button(t.again, () => {
          void attempt(
            panel,
            async () => {
              await api.reportAgain(orderId);
              await show();
            },
            text,
          );
        }),
      ),
    );
    return panel;
  }

  /** 送る前に、自分で直せる方法を先に見せ、何が起きたかを選んでもらう。送れるのは1回だけ。 */
  function reportPanel(orderId: string, label: string, onClose: () => void): HTMLElement {
    const symptom = el(
      'select',
      { name: 'symptom' },
      ...REPORT_SYMPTOMS.map((value) => el('option', { value, textContent: t.symptoms[value] })),
    );
    const comment = input('comment', { maxLength: 200 });
    const panel = el(
      'div',
      { className: 'caution' },
      el('b', { textContent: t.report.title(label) }),
      el('p', { textContent: t.report.first }),
      el('p', { textContent: t.report.then }),
      field(t.report.symptom, symptom),
      field(t.report.comment, comment, t.report.commentHint),
      alertBox(),
      el(
        'div',
        { className: 'actions' },
        button(t.report.send, () => {
          void attempt(
            panel,
            async () => {
              await api.report(orderId, {
                symptom: symptom.value as ReportSymptom,
                comment: comment.value,
              });
              await show();
            },
            text,
          );
        }),
        button(t.report.close, () => {
          panel.remove();
          onClose();
        }),
      ),
    );
    return panel;
  }

  /** 退会か連携の解除のために開いた SSO から、戻ってきたとき。 */
  function comeBack(): boolean {
    const back = takeResult();
    if (!back) return false;
    if (back.about === 'revoking') {
      const isOver = ['done', 'later', 'in_use'].includes(back.result);
      // 退会した人と、ログイン方法を外しただけの人がいる。
      void show(t.line[back.result], [], undefined, isOver ? null : lineSteps(null));
      return true;
    }
    const { result, provider, line } = back;
    const left = takeGames();
    if (result === 'lost') void show(t.leaving.lost);
    else if (result !== 'done') {
      const refused = t.leaving.refused[result](provider ? SIGN_IN_NAMES[provider] : '');
      void show(undefined, [], refused);
    } else if (line === 'kept') finish(t.done.left, left, lineSteps());
    else if (line === 'later') finish(t.done.left, left, note(t.line.later), note(t.line.byHand));
    else finish(provider === 'line' ? t.done.leftWithLine : t.done.left, left);
    return true;
  }

  if (!comeBack()) {
    dropOldGames();
    void show();
  }
}

/** 戻ったときの結果を、1回だけ読む。 */
function takeResult(): CameBack | null {
  const isHttps = window.location.protocol === 'https:';
  const name = cameBackCookie(isHttps);
  const found = document.cookie.split(/; */).find((one) => one.startsWith(`${name}=`));
  if (!found) return null;
  document.cookie = `${name}=; Path=/; Max-Age=0; SameSite=Lax${isHttps ? '; Secure' : ''}`;
  return readCameBack(found.slice(name.length + 1));
}

const LEFT_GAMES = 'left-games';
const LEFT_MS = 10 * 60_000;
/** SSO の画面へ行って戻るまで、つないでいたゲームをこの端末に控える。控えられなくても、退会はできる。 */
function keepGames(games: ConnectionView['game'][]): void {
  try {
    window.localStorage.setItem(LEFT_GAMES, JSON.stringify({ at: Date.now(), games }));
  } catch {
    // 控えを禁じたブラウザでは、記録を消すリンクを出さない。
  }
}
/** 戻らずにやめた人の分は、次に使う人に見せない。 */
function dropOldGames(): void {
  try {
    const { at } = JSON.parse(window.localStorage.getItem(LEFT_GAMES) ?? '{}') as { at?: number };
    if (at !== undefined && Date.now() - at < LEFT_MS) return;
    window.localStorage.removeItem(LEFT_GAMES);
  } catch {
    // 読めないブラウザには、控えもない。
  }
}
function takeGames(): ConnectionView['game'][] {
  dropOldGames();
  try {
    const kept = window.localStorage.getItem(LEFT_GAMES);
    window.localStorage.removeItem(LEFT_GAMES);
    return kept ? (JSON.parse(kept) as { games: ConnectionView['game'][] }).games : [];
  } catch {
    return [];
  }
}

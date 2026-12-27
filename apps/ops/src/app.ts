import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import type { OperatorGameView, TodoView } from '@game-api/contracts';
import { ApiError } from '@game-api/console/call';
import { button, dateTime, field, input, linkTo, page, table } from '@game-api/console/ui';
import { alertBox, attempt, el, note, reasonOf } from '@game-api/window/dom';
import { api } from './api.ts';
import { text } from './text.ts';

const money = (amount: number) =>
  amount.toLocaleString('ja-JP', { style: 'currency', currency: 'JPY' });
const code = (value: string | null) => el('code', { textContent: value ?? '' });
const cells = (...children: (Node | null)[]) => el('div', { className: 'actions' }, ...children);

/**
 * 運営の画面。#/(場所)/(探す文字) で開くので、要対応の一覧から、その注文へ直に移れる。
 */
export function startOperations(root: HTMLElement): void {
  let turn = 0;

  async function show(): Promise<void> {
    turn += 1;
    const mine = turn;
    const [place = '', query = ''] = window.location.hash
      .slice(2)
      .split('/')
      .map(decodeURIComponent);
    let content: HTMLElement;
    try {
      if (place === 'invite') content = invitePage(query);
      else {
        const { name } = await api.me();
        content = frame(name, await (pages[place] ?? todosPage)(query));
      }
    } catch (error) {
      content =
        error instanceof ApiError && error.code === 'unauthorized'
          ? loginPage()
          : page(text.failed, linkTo(text.back, '#/'), note(reasonOf(error, text)));
    }
    if (mine === turn) root.replaceChildren(content);
  }

  const go = (hash: string) => {
    if (window.location.hash === hash) void show();
    else window.location.hash = hash;
  };

  /** 押すとパスキーを求める、1つだけの画面。 */
  function keyPage(t: typeof text.login, work: () => Promise<void>): HTMLElement {
    const form = el(
      'form',
      { className: 'form narrow' },
      note(t.lead),
      alertBox(),
      button(t.submit),
    );
    form.onsubmit = (event) => {
      event.preventDefault();
      void attempt(form, work, text);
    };
    return page(t.title, null, form);
  }

  const loginPage = () =>
    keyPage(text.login, async () => {
      const { options } = await api.auth<{ options: LoginOptions }>('login/options');
      await api.auth('login', { response: await startAuthentication({ optionsJSON: options }) });
      go('#/');
    });

  const invitePage = (invite: string) =>
    keyPage(text.register, async () => {
      const { options } = await api.auth<{ options: RegisterOptions }>('register/options', {
        invite,
      });
      const response = await startRegistration({ optionsJSON: options });
      await api.auth('register', { invite, response });
      go('#/');
    });

  function frame(name: string, content: HTMLElement): HTMLElement {
    const item = (label: string, hash: string) => {
      const link = linkTo(label, hash, 'menu');
      if ((window.location.hash || '#/') === hash) link.ariaCurrent = 'page';
      return link;
    };
    return el(
      'div',
      { className: 'frame' },
      el(
        'nav',
        { ariaLabel: text.brand },
        el('b', { textContent: `${text.brand}: ${name}` }),
        item(text.todos.title, '#/'),
        item(text.orders.title, '#/orders'),
        item(text.games.title, '#/games'),
        item(text.members.title, '#/members'),
        item(text.payouts.title, '#/payouts'),
        item(text.logs.title, '#/logs'),
        button(text.logout, () => void api.auth('logout').then(() => go('#/'))),
      ),
      content,
    );
  }

  /** 理由を書くまで実行できないボタン。押すと、そのページの上に欄が出る。 */
  function action(
    label: string,
    target: string,
    run: (reason: string) => Promise<unknown>,
    extra: HTMLElement | null = null,
  ): HTMLElement {
    return button(label, () => {
      root.querySelector('form.confirm')?.remove();
      const reason = input('reason', { required: true, maxLength: 500 });
      const form = el(
        'form',
        { className: 'form confirm status bad' },
        el('b', { textContent: `${label}: ${target}` }),
        extra,
        field(text.reason, reason, text.reasonHint),
        alertBox(),
        cells(
          button(text.cancel, () => form.remove()),
          button(label),
        ),
      );
      form.onsubmit = (event) => {
        event.preventDefault();
        void attempt(
          form,
          async () => {
            const done = await run(reason.value);
            if (done !== KEEP) await show();
          },
          text,
        );
      };
      root.querySelector('.page > header')?.after(form);
      reason.focus();
    });
  }

  function searchForm(place: string, query: string, hint: string): HTMLElement {
    const box = input('q', { value: query, ariaLabel: hint, placeholder: hint });
    const form = el('form', { className: 'search' }, box, button(text.search));
    form.onsubmit = (event) => {
      event.preventDefault();
      go(`#/${place}/${encodeURIComponent(box.value.trim())}`);
    };
    return form;
  }

  const listing = (columns: string[], rows: (Node | string)[][]) =>
    rows.length === 0 ? note(text.none) : table(columns, rows);

  async function todosPage(): Promise<HTMLElement> {
    const t = text.todos;
    const reasonFor = (reason: string) => t.reasons[reason] ?? reason;
    const row = (todo: TodoView): (Node | string)[] => {
      const at = dateTime(todo.at);
      switch (todo.kind) {
        case 'dispute':
        case 'payment': {
          const { provider, id, orderId } = todo;
          const name = t.kinds[todo.kind];
          return [
            ...[at, name],
            todo.kind === 'dispute' ? t.disputeNote : reasonFor(todo.reason),
            todo.amount === null ? '' : money(todo.amount),
            cells(
              orderId ? linkTo(t.openOrder, `#/orders/${orderId}`) : null,
              todo.kind === 'payment'
                ? action(t.review, id, (reason) => api.review(provider, id, reason))
                : null,
            ),
          ];
        }
        case 'sales_stopped':
          return [
            ...[at, t.kinds.sales_stopped(todo.gameName), todo.reason, ''],
            cells(linkTo(text.games.title, `#/games/${todo.id}`)),
          ];
        case 'payout': {
          const kind = todo.failed ? t.kinds.failedPayout : t.kinds.payout;
          return [
            ...[at, kind(todo.developerName), '', money(todo.amount)],
            cells(linkTo(text.payouts.title, '#/payouts')),
          ];
        }
      }
    };
    return page(t.title, null, note(t.lead), listing(t.columns, (await api.todos()).map(row)));
  }

  async function ordersPage(query: string): Promise<HTMLElement> {
    const t = text.orders;
    const orders = await api.orders(query);
    return page(
      t.title,
      null,
      searchForm('orders', query, t.hint),
      listing(
        t.columns,
        orders.map((order) => [
          dateTime(order.createdAt),
          order.name,
          order.gameName ?? '',
          order.isTest ? `${money(order.amount)}（${t.test}）` : money(order.amount),
          t.states[order.status] ?? order.status,
          code(order.id),
          cells(
            linkTo(text.members.title, `#/members/${order.memberId}`),
            order.status === 'paid'
              ? action(t.refund, `${order.name} ${money(order.amount)}`, (reason) =>
                  api.refund(order.id, reason),
                )
              : null,
          ),
        ]),
      ),
    );
  }

  function changeLimit(game: OperatorGameView): HTMLElement {
    const t = text.games;
    const limit = input('limit', { type: 'number', min: '0', step: '1' });
    limit.value = game.monthlySalesLimit?.toString() ?? '';
    return action(
      t.changeLimit,
      game.developerName,
      (reason) =>
        api.setLimit(game.developerId, limit.value === '' ? null : Number(limit.value), reason),
      field(t.limit, limit, t.limitHint),
    );
  }

  async function gamesPage(query: string): Promise<HTMLElement> {
    const t = text.games;
    const games = await api.games(query);
    return page(
      t.title,
      null,
      searchForm('games', query, t.hint),
      listing(
        t.columns,
        games.map((game) => {
          const stopped = game.salesStoppedReason !== null;
          const state = game.seller === 'ready' ? t.selling : t.notReady;
          return [
            ...[game.name, game.developerName],
            stopped ? t.stopped(game.salesStoppedReason ?? '') : state,
            game.monthlySalesLimit === null ? t.noLimit : money(game.monthlySalesLimit),
            code(game.id),
            cells(
              changeLimit(game),
              action(stopped ? t.resume : t.stop, game.name, (reason) =>
                api.setSales(game.id, stopped, reason),
              ),
            ),
          ];
        }),
      ),
    );
  }

  async function membersPage(query: string): Promise<HTMLElement> {
    const t = text.members;
    const member = query === '' ? null : await api.member(query);
    const search = searchForm('members', query, t.hint);
    if (!member) return page(t.title, null, search, note(query === '' ? t.ask : text.none));
    const { id, purchasesBlocked: blocked, deleted } = member;
    const email = el('span', { textContent: member.email ?? t.deleted });
    return page(
      t.title,
      null,
      search,
      table(t.columns, [
        [
          email,
          dateTime(member.createdAt),
          blocked ? t.blocked : t.can,
          code(id),
          cells(
            linkTo(text.orders.title, `#/orders/${id}`),
            deleted
              ? null
              : action(t.reveal, id, async (reason) => {
                  email.textContent = await api.revealEmail(id, reason);
                  root.querySelector('form.confirm')?.remove();
                  return KEEP;
                }),
            deleted
              ? null
              : action(blocked ? t.unblock : t.block, id, (reason) =>
                  api.setPurchases(id, blocked, reason),
                ),
          ),
        ],
      ]),
    );
  }

  async function payoutsPage(): Promise<HTMLElement> {
    const t = text.payouts;
    const payouts = await api.payouts();
    return page(
      t.title,
      null,
      listing(
        t.columns,
        payouts.map((payout) => [
          ...[dateTime(payout.createdAt), payout.developerName],
          ...[money(payout.gross), money(payout.amount), t.states[payout.status]],
          payout.status === 'paid'
            ? ''
            : payout.account === 'ready'
              ? cells(
                  action(
                    payout.status === 'draft' ? t.send : t.retry,
                    `${payout.developerName} ${money(payout.amount)}`,
                    (reason) => api.sendPayout(payout.id, reason),
                  ),
                )
              : t.accountNotReady,
        ]),
      ),
    );
  }

  async function logsPage(): Promise<HTMLElement> {
    const t = text.logs;
    return page(
      t.title,
      null,
      note(t.lead),
      listing(
        t.columns,
        (await api.logs()).map((log) => [
          ...[dateTime(log.createdAt), log.actor, log.action],
          code(log.target),
          JSON.stringify(log.detail),
        ]),
      ),
    );
  }

  const pages: Record<string, ((query: string) => Promise<HTMLElement>) | undefined> = {
    ...{ orders: ordersPage, games: gamesPage, members: membersPage },
    ...{ payouts: payoutsPage, logs: logsPage },
  };

  window.addEventListener('hashchange', () => void show());
  void show();
}

/** 終わっても、画面を読み込み直さない。 */
const KEEP = Symbol('keep');

type LoginOptions = Parameters<typeof startAuthentication>[0]['optionsJSON'];
type RegisterOptions = Parameters<typeof startRegistration>[0]['optionsJSON'];

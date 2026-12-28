import {
  REPORT_SYMPTOMS,
  reportSymptoms,
  type HistoryItem,
  type HistoryView,
  type MeView,
  type ReportInput,
  type ReportSymptom,
} from '@game-api/contracts';
import { alertBox, attempt, el, note, reasonOf } from '@game-api/window/dom';
import { loginScreens } from '@game-api/window/login';
import { createStage, type WindowConfig } from '@game-api/window/screens';
import { ApiError, call } from './call.ts';
import { text } from './text.ts';
import { button, field, fixed, input } from './ui.ts';

const api = {
  me: () => call<MeView>('GET', '/app/me'),
  history: (before?: string | null) =>
    call<HistoryView>('GET', `/app/orders${before ? `?before=${before}` : ''}`),
  report: (orderId: string, input: ReportInput) =>
    call('POST', `/app/orders/${orderId}/report`, input),
  reportAgain: (orderId: string) => call('POST', `/app/orders/${orderId}/report/again`),
  logout: () => fetch('/auth/sign-out', { method: 'POST' }),
};

const date = (iso: string) => new Date(iso).toLocaleDateString('ja-JP', { dateStyle: 'medium' });

/** 買った人のマイページ。いまは購入履歴と、「使えないとき」の知らせだけを置く。 */
export function startAccount(root: HTMLElement, config: WindowConfig): void {
  const t = text.account;

  async function show(): Promise<void> {
    try {
      const [me, history] = await Promise.all([api.me(), api.history()]);
      root.replaceChildren(accountPage(me, history));
    } catch (error) {
      if (error instanceof ApiError && error.code === 'unauthorized') return logIn();
      root.replaceChildren(el('section', { className: 'page' }, note(reasonOf(error, text))));
    }
  }

  async function logIn(): Promise<void> {
    const { signIn } = loginScreens(createStage(root), config, text, { cancel: false });
    while (!(await signIn({ game: { name: config.serviceName } })));
    await show();
  }

  function accountPage(me: MeView, history: HistoryView): HTMLElement {
    const list = el('ul', { className: 'history' }, ...history.orders.map(orderRow));
    let { next } = history;
    const more = button(t.more, () => {
      void attempt(
        section,
        async () => {
          const page = await api.history(next);
          list.append(...page.orders.map(orderRow));
          ({ next } = page);
          more.hidden = next === null;
        },
        text,
      );
    });
    more.hidden = next === null;
    const section = el(
      'section',
      { className: 'page' },
      el('h2', { textContent: t.history }),
      history.orders.length === 0 ? note(t.none) : list,
      alertBox(),
      more,
    );
    const { terms, privacy, seller } = config.links;
    const link = (textContent: string, href: string) => el('a', { textContent, href });
    return el(
      'div',
      { className: 'account' },
      el(
        'aside',
        {},
        el('b', { textContent: config.serviceName }),
        el('h1', { textContent: t.title }),
        el('p', { textContent: t.lead }),
        el('p', { textContent: me.email ?? '' }),
        button(text.logout, () => void api.logout().then(show)),
        el(
          'footer',
          {},
          ...[link(t.terms, terms), link(t.privacy, privacy), link(t.seller, seller)],
        ),
      ),
      section,
    );
  }

  function orderRow(order: HistoryItem): HTMLElement {
    const { name, draws, game, amount, currency, createdAt } = order;
    const label = draws === null ? name : `${name} ${text.purchase.times(draws)}`;
    const row = el(
      'li',
      {},
      el(
        'div',
        { className: 'line' },
        el('b', { textContent: label }),
        el('span', { textContent: [game?.name, date(createdAt)].filter(Boolean).join('　') }),
        fixed(text.money(amount, currency)),
        stateOf(order, label, (panel) => row.append(panel)),
      ),
    );
    return row;
  }

  function stateOf(order: HistoryItem, label: string, open: (panel: HTMLElement) => void) {
    if (order.report === 'available') {
      const ask = button(t.broken, () => {
        ask.disabled = true;
        open(reportPanel(order.id, label, () => (ask.disabled = false)));
      });
      ask.classList.add('link');
      return ask;
    }
    const isOpen = ['checking', 'person', 'refunding'].includes(order.report ?? '');
    const state = el('span', {
      className: isOpen ? 'warn' : '',
      textContent: order.report ? t.reports[order.report] : t.states[order.status],
    });
    if (order.report !== 'answered') return state;
    // 返された使い方で直らなければ、押すだけで運営に回る。
    const again = button(t.again, () => {
      void attempt(
        cell,
        async () => {
          await api.reportAgain(order.id);
          await show();
        },
        text,
      );
    });
    again.classList.add('link');
    const cell = el('span', {}, state, ' ', again, alertBox());
    return cell;
  }

  /** 送る前に、自分で直せる方法を先に見せ、何が起きたかを選んでもらう。送れるのは1回だけ。 */
  function reportPanel(orderId: string, label: string, onClose: () => void): HTMLElement {
    const symptom = el(
      'select',
      { name: 'symptom' },
      ...REPORT_SYMPTOMS.map((value) =>
        el('option', { value, textContent: reportSymptoms[value] }),
      ),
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

  void show();
}

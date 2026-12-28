import type { ConnectionView, MeView } from '@game-api/contracts';
import { alertBox, attempt, el, note } from '@game-api/window/dom';
import { text } from './text.ts';
import { button } from './ui.ts';

/** 押したあとにすること。終わったら、画面を作り直す。 */
export interface AccountActions {
  disconnect: (gameId: string) => Promise<void>;
  signOutEverywhere: () => Promise<void>;
  leave: () => Promise<void>;
}

const t = text.account;
const date = (iso: string) => new Date(iso).toLocaleDateString('ja-JP', { dateStyle: 'medium' });

const nameOf = ({ name, count }: ConnectionView['items'][number]) => `${name} ×${count}`;

/** 押すと、何が起きるかを書いた欄を開き、もう一度押してもらう。 */
function withConfirm(
  label: string,
  confirm: { lines: (Node | string)[]; submit: string; work: () => Promise<void> },
): HTMLElement {
  const box = el('div', { className: 'confirm' });
  const open = button(label, () => {
    open.hidden = true;
    const panel = el(
      'div',
      { className: 'caution' },
      ...confirm.lines.map((line) =>
        typeof line === 'string' ? el('p', { textContent: line }) : line,
      ),
      alertBox(),
      el(
        'div',
        { className: 'actions' },
        button(confirm.submit, () => void attempt(panel, confirm.work, text)),
        button(t.stay, () => {
          panel.remove();
          open.hidden = false;
          open.focus();
        }),
      ),
    );
    box.append(panel);
  });
  box.append(open);
  return box;
}

/** つないだゲームと、そこで使える持ち物。 */
export function gamesSection(games: ConnectionView[], { disconnect }: AccountActions): HTMLElement {
  return el(
    'section',
    { className: 'games' },
    el('h2', { textContent: t.games.title }),
    games.length === 0 ? note(t.games.none) : null,
    ...games.map(({ game, connectedAt, items }) =>
      el(
        'article',
        {},
        el('h3', { textContent: game.name }),
        note(connectedAt ? t.games.since(date(connectedAt)) : t.games.off),
        el('p', { textContent: items.length > 0 ? items.map(nameOf).join('、') : t.games.empty }),
        connectedAt
          ? withConfirm(t.games.disconnect, {
              lines: [t.games.ask(game.name)],
              submit: t.games.submit,
              work: () => disconnect(game.id),
            })
          : null,
      ),
    ),
  );
}

/** すべての端末でログアウトと、退会。退会は、使えなくなる品を先に見せる。 */
export function leavingSection(
  me: MeView,
  games: ConnectionView[],
  { signOutEverywhere, leave }: AccountActions,
): HTMLElement {
  const lost = games.filter(({ items }) => items.length > 0);
  const list = el(
    'ul',
    {},
    ...lost.map(({ game, items }) =>
      el('li', { textContent: `${game.name}: ${items.map(nameOf).join('、')}` }),
    ),
  );
  return el(
    'section',
    { className: 'games' },
    el('h2', { textContent: t.leaving.title }),
    withConfirm(t.leaving.everywhere, {
      lines: [t.leaving.askEverywhere],
      submit: t.leaving.submitEverywhere,
      work: signOutEverywhere,
    }),
    withConfirm(t.leaving.leave, {
      lines: [
        ...(lost.length > 0 ? [t.leaving.lose, list] : [t.leaving.nothing]),
        t.leaving.erased,
        t.leaving.mails,
        ...(me.isDeveloper ? [t.leaving.developer] : []),
      ],
      submit: t.leaving.submit,
      work: leave,
    }),
  );
}

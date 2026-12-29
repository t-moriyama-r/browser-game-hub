import type { ConnectionView, MeView } from '@game-api/contracts';
import { recheckUrl } from '@game-api/sdk/protocol';
import { alertBox, attempt, el, note } from '@game-api/window/dom';
import { text } from './account-text.ts';
import { button } from './ui.ts';

/** 押したあとにすること。終わったら、画面を作り直す。 */
export interface AccountActions {
  /** 退会の前に見せるものは、押したときに取り直す。開いたあとに買った品も出す。 */
  load: () => Promise<{ me: MeView; games: ConnectionView[] }>;
  disconnect: (game: ConnectionView['game']) => Promise<void>;
  signOutEverywhere: () => Promise<void>;
  leave: (games: ConnectionView[]) => Promise<void>;
}

const t = text.account;
const nameOf = ({ name, count }: ConnectionView['items'][number]) => `${name} ×${count}`;

interface Confirm {
  lines: (Node | string)[];
  submit: string;
  work: () => Promise<void>;
}

/** 端末の証明を、期限を待たずに消すためのリンク。押さなくてもよい。 */
export function forgetLinks(games: ConnectionView['game'][]): HTMLElement | null {
  const links = games.flatMap(({ name, urls }) =>
    urls.map((url) =>
      el(
        'li',
        {},
        el('a', {
          textContent: t.forget.open(name),
          ...{ href: recheckUrl(url), target: '_blank', rel: 'noopener' },
        }),
      ),
    ),
  );
  return links.length > 0 ? el('div', {}, note(t.forget.about), el('ul', {}, ...links)) : null;
}

/** 押すと、何が起きるかを書いた欄を開き、もう一度押してもらう。about は、読み上げで何のボタンかを伝える名前。 */
function withConfirm(
  label: string,
  prepare: () => Confirm | Promise<Confirm>,
  about = label,
): HTMLElement {
  const box = el('div', { className: 'confirm' }, alertBox());
  const openPanel = ({ lines, submit, work }: Confirm) => {
    open.hidden = true;
    const panel = el(
      'div',
      { className: 'caution', role: 'group', tabIndex: -1, aria: { label: about } },
      ...lines.map((line) => (typeof line === 'string' ? el('p', { textContent: line }) : line)),
      alertBox(),
      el(
        'div',
        { className: 'actions' },
        button(submit, () => void attempt(panel, work, text)),
        button(t.stay, () => {
          panel.remove();
          open.hidden = false;
          open.focus();
        }),
      ),
    );
    box.append(panel);
    // 押したボタンが隠れるので、説明から読めるように移る。
    panel.focus();
  };
  const open = button(label, () => void attempt(box, async () => openPanel(await prepare()), text));
  open.ariaLabel = about;
  box.prepend(open);
  return box;
}

const itemsText = (items: ConnectionView['items']) =>
  items.length > 0 ? items.map(nameOf).join(text.separator) : t.games.empty;

/** つないだゲームと、そこで使える持ち物。update は、開いている欄を閉じずに、持ち物だけを新しくする。 */
export function gamesSection(games: ConnectionView[], { disconnect }: AccountActions) {
  const lines = new Map(
    games.map(({ game, items }) => [game.id, el('p', { textContent: itemsText(items) })]),
  );
  const update = (now: ConnectionView[]) => {
    for (const [id, line] of lines) {
      line.textContent = itemsText(now.find(({ game }) => game.id === id)?.items ?? []);
    }
  };
  const element = el(
    'section',
    { className: 'games' },
    el('h2', { textContent: t.games.title }),
    games.length === 0 ? note(t.games.none) : null,
    ...games.map(({ game, connectedAt }) =>
      el(
        'article',
        {},
        el('h3', { textContent: game.name }),
        note(connectedAt ? t.games.since(t.day(connectedAt)) : t.games.off),
        lines.get(game.id) ?? null,
        connectedAt
          ? withConfirm(
              t.games.disconnect,
              () => ({
                lines: [t.games.ask(game.name)],
                submit: t.games.submit,
                work: () => disconnect(game),
              }),
              t.games.about(game.name),
            )
          : null,
      ),
    ),
  );
  return { element, update };
}

/** すべての端末でログアウトと、退会。退会は、使えなくなる品を先に見せる。 */
export function leavingSection({ load, signOutEverywhere, leave }: AccountActions): HTMLElement {
  const askLeave = async (): Promise<Confirm> => {
    const { me, games } = await load();
    const lost = games.filter(({ items }) => items.length > 0);
    const list = el(
      'ul',
      {},
      ...lost.map(({ game, items }) =>
        el('li', { textContent: `${game.name}: ${items.map(nameOf).join(text.separator)}` }),
      ),
    );
    return {
      lines: [
        ...(lost.length > 0 ? [t.leaving.lose, list] : [t.leaving.nothing]),
        ...[t.leaving.stopped, t.leaving.erased, t.leaving.mails],
        ...(me.isDeveloper ? [t.leaving.developer] : []),
      ],
      submit: t.leaving.submit,
      work: () => leave(games),
    };
  };
  return el(
    'section',
    { className: 'games' },
    el('h2', { textContent: t.leaving.title }),
    withConfirm(t.leaving.everywhere, () => ({
      lines: [t.leaving.askEverywhere],
      submit: t.leaving.submitEverywhere,
      work: signOutEverywhere,
    })),
    withConfirm(t.leaving.leave, askLeave),
  );
}

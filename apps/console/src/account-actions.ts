import {
  SIGN_IN_NAMES,
  type ConnectionView,
  type MeView,
  type RecheckKind,
  type SavedCardView,
  type SignInProvider,
} from '@game-api/contracts';
import { recheckUrl } from '@game-api/sdk/protocol';
import { alertBox, attempt, el, note, submit } from '@game-api/window/dom';
import { text } from './account-text.ts';
import { ApiError } from './call.ts';
import { button, field, input } from './ui.ts';

/** 押したあとにすること。終わったら、画面を作り直す。 */
export interface AccountActions {
  /** 退会の前に見せるものは、押したときに取り直す。開いたあとに買った品も出す。 */
  load: () => Promise<{ me: MeView; games: ConnectionView[] }>;
  disconnect: (game: ConnectionView['game']) => Promise<void>;
  signOutEverywhere: (linked: Linked[]) => Promise<void>;
  /** 退会か、ログイン方法を外す前に、登録したアドレスへ確認コードを送る。 */
  sendCode: (kind: Exclude<RecheckKind, 'card'>) => Promise<void>;
  /** アドレスを変えるための確認コードを、いまのアドレスと、変えた先の to に送る。 */
  sendChange: (to: string) => Promise<void>;
  /** before は、変える前のアドレス。 */
  changeEmail: (codes: { code: string; newCode: string }, before: string) => Promise<void>;
  /** name は、画面に出している名前。 */
  unlink: (link: Linked, name: string, code: string) => Promise<void>;
  leave: (games: ConnectionView[], code: string, hasLine: boolean) => Promise<void>;
  /** 退会を終えるために、つないだ SSO の画面へ移る。 */
  leaveWith: (provider: SignInProvider, games: ConnectionView[]) => Promise<void>;
  /** ボタンを出してよい SSO。 */
  providers: SignInProvider[];
}

type Linked = MeView['linked'][number];

const t = text.account;
const nameOf = ({ name, count }: ConnectionView['items'][number]) => `${name} ×${count}`;

interface Confirm {
  lines: (Node | string)[];
  submit: string;
  work: (code: string) => Promise<void>;
  /** 取り消せない操作では、メールに届いた番号も入れてもらう。 */
  recheck?: Recheck;
  /** 上のどれでもない、その操作だけの欄。stay は、閉じるボタンを作る。 */
  form?: (stay: () => HTMLElement) => HTMLElement;
}

interface Recheck {
  email: string;
  send: () => Promise<void>;
  /** 番号が要ることと、番号で進めたときに残るもの。 */
  lines: string[];
  /** 番号の代わりに、入り直して確かめられる SSO。 */
  providers: SignInProvider[];
  signIn: (provider: SignInProvider) => Promise<void>;
}

const signInButtons = (
  panel: () => HTMLElement,
  providers: SignInProvider[],
  { signIn }: Recheck,
) =>
  providers.map((provider) =>
    button(t.leaving.signInToLeave(SIGN_IN_NAMES[provider]), () => {
      void attempt(panel(), () => signIn(provider), text);
    }),
  );

/** LINE をつないだ人には、先に LINE で入り直してもらう。1回で、本人の確認と連携の解除が済む。 */
function lineFirst(recheck: Recheck, confirm: Confirm, stay: () => HTMLElement): HTMLElement {
  const [go] = signInButtons(() => box, ['line'], recheck);
  go?.classList.add('primary');
  const box: HTMLElement = el(
    'div',
    {},
    el('p', { textContent: t.leaving.byLine }),
    alertBox(),
    el(
      'div',
      { className: 'actions' },
      go ?? null,
      button(t.leaving.noLine, () => {
        const form = recheckForm(recheck, confirm, stay);
        box.replaceWith(form);
        form.querySelector('button')?.focus();
      }),
      stay(),
    ),
  );
  return box;
}

/** 送れなくても、番号は作り直されている。 */
const warnOld = (error: unknown) => {
  if (!(error instanceof ApiError) || error.code !== 'mail_not_sent') throw error;
  throw new Error(`${error.message}${t.recheck.oldGone}`);
};

const codeInput = (name: string) =>
  input(name, {
    ...{ inputMode: 'numeric', autocomplete: 'one-time-code', required: true },
    ...{ maxLength: 6, pattern: '[0-9]{6}' },
  });

/** 新しいアドレスを入れてもらい、2つのアドレスに届いた番号を、並べて入れてもらう。 */
function changeForm(
  email: string,
  { sendChange, changeEmail }: AccountActions,
  stay: () => HTMLElement,
): HTMLElement {
  const c = t.change;
  const { sendCode, haveCode, codeHint, resend, resent } = t.recheck;
  const address = input('new-email', {
    ...{ type: 'email', required: true, maxLength: 320, autocomplete: 'email' },
  });
  const first = el(
    'form',
    { noValidate: true },
    field(c.email, address, c.both),
    alertBox(),
    el(
      'div',
      { className: 'actions' },
      button(sendCode),
      // メールを見に行っている間に、画面が読み直されることがある。
      button(haveCode, () => askCodes(null)),
      stay(),
    ),
  );
  first.addEventListener('submit', (event) => {
    event.preventDefault();
    const to = address.value.trim();
    void submit(
      first,
      async () => {
        await sendChange(to).catch(warnOld);
        if (first.isConnected) askCodes(to);
      },
      text,
    );
  });
  /** to は、いま入れたアドレス。読み直したあとなら null で、送り直すにはアドレスから入れてもらう。 */
  const askCodes = (to: string | null) => {
    const [current, next] = [codeInput('recheck-code'), codeInput('new-code')];
    const done = el('p', { role: 'status' });
    const again =
      to === null
        ? null
        : button(resend, () => {
            void attempt(
              form,
              async () => {
                done.textContent = '';
                await sendChange(to).catch(warnOld);
                current.value = next.value = '';
                done.textContent = resent;
              },
              text,
            ).then(() => current.focus());
          });
    const form: HTMLFormElement = el(
      'form',
      { noValidate: true },
      field(c.current, current, codeHint(email)),
      field(c.next, next, to === null ? c.nextHint : codeHint(to)),
      done,
      alertBox(),
      el('div', { className: 'actions' }, button(c.submit), again, stay()),
    );
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const codes = { code: current.value, newCode: next.value };
      void submit(form, () => changeEmail(codes, email), text);
    });
    first.replaceWith(form);
    current.focus();
  };
  return first;
}

/** 番号を送るボタンと、送ったあとに出す欄。入れたら、work に渡す。 */
function recheckForm(
  recheck: Recheck,
  { submit: label, work }: Confirm,
  stay: () => HTMLElement,
): HTMLElement {
  const { email } = recheck;
  const { sendCode, haveCode, code, codeHint, resend, resent } = t.recheck;
  const send = () => recheck.send().catch(warnOld);
  const box: HTMLElement = el(
    'div',
    {},
    ...recheck.lines.map((textContent) => el('p', { textContent })),
    alertBox(),
    el(
      'div',
      { className: 'actions' },
      button(sendCode, () => {
        void attempt(
          box,
          async () => {
            await send();
            if (box.isConnected) askCode();
          },
          text,
        );
      }),
      // メールを見に行っている間に、画面が読み直されることがある。
      button(haveCode, () => askCode()),
      ...signInButtons(
        () => box,
        recheck.providers.filter((provider) => provider !== 'line'),
        recheck,
      ),
      stay(),
    ),
  );
  const askCode = () => {
    const typed = codeInput('recheck-code');
    const done = el('p', { role: 'status' });
    const form = el(
      'form',
      { noValidate: true },
      field(code, typed, codeHint(email)),
      done,
      alertBox(),
      el(
        'div',
        { className: 'actions' },
        button(label),
        button(resend, () => {
          void attempt(
            form,
            async () => {
              done.textContent = '';
              await send();
              typed.value = '';
              done.textContent = resent;
            },
            text,
          ).then(() => typed.focus());
        }),
        stay(),
      ),
    );
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      void submit(form, () => work(typed.value), text);
    });
    box.replaceChildren(form);
    typed.focus();
  };
  return box;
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
  /** 渡すと、押さなくても開き、いちばん上にこの文を出す。 */
  opening?: string,
): HTMLElement {
  const box = el('div', { className: 'confirm' }, alertBox());
  const openPanel = (confirm: Confirm) => {
    const { lines, submit, work, recheck, form } = confirm;
    open.hidden = true;
    const stay = () =>
      button(t.stay, () => {
        panel.remove();
        open.hidden = false;
        open.focus();
      });
    // lines の中にも、開くと失敗のわけを出す欄がある。
    const foot: HTMLElement = el(
      'div',
      {},
      alertBox(),
      el(
        'div',
        { className: 'actions' },
        button(submit, () => void attempt(foot, () => work(''), text)),
        stay(),
      ),
    );
    const panel: HTMLElement = el(
      'div',
      { className: 'caution', role: 'group', tabIndex: -1, aria: { label: about } },
      ...lines.map((line) => (typeof line === 'string' ? el('p', { textContent: line }) : line)),
      form
        ? form(stay)
        : recheck
          ? (recheck.providers.includes('line') ? lineFirst : recheckForm)(recheck, confirm, stay)
          : foot,
    );
    box.append(panel);
    // 押したボタンが隠れるので、説明から読めるように移る。
    panel.focus();
  };
  const open = button(label, () => void attempt(box, async () => openPanel(await prepare()), text));
  open.ariaLabel = about;
  box.prepend(open);
  if (opening !== undefined) {
    const said = el('p', { role: 'alert', textContent: opening });
    void attempt(
      box,
      async () => {
        const { lines, ...rest } = await prepare();
        openPanel({ ...rest, lines: [said, ...lines] });
      },
      text,
    );
  }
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

/** 同じ種類が2つ以上あれば、見分けが付くように、つないだ順の番号を付ける。 */
export function linkedName(linked: Linked[], { id, provider }: Linked): string {
  const same = linked.filter((one) => one.provider === provider);
  const name = SIGN_IN_NAMES[provider];
  return same.length > 1 ? t.linked.nth(name, same.findIndex((one) => one.id === id) + 1) : name;
}
const linkedText = (linked: Linked[], one: Linked) =>
  t.linked.since(linkedName(linked, one), t.moment(one.since));

/** つないだログイン方法と日時。ログアウトしたあとの画面では、並べるだけにする。 */
export const linkedList = (linked: Linked[]): HTMLElement =>
  el('ul', {}, ...linked.map((one) => el('li', { textContent: linkedText(linked, one) })));

/** つないだログイン方法を、1つずつ外すボタン。 */
function unlinkButtons(
  { email, linked }: Pick<MeView, 'email' | 'linked'>,
  { sendCode, unlink }: AccountActions,
): HTMLElement[] {
  return linked.map((one) => {
    const name = linkedName(linked, one);
    const { button: label, about, cuts, google, last, others, codeNeeded, cannot } = t.linked;
    return el(
      'article',
      {},
      el('p', { textContent: linkedText(linked, one) }),
      email === null
        ? null
        : withConfirm(
            label(name),
            () => ({
              lines: [
                linked.length > 1 ? others(name) : last(email),
                cuts,
                ...(one.provider === 'google' ? [google] : []),
              ],
              submit: t.linked.submit,
              work: (code) => unlink(one, name, code),
              recheck: {
                ...{ email, lines: [codeNeeded(email), cannot(name)] },
                send: () => sendCode('unlinking'),
                ...{ providers: [], signIn: () => Promise.resolve() },
              },
            }),
            about(linkedText(linked, one)),
          ),
    );
  });
}

const changeButton = (email: string, isDeveloper: boolean, actions: AccountActions) =>
  withConfirm(t.change.button, () => ({
    lines: [t.change.receive, t.change.after, ...(isDeveloper ? [t.change.developer] : [])],
    ...{ submit: t.change.submit, work: () => Promise.resolve() },
    form: (stay) => changeForm(email, actions, stay),
  }));

/** ログインに使える方法。メールの確認コードは、外せない。 */
export function signInSection(me: MeView, actions: AccountActions): HTMLElement {
  return el(
    'section',
    { className: 'games' },
    el('h2', { textContent: t.linked.title }),
    me.email === null ? null : el('p', { textContent: t.linked.byCode(me.email) }),
    me.email === null ? null : changeButton(me.email, me.isDeveloper, actions),
    me.linked.length === 0 && actions.providers.length > 0
      ? note(t.linked.spare(actions.providers.map((one) => SIGN_IN_NAMES[one]).join(t.linked.or)))
      : null,
    ...unlinkButtons(me, actions),
    me.linked.some((one) => linkedName(me.linked, one) !== SIGN_IN_NAMES[one.provider])
      ? note(t.linked.whichOne)
      : null,
  );
}

/** 保存したカード。決済会社の返事を待たずに、ほかの欄を先に出す。なければ、何も出さない。 */
export function cardSection(
  view: Promise<SavedCardView>,
  remove: () => Promise<void>,
): HTMLElement {
  const section = el('section', { className: 'games', hidden: true });
  const show = ({ saved }: SavedCardView) => {
    if (!saved) return;
    const { card, since } = saved;
    const c = t.card;
    const until = card && c.until(card.expiresYear, card.expiresMonth);
    const brand = card && card.brand.replace(/^./, (first) => first.toUpperCase());
    section.append(
      el('h2', { textContent: c.title }),
      card
        ? el('p', { textContent: c.about(brand ?? '', card.last4, until ?? '') })
        : note(c.unread),
      note(c.since(t.day(since))),
      ...c.notes.map((line) => note(line)),
      withConfirm(c.remove, () => ({ lines: [c.ask], submit: c.submit, work: remove })),
    );
    section.hidden = false;
  };
  // 読めなくても、ほかの欄は使える。次に開いたときに、また試す。
  void view.then(show).catch(() => undefined);
  return section;
}

/** すべての端末でログアウトと、退会。退会は、使えなくなる品を先に見せる。 */
export function leavingSection(
  actions: AccountActions,
  /** SSO から戻って、退会できなかったわけ。 */
  refused?: string,
): HTMLElement {
  const { load, signOutEverywhere, sendCode, leave, leaveWith, providers } = actions;
  const askLeave = async (): Promise<Confirm> => {
    const { me, games } = await load();
    const hasLine = me.linked.some(({ provider }) => provider === 'line');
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
      work: (code) => leave(games, code, hasLine),
      ...(me.email === null
        ? {}
        : {
            recheck: {
              ...{ email: me.email, send: () => sendCode('leaving') },
              lines: [t.leaving.codeNeeded(me.email), ...(hasLine ? [t.leaving.lineStays] : [])],
              providers: me.linked
                .filter((one) => one.isSettled && providers.includes(one.provider))
                .map((one) => one.provider),
              signIn: (provider) => leaveWith(provider, games),
            },
          }),
    };
  };
  return el(
    'section',
    { className: 'games' },
    el('h2', { textContent: t.leaving.title }),
    withConfirm(t.leaving.everywhere, async () => {
      const { me } = await load();
      const { linked } = me;
      return {
        lines: [
          t.leaving.askEverywhere,
          ...(linked.length > 0 ? [t.linked.stay, ...unlinkButtons(me, actions)] : []),
        ],
        submit: t.leaving.submitEverywhere,
        work: () => signOutEverywhere(linked),
      };
    }),
    withConfirm(t.leaving.leave, askLeave, t.leaving.leave, refused),
  );
}

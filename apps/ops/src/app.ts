import {
  checkReasons,
  flagReasons,
  isForbidden,
  REFUND_METHODS,
  reportSymptoms,
  STOP_REASONS,
  type BankChangeAnswer,
  type CheckRunView,
  type CheckShotView,
  type LossView,
  type OperatorGameView,
  type OperatorLogView,
  type OperatorOrderView,
  type OperatorPayoutView,
  type PayoutStatement,
  type RefundMethod,
  type SaleCountryView,
  type SignedRefunds,
  type SignedStatement,
  type TodoView,
} from '@game-api/contracts';
import { unpack } from '@game-api/approve/links';
import { ApiError } from '@game-api/console/call';
import {
  askPasskey,
  createPasskey,
  type LoginOptions,
  type RegisterOptions,
} from '@game-api/console/passkey';
import { button, dateTime, field, fixed, input, linkTo, page, table } from '@game-api/console/ui';
import { alertBox, el, note, reasonOf, submit } from '@game-api/window/dom';
import { api, type StopNote } from './api.ts';
import { text } from './text.ts';

const money = (amount: number) =>
  amount.toLocaleString('ja-JP', { style: 'currency', currency: 'JPY' });
const code = (value: string | null) => el('code', { textContent: value ?? '' });
const moneyCell = (amount: number) => fixed(money(amount));
const timeCell = (iso: string) => fixed(dateTime(iso));
const cells = (...children: (Node | null)[]) => el('div', { className: 'actions' }, ...children);

/** 返金をまとめて承認する理由を、署名を持って戻るまで控えておく名前。 */
const REFUND_REASON = 'approval:refunds';

/** 承認の画面が返した中身。住所に付いてくるので、形が違うことがある。正しいかは、送ったあとでサーバーが確かめる。 */
function parse<T>(json: string | null): Partial<T> | null {
  try {
    const value = JSON.parse(json ?? '') as unknown;
    return typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/**
 * 運営の画面。#/(場所)/(探す文字) で開くので、要対応の一覧から、その注文へ直に移れる。
 */
export function startOperations(
  root: HTMLElement,
  open: (url: string) => void = (url) => window.location.assign(url),
): void {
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
      void submit(form, work, text);
    };
    return page(t.title, null, form);
  }

  const loginPage = () =>
    keyPage(text.login, async () => {
      const { options } = await api.auth<{ options: LoginOptions }>('login/options');
      const response = await askPasskey(options, text.login);
      await api.auth('login', { response });
      go('#/');
    });

  const invitePage = (invite: string) =>
    keyPage(text.register, async () => {
      const { options } = await api.auth<{ options: RegisterOptions }>('register/options', {
        invite,
      });
      const response = await createPasskey(options, text.register);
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
        item(text.refunds.title, '#/refunds'),
        item(text.countries.title, '#/countries'),
        item(text.stops.title, '#/stops'),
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
    /** 理由の代わりに、extra で選んだものを残すときは false。 */
    asksWhy = true,
  ): HTMLElement {
    return button(label, () => {
      root.querySelector('form.confirm')?.remove();
      const reason = input('reason', { required: true, maxLength: 500 });
      const form = el(
        'form',
        { className: 'form confirm status bad' },
        el('b', { textContent: `${label}: ${target}` }),
        extra,
        asksWhy ? field(text.reason, reason, text.reasonHint) : null,
        alertBox(),
        cells(
          button(text.cancel, () => form.remove()),
          button(label),
        ),
      );
      form.onsubmit = (event) => {
        event.preventDefault();
        void submit(
          form,
          async () => {
            const done = await run(reason.value);
            if (done !== KEEP) await show();
          },
          text,
        );
      };
      root.querySelector('.page > header')?.after(form);
      form.querySelector<HTMLElement>('input, select')?.focus();
    });
  }

  /** 売らないと決めるボタン。わけを選び、直すところを書くと、そのまま開発者に届く。 */
  function stopAction(
    label: string,
    target: string,
    { reasons, chosen }: { reasons: readonly StopNote['because'][]; chosen: string | null },
    run: (reason: string, note: StopNote) => Promise<unknown>,
  ): HTMLElement {
    const t = text.todos.stop;
    const because = el(
      'select',
      { name: 'because', required: true },
      el('option', { value: '', textContent: t.choose }),
      ...reasons.map((value) =>
        el('option', {
          ...{ value, selected: value === chosen && value !== 'operator' },
          textContent: value === 'operator' ? t.other : (checkReasons[value] ?? value),
        }),
      ),
    );
    const advice = input('advice', { maxLength: 200 });
    because.onchange = () => (advice.required = because.value === 'operator');
    return action(
      label,
      target,
      (reason) =>
        run(reason, { because: because.value as StopNote['because'], advice: advice.value }),
      el(
        'div',
        { className: 'form' },
        field(t.because, because),
        field(t.advice, advice, t.adviceHint),
      ),
    );
  }

  /** 決済会社からの返金が届かず、ほかの方法で返したと記録するボタン。 */
  function otherRefund(order: OperatorOrderView): HTMLElement {
    const t = text.orders.otherRefund;
    const method = el(
      'select',
      { name: 'method', required: true },
      el('option', { value: '', textContent: t.choose }),
      ...REFUND_METHODS.map((value) =>
        el('option', { value, textContent: text.orders.methods[value] }),
      ),
    );
    return action(
      t.label,
      `${order.name} ${money(order.amount)}`,
      () => api.recordOtherRefund(order.id, method.value as RefundMethod),
      field(t.method, method, t.hint),
      false,
    );
  }

  /** 一言を新しい順に並べ、多い分はたたむ。hidden は、多すぎて届いていない数。 */
  function noteList(lines: HTMLElement[], hidden: number): (HTMLElement | null)[] {
    const t = text.todos;
    const older = lines.slice(NOTES_SHOWN);
    return [
      ...lines.slice(0, NOTES_SHOWN),
      older.length > 0
        ? el(
            'details',
            { className: 'stack' },
            el('summary', { textContent: t.older(older.length) }),
            ...older,
          )
        : null,
      hidden > 0 ? note(t.hidden(hidden)) : null,
    ];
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
      const at = timeCell(todo.at);
      switch (todo.kind) {
        case 'dispute':
        case 'payment': {
          const { provider, id, orderId, respondBy, until, isDecided } = todo;
          const name = t.kinds[todo.kind];
          const deadline = respondBy && [
            el('b', { textContent: (until ? t.respondBy : t.respondLate)(dateTime(respondBy)) }),
            until ? note(t.respondHow) : null,
          ];
          return [
            ...[at, name],
            el(
              'div',
              { className: 'stack' },
              todo.kind === 'payment' ? el('span', { textContent: reasonFor(todo.reason) }) : null,
              ...(deadline || [
                todo.kind === 'dispute' || DISPUTES.includes(todo.reason)
                  ? note(isDecided ? t.respondOver : t.disputeNote)
                  : null,
              ]),
            ),
            todo.amount === null ? '' : moneyCell(todo.amount),
            cells(
              orderId ? linkTo(t.openOrder, `#/orders/${orderId}`) : null,
              todo.kind === 'payment'
                ? action(t.review, id, (reason) => api.review(provider, id, reason))
                : null,
            ),
          ];
        }
        case 'order':
          return [
            ...[at, t.kinds.order(todo.gameName), reasonFor(todo.reason), moneyCell(todo.amount)],
            cells(
              linkTo(t.openOrder, `#/orders/${todo.id}`),
              action(t.review, todo.id, (reason) => api.reviewOrder(todo.id, reason)),
            ),
          ];
        case 'sales_stopped':
          return [
            ...[at, t.kinds.sales_stopped(todo.gameName), todo.reason, ''],
            cells(linkTo(text.games.title, `#/games/${todo.id}`)),
          ];
        case 'payout': {
          return [
            ...[at, t.kinds.payout[todo.state](todo.developerName)],
            todo.first
              .map((one) =>
                t.first(dateTime(one.createdAt), money(one.amount), one.id, one.isApproved),
              )
              .join('。'),
            moneyCell(todo.amount),
            cells(linkTo(text.payouts.title, '#/payouts')),
          ];
        }
        case 'refund_approval':
          return [
            ...[at, t.kinds.refund_approval(todo.count), t.refundApproval, moneyCell(todo.amount)],
            cells(linkTo(text.refunds.title, '#/refunds')),
          ];
        case 'refund':
          return [
            ...[at, t.kinds.refund, t.refundNotes[todo.state], moneyCell(todo.amount)],
            cells(linkTo(t.openOrder, `#/orders/${todo.id}`)),
          ];
        case 'check': {
          const { gameName, name, selling, siteUrl, reason, found, prizes } = todo;
          const isDoubted = isForbidden(todo.cause) || (!selling && isForbidden(reason));
          const c = t.checks;
          return [
            ...[at, t.kinds.check(gameName, name)],
            el(
              'div',
              { className: 'stack' },
              el('span', { textContent: c.causes[todo.cause] ?? todo.cause }),
              reason && !selling ? el('span', { textContent: c.reason(reason) }) : null,
              found ? el('span', { textContent: c.found(found) }) : null,
              prizes ? el('span', { textContent: c.prizes(prizes) }) : null,
              todo.servers.length > 0
                ? el('span', { textContent: c.servers(todo.servers.join('、')) })
                : null,
              todo.hasUnseenPrize ? el('span', { textContent: c.unseenPrize }) : null,
              note(selling ? c.selling : c.notSelling),
              todo.until ? el('b', { textContent: c.until(dateTime(todo.until)) }) : null,
              todo.refunded
                ? el('span', {
                    textContent: c.refunded(todo.refunded.count, money(todo.refunded.amount)),
                  })
                : null,
              evidenceOf(todo.evidence),
            ),
            '',
            cells(
              openGame(siteUrl),
              linkTo(text.runs.title, `#/runs/${todo.id}`),
              action(isDoubted ? (selling ? c.keep : c.allow) : c.pass, name, (why) =>
                api.decideCheck(todo, true, why),
              ),
              todo.refunded && !isDoubted
                ? action(c.mistaken, name, (why) =>
                    api.decideCheck(todo, true, why, { restore: true }),
                  )
                : null,
              stopAction(
                c.stop,
                name,
                { reasons: STOP_REASONS, chosen: isDoubted ? todo.cause : reason },
                (why, saying) => api.decideCheck(todo, false, why, saying),
              ),
            ),
          ];
        }
        case 'report': {
          const { gameName, name, people, selling, verdict, causes, notes, reason } = todo;
          const { symptoms, hidden, later } = todo;
          const r = t.reports;
          return [
            ...[at, t.kinds.report(gameName, name)],
            el(
              'div',
              { className: 'stack' },
              el('span', { textContent: r.people(people) }),
              verdict ? el('span', { textContent: r.verdicts[verdict] }) : null,
              ...causes.map((cause) => el('span', { textContent: r.causes[cause] ?? cause })),
              ...symptoms.map(({ symptom, people }) =>
                el('span', { textContent: t.count(reportSymptoms.ja[symptom], people) }),
              ),
              ...noteList(
                notes.map(({ symptom, comment }) =>
                  el('small', { textContent: r.note(reportSymptoms.ja[symptom], comment) }),
                ),
                hidden,
              ),
              later > 0 ? note(r.later(later)) : null,
              reason && !selling ? el('span', { textContent: t.checks.reason(reason) }) : null,
              note(selling ? t.checks.selling : t.checks.notSelling),
            ),
            moneyCell(todo.amount),
            cells(
              openGame(todo.siteUrl),
              linkTo(text.runs.title, `#/runs/${todo.id}`),
              action(r.again, name, (why) => api.repeatCheck(todo.id, why)),
              stopAction(
                r.refund,
                `${name} ${money(todo.amount)}`,
                { reasons: UNUSABLE, chosen: null },
                (why, saying) => api.settleReports(todo, 'broken', why, saying),
              ),
              action(r.courtesy, `${name} ${money(todo.amount)}`, (why) =>
                api.settleReports(todo, 'courtesy', why),
              ),
              action(r.close, name, (why) => api.settleReports(todo, 'works', why)),
            ),
          ];
        }
        case 'flag': {
          const { id, gameName, people, reasons, selling, siteUrl, notes, seenUntil } = todo;
          const f = t.flags;
          const lines = notes.map(({ reason, comment, product, memberId }) =>
            el(
              'small',
              {},
              f.note(flagReasons.ja[reason], comment, product),
              ' ',
              linkTo(f.member, `#/members/${memberId}`),
            ),
          );
          return [
            ...[at, t.kinds.flag(gameName)],
            el(
              'div',
              { className: 'stack' },
              el('span', { textContent: f.people(people) }),
              ...reasons.map((r) =>
                el('span', { textContent: t.count(flagReasons.ja[r.reason], r.people) }),
              ),
              ...noteList(lines, people - notes.length),
              note(selling ? t.checks.selling : t.checks.notSelling),
            ),
            '',
            cells(
              openGame(siteUrl),
              linkTo(text.games.title, `#/games/${id}`),
              selling
                ? action(f.stop, gameName, (why) => api.settleFlags(id, 'stop', seenUntil, why))
                : null,
              action(f.fine, gameName, (why) => api.settleFlags(id, 'fine', seenUntil, why)),
            ),
          ];
        }
        case 'hold': {
          const { id, gameName, reasons, people, amount, stoppedAt } = todo;
          const seen = { until: todo.seenUntil, stoppedAt };
          const h = t.holds;
          const target = `${gameName} ${money(amount)}`;
          return [
            ...[at, t.kinds.hold(gameName)],
            el(
              'div',
              { className: 'stack' },
              ...reasons.map(({ reason, count }) =>
                el('span', { textContent: h.count(h.reasons[reason], count) }),
              ),
              stoppedAt ? el('b', { textContent: h.stopped }) : null,
              note(h.people(people)),
            ),
            moneyCell(amount),
            cells(
              linkTo(text.games.title, `#/games/${id}`),
              action(h.release, target, (why) => api.settleHolds(id, 'release', seen, why)),
              action(h.refund, target, (why) => api.settleHolds(id, 'refund', seen, why)),
            ),
          ];
        }
        case 'bank': {
          const { id, developerName, state, verified, asked, holder, account, hasLeft } = todo;
          /** 申し込みを認めたあとに入った口座か、それ以外か。退会した人の再入力は、待っても来ない。 */
          const isEntered = state === 'held' && asked;
          const kind = isEntered ? 'entered' : hasLeft && state === 'reopened' ? 'held' : state;
          const b = t.banks;
          const answer = (label: string, value: BankChangeAnswer) =>
            action(label, developerName, (why) => api.answerBank(id, value, todo.at, why));
          return [
            ...[at, t.kinds.bank(developerName)],
            el(
              'div',
              { className: 'stack' },
              el('b', { textContent: b.states[kind] }),
              el('span', { textContent: b.verified(verified) }),
              asked ? el('span', { textContent: b.asked(asked) }) : null,
              el('span', { textContent: b.holder(holder) }),
              state === 'requested' ? null : el('span', { textContent: b.account(account) }),
              note(hasLeft ? b.hasLeft : b.notes[kind]),
            ),
            '',
            cells(
              ...(state === 'held'
                ? [answer(b.release, 'release'), hasLeft ? null : answer(b.reopen, 'reopen')]
                : state === 'reopened'
                  ? [answer(b.release, 'release')]
                  : [answer(b.allow, 'allow'), answer(b.deny, 'deny')]),
            ),
          ];
        }
        case 'alerts':
          return [...[at, t.kinds.alerts(todo.count), t.alertsNote, ''], ''];
        case 'late_run':
          return [...[at, t.kinds.late_run, t.lateRunNote, ''], ''];
        case 'mail':
          return [
            ...[at, t.kinds.mail, t.letters[todo.letter] ?? todo.letter, ''],
            cells(
              linkTo(text.members.title, `#/members/${todo.memberId}`),
              todo.canRetry
                ? action(t.sendAgain, t.letters[todo.letter] ?? todo.letter, (reason) =>
                    api.retryMail(todo.id, reason),
                  )
                : null,
              action(t.review, t.letters[todo.letter] ?? todo.letter, (reason) =>
                api.reviewMail(todo.id, reason),
              ),
            ),
          ];
      }
    };
    return page(
      t.title,
      null,
      await stopNotice(),
      note(t.lead),
      listing(t.columns, (await api.todos()).map(row)),
    );
  }

  /** 商品を動かした記録。写真は、押して、見た記録を残してから出す。 */
  async function runsPage(productId: string): Promise<HTMLElement> {
    const t = text.runs;
    const { name, gameName, runs } = await api.runs(productId);
    return page(
      t.of(gameName, name),
      linkTo(text.back, '#/'),
      note(t.lead),
      ...(runs.length === 0 ? [note(text.none)] : runs.map(runOf)),
    );
  }

  function runOf(run: CheckRunView): HTMLElement {
    const t = text.runs;
    const { id, kind, at, result, isOurs, reason, pictures, shots, seen, steps, lost } = run;
    const title = `${dateTime(at)} ${t.kinds[kind]}: ${t.results[result ?? 'unfinished']}`;
    const names = new Map(seen.map((one) => [one.id, one.name]));
    const album = el('div', { className: 'shots' });
    const state = pictures && t.pictures[pictures];
    const open = async () => {
      await api.viewPictures(id);
      album.replaceChildren(
        note(t.warning),
        ...shots.map((shot) => shotOf(run, shot, names.get(shot.item ?? '') ?? null)),
      );
    };
    const failed = alertBox();
    return el(
      'article',
      { className: 'run' },
      el('h2', { textContent: title }),
      isOurs ? el('b', { textContent: t.ours }) : null,
      reason ? el('span', { textContent: `${t.reason}: ${t.reasons[reason] ?? reason}` }) : null,
      ...seen.map((one) =>
        el(
          'ul',
          {},
          el('li', {}, el('b', { textContent: one.name })),
          one.called ? null : el('li', { textContent: t.notCalled }),
          one.missed > 0 ? el('li', { textContent: t.missed(one.missed) }) : null,
          el('li', { textContent: t.change(t.scenes.bought, one.bought) }),
          el('li', { textContent: t.change(t.scenes.reopened, one.reopened) }),
          ...one.errors.map((error) => el('li', { textContent: `${t.error}: ${error}` })),
        ),
      ),
      lost.length > 0 ? el('span', { textContent: `${t.lost}: ${lost.join('、')}` }) : null,
      steps
        ? el(
            'details',
            {},
            el('summary', { textContent: t.steps }),
            el('code', { textContent: steps }),
          )
        : null,
      state ? note(state) : null,
      failed,
      shots.length > 0
        ? cells(
            button(t.open(shots.length), () => {
              open().catch((error: unknown) => {
                failed.textContent = reasonOf(error, text);
              });
            }),
          )
        : null,
      album,
    );
  }

  /** 1枚分。初めは小さくぼかして出し、押すと大きくする。写った文は開発者が書けるので、リンクにはしない。 */
  function shotOf(run: CheckRunView, shot: CheckShotView, name: string | null): HTMLElement {
    const t = text.runs;
    const label = [name, t.scenes[shot.scene], t.step(shot.step), shot.isMissed && t.isMissed]
      .filter(Boolean)
      .join(' ');
    const picture = el('img', {
      ...{ src: api.pictureUrl(run.id, shot.id), alt: label, className: 'hidden-shot' },
    });
    const figure = el(
      'figure',
      {},
      button('', () => {
        const isOpen = picture.classList.toggle('hidden-shot');
        figure.classList.toggle('large', !isOpen);
      }),
      el('figcaption', {}, label),
      action(t.remove, label, (reason) => api.removePicture(run.id, shot.id, reason)),
    );
    figure.querySelector('button')?.replaceChildren(picture);
    picture.onerror = () => picture.replaceWith(t.gone);
    return figure;
  }

  function stateOf(order: OperatorOrderView): string {
    const { refundMethod, returnedAmount, refused, refund, status } = order;
    const t = text.orders;
    if (returnedAmount !== null) return t.partlyReturned(money(returnedAmount), refund === 'rest');
    if (refundMethod) return t.refundedBy(t.methods[refundMethod]);
    if (refused) return t.notCharged(t.refused[refused]);
    return (refund && t.refundStates[refund]) ?? t.states[status] ?? status;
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
          timeCell(order.createdAt),
          order.name,
          order.gameName,
          fixed(order.isTest ? `${money(order.amount)}（${t.test}）` : money(order.amount)),
          el(
            'div',
            { className: 'stack' },
            el('span', { textContent: stateOf(order) }),
            order.country ? note(t.countries(order.country, order.cardCountry)) : null,
          ),
          code(order.id),
          cells(
            linkTo(text.members.title, `#/members/${order.memberId}`),
            order.refund === 'available' || order.refund === 'overdue'
              ? action(
                  order.refund === 'overdue' ? t.refundAgain : t.refund,
                  `${order.name} ${money(order.amount - (order.returnedAmount ?? 0))}`,
                  (reason) => api.refund(order.id, reason),
                )
              : null,
            order.canRefundOtherwise ? otherRefund(order) : null,
            order.cardStoppedBy
              ? action(t.allowCard, t.allowCardFor(order.cardStoppedBy), (reason) =>
                  api.allowCard(order.cardStoppedBy ?? '', reason),
                )
              : null,
            order.canRestore
              ? action(
                  t.restore,
                  `${order.name} ${money(order.returnedAmount ?? order.amount)}`,
                  (reason) => api.restoreShare(order.id, reason),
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
          const ready = game.seller === 'ready' ? t.selling : t.notReady;
          const state = game.closed ? t.closed : ready;
          return [
            game.name,
            game.sameBank.length === 0
              ? game.developerName
              : el(
                  'div',
                  { className: 'stack' },
                  el('span', { textContent: game.developerName }),
                  note(t.sameBank(game.sameBank)),
                ),
            stopped ? t.stopped(game.salesStoppedReason ?? '') : state,
            game.monthlySalesLimit === null ? t.noLimit : moneyCell(game.monthlySalesLimit),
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
    const isActive = member.status === 'active';
    const effects = isActive
      ? el(
          'div',
          {},
          el('ul', {}, ...t.suspendEffects.map((textContent) => el('li', { textContent }))),
          member.sellingGames.length > 0 && note(t.stillSelling),
          el(
            'ul',
            {},
            ...member.sellingGames.map((game) =>
              el('li', {}, linkTo(game.name, `#/games/${game.id}`)),
            ),
          ),
        )
      : note(t.resumeEffect);
    return page(
      t.title,
      null,
      search,
      table(t.columns, [
        [
          email,
          timeCell(member.createdAt),
          deleted ? t.deleted : isActive ? t.active : t.suspended,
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
            deleted
              ? null
              : action(
                  isActive ? t.suspend : t.resume,
                  id,
                  (reason) => api.setMember(id, !isActive, reason),
                  effects,
                ),
          ),
        ],
      ]),
    );
  }

  /** 承認の画面へ移る。理由は、署名を持って戻ってくるまで、このタブに控えておく。 */
  async function askApproval(
    { id, bankChangedAt }: OperatorPayoutView,
    reason: string,
  ): Promise<typeof KEEP> {
    const url = await api.askApproval(id, bankChangedAt);
    sessionStorage.setItem(`approval:${id}`, JSON.stringify({ reason, bankChangedAt }));
    open(url);
    return KEEP;
  }

  /** 承認の画面から、署名を持って戻ってきたところ。 */
  async function approvedPage(packed: string): Promise<HTMLElement> {
    const t = text.payouts;
    const signed = parse<SignedStatement>(unpack(packed));
    const id = parse<PayoutStatement>(signed?.statement ?? null)?.payoutId;
    const kept = id ? sessionStorage.getItem(`approval:${id}`) : null;
    if (!signed || !id || !kept) return page(t.title, toPayouts(), note(t.lost));
    await api.approvePayout(
      id,
      signed as SignedStatement,
      JSON.parse(kept) as Parameters<typeof api.approvePayout>[2],
    );
    sessionStorage.removeItem(`approval:${id}`);
    return page(t.approved, toPayouts(), note(t.waiting));
  }
  /** 上限を超えて待っている返金を、まとめて承認する画面。 */
  async function refundsPage(): Promise<HTMLElement> {
    const t = text.refunds;
    const { refunds, url } = await api.refunds();
    return page(
      t.title,
      null,
      note(t.lead),
      listing(
        t.columns,
        refunds.map(({ order, refunded, amount, loss, gameName, name, requestedAt }) => [
          ...[timeCell(requestedAt), name, gameName],
          refunded > 0 ? t.withReturned(money(amount), money(refunded)) : moneyCell(amount),
          loss > 0 ? el('b', { textContent: t.loss(money(loss)) }) : '',
          cells(linkTo(text.todos.openOrder, `#/orders/${order}`)),
        ]),
      ),
      url
        ? cells(
            action(t.approve, t.about(refunds.length), (reason) => {
              sessionStorage.setItem(REFUND_REASON, reason);
              open(url);
              return Promise.resolve(KEEP);
            }),
          )
        : null,
    );
  }

  /** 承認の画面から、返金の一覧への署名を持って戻ってきたところ。 */
  async function refundedPage(packed: string): Promise<HTMLElement> {
    const t = text.refunds;
    const signed = parse<SignedRefunds>(unpack(packed));
    const reason = sessionStorage.getItem(REFUND_REASON);
    const back = linkTo(t.title, '#/refunds');
    if (!signed || !reason) return page(t.title, back, note(t.lost));
    await api.approveRefunds(signed as SignedRefunds, reason);
    sessionStorage.removeItem(REFUND_REASON);
    return page(t.approved, back, note(t.waiting));
  }

  const toPayouts = () => linkTo(text.payouts.title, '#/payouts');

  async function payoutsPage(): Promise<HTMLElement> {
    const t = text.payouts;
    const { payouts, run, registerUrl } = await api.payouts();
    return page(
      t.title,
      linkTo(t.register, registerUrl),
      el('p', {
        className: !run || run.isStopped ? 'status bad' : 'note',
        textContent: run
          ? (run.isStopped ? t.stopped : t.checked)(dateTime(run.checkedAt))
          : t.neverChecked,
      }),
      listing(
        t.columns,
        payouts.map((payout) => [
          ...[timeCell(payout.createdAt), payout.developerName],
          moneyCell(payout.gross),
          payout.fee > 0 || payout.refundFees !== 0
            ? t.withFees(money(payout.amount), [
                ...(payout.fee > 0 ? [t.payoutFee(money(payout.fee))] : []),
                ...(payout.refundFees > 0 ? [t.returnFee(money(payout.refundFees))] : []),
                ...(payout.refundFees < 0 ? [t.returnFeeBack(money(-payout.refundFees))] : []),
              ])
            : moneyCell(payout.amount),
          payout.status !== 'paid' && (payout.hasStopped || payout.bank || payout.note)
            ? el(
                'div',
                { className: 'stack' },
                el('span', { textContent: t.states[payout.status] }),
                payout.hasStopped ? el('b', { textContent: t.hasStopped }) : null,
                payout.bank ? el('b', { textContent: t.banks[payout.bank] }) : null,
                payout.note ? el('b', { textContent: t.notes[payout.note] }) : null,
              )
            : t.states[payout.status],
          payout.status === 'paid'
            ? ''
            : payout.status === 'approved'
              ? note(t.waiting)
              : payout.account === 'ready' && payout.bank !== 'held'
                ? action(
                    { draft: t.approve, failed: t.retry }[payout.status],
                    `${payout.developerName} ${money(payout.amount)}`,
                    (reason) => askApproval(payout, reason),
                  )
                : payout.account === 'ready'
                  ? linkTo(text.todos.title, '#/')
                  : t.accountNotReady,
        ]),
      ),
    );
  }

  /** 国を1つ選び、開け閉めと覚え書きを変える。country がなければ、新しい国を足す。 */
  function changeCountry(country?: SaleCountryView): HTMLElement {
    const t = text.countries;
    const code = input('code', { required: true, maxLength: 2, pattern: '[A-Za-z]{2}' });
    const sells = input('sells', { type: 'checkbox', checked: country?.sells ?? false });
    const gacha = input('sellsGacha', { type: 'checkbox', checked: country?.sellsGacha ?? false });
    const conditions = input('conditions', { maxLength: 500, value: country?.conditions ?? '' });
    return action(
      country ? t.change : t.add,
      country ? country.name : t.newCountry,
      (reason) =>
        api.setCountry(
          country?.code ?? code.value.toUpperCase(),
          { sells: sells.checked, sellsGacha: gacha.checked, conditions: conditions.value },
          reason,
        ),
      el(
        'div',
        { className: 'form' },
        country ? null : field(t.code, code, t.codeHint),
        el('label', { className: 'check' }, sells, t.sells),
        el('label', { className: 'check' }, gacha, t.sellsGacha),
        field(t.conditions, conditions, t.conditionsHint),
      ),
    );
  }

  async function countriesPage(): Promise<HTMLElement> {
    const t = text.countries;
    const countries = await api.countries();
    return page(
      t.title,
      null,
      note(t.lead),
      cells(changeCountry()),
      listing(
        t.columns,
        countries.map((country) => [
          el('div', {}, country.name, code(country.code)),
          country.sells ? t.open : t.closed,
          country.sellsGacha ? t.open : t.closed,
          country.conditions,
          timeCell(country.updatedAt),
          cells(changeCountry(country)),
        ]),
      ),
    );
  }

  async function stopsPage(): Promise<HTMLElement> {
    const t = text.stops;
    const [stops, losses] = await Promise.all([api.stops(), api.losses()]);
    return page(
      t.title,
      null,
      note(t.lead),
      listing(
        t.columns,
        stops.map(({ target, since }) => {
          const { name, note: effect } = t.targets[target];
          return [
            ...[name, effect],
            since ? el('b', { textContent: t.stopped(dateTime(since)) }) : t.running,
            cells(
              action(since ? t.resume : t.stop, name, (reason) =>
                api.switchService(target, since !== null, reason),
              ),
            ),
          ];
        }),
      ),
      ...(losses ? lossLines(losses) : []),
    );
  }

  function lossLines({ reports, ...amounts }: LossView): HTMLElement[] {
    const t = text.stops.losses;
    return [
      el('h2', { textContent: t.title }),
      note(t.lead),
      listing(t.columns, [
        ...(['total', 'newcomers', 'today'] as const).map((name) => [
          t[name],
          moneyCell(amounts[name].sum),
          moneyCell(amounts[name].max),
        ]),
        [
          t.reports,
          t.reportCount(reports.count),
          t.reportLimits(reports.stopNewcomersAfter, reports.stopAllAfter),
        ],
      ]),
    ];
  }

  /** 止めたままにしないように、最初の画面にも出す。 */
  async function stopNotice(): Promise<HTMLElement | null> {
    const t = text.stops;
    const names = (await api.stops())
      .filter(({ since }) => since)
      .map(({ target }) => t.targets[target].name);
    if (names.length === 0) return null;
    return el(
      'p',
      { className: 'status bad' },
      el('b', { textContent: t.notice(names.join('、')) }),
      linkTo(t.title, '#/stops'),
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
          ...[timeCell(log.createdAt), t.who[log.by.kind](log.by.name ?? '')],
          t.actions[log.action] ?? log.action,
          el('div', {}, log.gameName ?? log.developerName ?? '', code(log.target)),
          describeLog(log),
        ]),
      ),
    );
  }

  const pages: Record<string, ((query: string) => Promise<HTMLElement>) | undefined> = {
    ...{ orders: ordersPage, games: gamesPage, members: membersPage },
    ...{ refunds: refundsPage, refunded: refundedPage },
    ...{ payouts: payoutsPage, approved: approvedPage, countries: countriesPage, stops: stopsPage },
    ...{ logs: logsPage, runs: runsPage },
  };

  window.addEventListener('hashchange', () => void show());
  void show();
}

/** 通報の一言を、開かずに見せる件数。 */
const NOTES_SHOWN = 5;

/** 申し立てで、人が見ることになったわけ。 */
const DISPUTES = ['second_dispute', 'disputed_after_refund'];

/** 買った人が使えないときの理由だけ。 */
const UNUSABLE = STOP_REASONS.filter(
  (reason) => reason !== 'kept_after_refund' && !isForbidden(reason),
);

/** 開発者のサイトは信用できないので、この画面とは切り離して開く。 */
const openGame = (siteUrl: string | null) =>
  siteUrl
    ? el('a', {
        ...{ className: 'button', href: siteUrl, textContent: text.todos.checks.open },
        ...{ target: '_blank', rel: 'noopener noreferrer' },
      })
    : null;

/** 自動の確認で記録した違い。ゲームに書かれた文なので、文字としてだけ出す。 */
function evidenceOf(evidence: Extract<TodoView, { kind: 'check' }>['evidence']) {
  if (evidence.length === 0) return null;
  const t = text.todos.checks;
  const lines = (label: string, found: string[]) =>
    el('li', { textContent: `${label}: ${found.join(' ／ ') || t.nothing}` });
  return el(
    'details',
    {},
    el('summary', { textContent: t.seen }),
    ...evidence.map(({ item, bought, reopened }) =>
      el(
        'ul',
        {},
        el('li', {}, el('b', { textContent: item })),
        lines(t.bought, bought),
        lines(t.reopened, reopened),
      ),
    ),
  );
}

/** 記録の中身を読める文にする。知らない項目も、隠さずにそのまま出す。 */
function describeLog({ detail }: OperatorLogView): string {
  const { fields, values, noLimit, refunds } = text.logs;
  const show = (key: string, value: unknown): string => {
    if (key === 'limit' && value === null) return noLimit;
    if (['amount', 'limit'].includes(key) && typeof value === 'number') return money(value);
    if (key === 'changes' && Array.isArray(value)) {
      return value.map((c: { product?: string }) => c.product ?? '').join('、');
    }
    if (key === 'sells' || key === 'sellsGacha') {
      return value === true ? text.countries.open : text.countries.closed;
    }
    if (key === 'refund') return value === true ? refunds.yes : refunds.no;
    if (key === 'method') return text.orders.methods[value as RefundMethod];
    if (key === 'letter') return text.todos.letters[value as string] ?? (value as string);
    if (Array.isArray(value)) return value.join('、');
    const plain = typeof value === 'string' ? value : JSON.stringify(value);
    return values[plain] ?? plain;
  };
  // データベースは項目の順番を覚えないので、読みやすい順に並べ直す。
  const order = Object.keys(fields);
  return Object.entries(detail)
    .filter(([key, value]) => (value !== null && value !== '') || key === 'limit')
    .sort(([a], [b]) => order.indexOf(a) - order.indexOf(b))
    .map(([key, value]) => `${fields[key] ?? key}: ${show(key, value)}`)
    .join(' / ');
}

/** 終わっても、画面を読み込み直さない。 */
const KEEP = Symbol('keep');

import { isForbidden, whyBroken, type OwnProductView } from '@game-api/contracts';
import { fixRequest } from '@game-api/sdk/fix';
import { exposedRequest, shownPath } from '@game-api/sdk/locked-guide';
import { alertBox, attempt, el } from '@game-api/window/dom';
import { api } from './api.ts';
import { text } from './text.ts';
import { button, copyButton, dateTime, field, input, onSubmit } from './ui.ts';

/** 売れない品の理由と、次にすること。することがなければ null。 */
export function checkNotice(
  gameId: string,
  product: OwnProductView,
  all: OwnProductView[],
  refresh: () => Promise<void>,
): HTMLElement | null {
  const { check, id, name, kind } = product;
  const items = product.kind === 'gacha' ? product.odds : product.grants;
  const t = text.check;
  if (!check) return null;
  const { state, reason, item, advice, note, pending, checkedAt, hasPassed, inReview } = check;
  const line = (textContent: string) => el('p', { textContent });

  const run = (section: HTMLElement, work: () => Promise<unknown>) => () =>
    void attempt(
      section,
      async () => {
        await work();
        await refresh();
      },
      text,
    );
  const recheckButton = (section: HTMLElement) =>
    button(
      t.again,
      run(section, () => api.recheck(gameId, id)),
    );

  if (state === 'hint') {
    const hint = input('hint', { required: true, maxLength: 200 });
    const form = el(
      'form',
      { className: 'trouble' },
      el('h2', { textContent: t.title(name, hasPassed) }),
      line(t.hint.detail),
      field(t.hint.label, hint, t.hint.example),
      alertBox(),
      el('div', { className: 'actions' }, button(t.hint.submit)),
    );
    onSubmit(form, async () => {
      await api.saveHint(gameId, id, hint.value);
      await refresh();
    });
    return form;
  }
  const files = check.unopened.map(shownPath);
  const isUnopened = files.length > 0 || note === 'file_unopened';
  // 確かめるのを待っているだけなら、一覧の「状態」で足りる。いつもと違うときだけ知らせる。
  if (state === 'review' || (state === 'waiting' && note)) {
    const section = el(
      'section',
      { className: 'trouble' },
      el('h2', { textContent: t.title(name, hasPassed) }),
      note && note !== 'file_unopened' ? line(t.notes[note]) : null,
      state === 'review' && !isUnopened ? line(t.reviewing) : null,
      isUnopened && !pending ? line(t.unopenedDetail(files, false)) : null,
      isUnopened && pending ? el('small', { textContent: t.pending }) : null,
      alertBox(),
    );
    // 自分で直せることがあるときだけ、押せるようにする。
    if (!pending && (isUnopened || (note && !['tomorrow', 'too_large'].includes(note)))) {
      section.append(el('div', { className: 'actions' }, recheckButton(section)));
    }
    return section;
  }
  const limitedNotice = (until: string) =>
    el(
      'section',
      { className: 'trouble mild' },
      el('h2', { textContent: t.limited(name) }),
      line((check.untilCause ? t.untilCauses[check.untilCause] : '') + t.until(dateTime(until))),
    );
  const fileNotice = (title: string, detail: string, copy: HTMLElement | null) => {
    const section = el(
      'section',
      { className: 'trouble mild' },
      el('h2', { textContent: title }),
      line(detail),
      pending ? el('small', { textContent: t.pending }) : null,
      alertBox(),
    );
    const again = recheckButton(section);
    again.disabled = pending;
    section.append(el('div', { className: 'actions' }, copy, again));
    return section;
  };
  const exposedNotice = () =>
    fileNotice(
      t.exposed(name),
      t.exposedDetail(check.exposed.map(shownPath)),
      copyButton(t.copyFix, exposedRequest(check.exposed), true),
    );
  const unopenedNotice = () => fileNotice(t.unopened(name), t.unopenedDetail(files, true), null);
  const keepNotice = () => {
    const request = fixRequest({ id, name, kind, items }, 'kept_after_refund', null, {
      isDoubt: true,
    });
    const section = el(
      'section',
      { className: 'trouble mild' },
      el('h2', { textContent: t.mayKeep(name) }),
      line(t.mayKeepDetail),
      alertBox(),
    );
    const dismiss = button(
      t.dismiss,
      run(section, () => api.dismissKeepNotice(gameId, id)),
    );
    section.append(
      el('div', { className: 'actions' }, copyButton(t.copyFix, request, true), dismiss),
    );
    return section;
  };
  // 重なったら、並べて出す。
  const mild = [
    ...(check.until ? [limitedNotice(check.until)] : []),
    ...(state === 'passed' && isUnopened ? [unopenedNotice()] : []),
    ...(state === 'passed' && check.exposed.length > 0 ? [exposedNotice()] : []),
    ...(check.mayKeep && !check.until ? [keepNotice()] : []),
  ];
  if (mild.length > 0) return el('div', { className: 'notices' }, ...mild);
  if (state !== 'broken' || !reason) return null;

  const selling = all.filter((other) => other.check?.state === 'passed').map((p) => p.name);
  const section = el(
    'section',
    { className: 'trouble' },
    el('h2', { textContent: t.title(name, hasPassed) }),
    line(whyBroken(reason, item) + (selling.length > 0 ? t.others(selling) : '')),
    advice ? line(t.advice(advice)) : null,
    el('small', {
      textContent: pending
        ? t.pending
        : checkedAt && reason !== 'keys_lost'
          ? t.checked(dateTime(checkedAt), check.byPerson)
          : '',
    }),
    note && !pending ? line(t.notes[note]) : null,
    check.oldFiles.length > 0 && !pending ? line(t.oldFiles(check.oldFiles.map(shownPath))) : null,
    inReview ? line(t.reviewing) : null,
    alertBox(),
  );
  const again = recheckButton(section);
  again.disabled = pending;
  section.append(
    el(
      'div',
      { className: 'actions' },
      // 鍵を失くしたのは運営なので、ゲームを直す文も、「動いている」と返すボタンも出さない。
      ['page_unreachable', 'keys_lost'].includes(reason) || (reason === 'operator' && !advice)
        ? null
        : copyButton(
            t.copyFix,
            fixRequest({ id, name, kind, items }, reason, item, {
              ...{ advice, byPerson: check.byPerson },
            }),
            true,
          ),
      again,
      inReview || reason === 'keys_lost'
        ? null
        : button(
            isForbidden(reason) ? t.objectToBan : t.object,
            run(section, () => api.objectToCheck(gameId, id)),
          ),
    ),
  );
  return section;
}

import { whyBroken, type OwnProductView } from '@game-api/contracts';
import { fixRequest } from '@game-api/sdk/fix';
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
  const { state, reason, item, note, pending, checkedAt, hasPassed, inReview } = check;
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
      { className: 'check' },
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
  // 確かめるのを待っているだけなら、一覧の「状態」で足りる。いつもと違うときだけ知らせる。
  if (state === 'review' || (state === 'waiting' && note)) {
    const section = el(
      'section',
      { className: 'check' },
      el('h2', { textContent: t.title(name, hasPassed) }),
      note ? line(t.notes[note]) : null,
      state === 'review' ? line(t.reviewing) : null,
      alertBox(),
    );
    // 自分で直せることがあるときだけ、押せるようにする。
    if (!pending && note && !['tomorrow', 'too_large'].includes(note)) {
      section.append(el('div', { className: 'actions' }, recheckButton(section)));
    }
    return section;
  }
  if (check.until) {
    return el(
      'section',
      { className: 'check' },
      el('h2', { textContent: t.limited(name) }),
      line(t.until(dateTime(check.until))),
    );
  }
  if (state !== 'broken' || !reason) return null;

  const selling = all.filter((other) => other.check?.state === 'passed').map((p) => p.name);
  const section = el(
    'section',
    { className: 'check' },
    el('h2', { textContent: t.title(name, hasPassed) }),
    line(whyBroken(reason, item) + (selling.length > 0 ? t.others(selling) : '')),
    el('small', {
      textContent: pending ? t.pending : checkedAt ? t.checked(dateTime(checkedAt)) : '',
    }),
    note && !pending ? line(t.notes[note]) : null,
    inReview ? line(t.reviewing) : null,
    alertBox(),
  );
  const again = recheckButton(section);
  again.disabled = pending;
  section.append(
    el(
      'div',
      { className: 'actions' },
      ['operator', 'page_unreachable'].includes(reason)
        ? null
        : copyButton(t.copyFix, fixRequest({ id, name, kind, items }, reason, item), true),
      again,
      inReview
        ? null
        : button(
            t.object,
            run(section, () => api.objectToCheck(gameId, id)),
          ),
    ),
  );
  return section;
}

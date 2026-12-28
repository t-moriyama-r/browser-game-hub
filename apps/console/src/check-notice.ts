import type { OwnProductView } from '@game-api/contracts';
import { SDK_GLOBAL } from '@game-api/sdk/service';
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
  const { check, id, name } = product;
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
    if (!pending && note && note !== 'tomorrow') {
      section.append(el('div', { className: 'actions' }, recheckButton(section)));
    }
    return section;
  }
  if (state !== 'broken' || !reason) return null;

  const selling = all.filter((other) => other.check?.state === 'passed').map((p) => p.name);
  const section = el(
    'section',
    { className: 'check' },
    el('h2', { textContent: t.title(name, hasPassed) }),
    line(t.detail(reason, item) + (selling.length > 0 ? t.others(selling) : '')),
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
        : copyButton(t.copyFix, howToFix(product, reason, item), true),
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

/** 開発者が、自分の AI にそのまま貼る文。どの文もこちらで書いたもので、確かめた AI の文は混ぜない。 */
function howToFix(product: OwnProductView, reason: string, item: string | null): string {
  const { id, name, kind } = product;
  const items = product.kind === 'gacha' ? product.odds : product.grants;
  const call = kind === 'gacha' ? `${SDK_GLOBAL}.gacha('${id}')` : `${SDK_GLOBAL}.buy('${id}')`;
  const load = `ページを開いたときに ${SDK_GLOBAL}.items() を呼び、一覧に入っている品の効き目を付ける`;
  const fixes: Record<string, string | undefined> = {
    not_called: `「${name}」を買うボタンを押したら、${call} が呼ばれるようにする。ID の書き間違いも見る`,
    no_effect: `${call} の結果を受け取ったら、「${name}」の効き目をすぐに付ける。${load}`,
    lost_on_reload: `${load}。コードの中の品の ID が、${SDK_GLOBAL}.items() の id と1文字も違わないかを見る`,
    prize_missing: `${item ? `「${item}」` : '出た品'}を持っているときに、ゲームに出るようにする。コードの中の品の ID が、${SDK_GLOBAL}.items() の id と1文字も違わないかを見る`,
    differs_from_name: `「${name}」という名前から受け取れるとおりの効き目にする`,
    hidden_condition: `「${name}」を持っていれば、ほかの条件がなくても、すぐに効くようにする`,
    script_error: `「${name}」を買ったあとと、持っている状態でページを開いたときに、コンソールに出るエラーをなくす`,
  };
  return [
    `ゲームで売っている「${name}」(ID: ${id})が、買っても正しく動いていません。直してください。`,
    '',
    `起きていること: ${text.check.detail(reason, item)}`,
    `直すところ: ${fixes[reason] ?? load}`,
    '',
    `正しい ID は次のとおりです。コードの中の ID を、これと1文字も違わないようにしてください。品は名前ではなく ID で見分けてください。`,
    `- 商品「${name}」: ${id}`,
    ...items.map(
      (one) => `- ${kind === 'gacha' ? '出る品' : '買うと付く品'}「${one.name}」: ${one.id}`,
    ),
    '',
    '直したら、次の3つを確かめてください。',
    '1. 買う前と買った直後で、ゲームの動きか見た目が変わる',
    '2. ページを開き直しても、「買ったものを戻す」を押さずに、効き目が残っている',
    `3. 効き目が「${name}」という名前のとおりになっている`,
    '',
    'ほかの部分は変えないでください。確認の結果をごまかすコードや文は書かないでください。',
  ].join('\n');
}

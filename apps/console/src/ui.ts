import { el, submit } from '@game-api/window/dom';
import { cleanName } from '@game-api/contracts/names';
import { ApiError } from './call.ts';
import { text } from './text.ts';

type InputProps = NonNullable<Parameters<typeof el<'input'>>[1]>;

export const input = (name: string, props: InputProps) => el('input', { name, ...props });

/** onclick を省くと、フォームを送る目立つボタンになる。 */
export const button = (label: string, onclick?: () => void) =>
  el('button', {
    ...{ className: onclick ? 'button' : 'button primary', textContent: label },
    ...(onclick ? { type: 'button' as const, onclick } : { type: 'submit' as const }),
  });

export const field = (label: string, control: HTMLElement, hint?: string) =>
  el(
    'label',
    { className: 'field' },
    el('span', { textContent: label }),
    control,
    hint ? el('span', { className: 'hint', textContent: hint }) : null,
  );

export const linkTo = (label: string, hash: string, className = 'button') =>
  el('a', { className, href: hash, textContent: label });

/** 上に題と主なボタンを置いた、1ページぶん。 */
export const page = (title: string, action: Node | null, ...children: (Node | null)[]) =>
  el(
    'section',
    { className: 'page' },
    el('header', { className: 'between' }, el('h1', { textContent: title }), action),
    ...children,
  );

/** content に関数を渡すと、押したときの内容を写す。 */
export function copyButton(
  label: string,
  content: string | (() => string),
  primary = false,
): HTMLButtonElement {
  const node = button(label, () => {
    void navigator.clipboard
      .writeText(typeof content === 'string' ? content : content())
      .then(() => {
        node.textContent = text.copied;
        setTimeout(() => (node.textContent = label), 2_000);
      });
  });
  if (primary) node.classList.add('primary');
  return node;
}

/** コードと、写すボタン。 */
export const codeBlock = (title: string, code: string) =>
  el(
    'section',
    { className: 'code' },
    el(
      'header',
      { className: 'between' },
      el('h2', { textContent: title }),
      copyButton(text.copyCode, code),
    ),
    el('pre', { textContent: code }),
  );

/** フォームが送られたときの処理を決める。 */
export function onSubmit(form: HTMLFormElement, work: () => Promise<void>): void {
  form.onsubmit = (event) => {
    event.preventDefault();
    form.querySelector('.name-offer')?.remove();
    const tried = async () => {
      try {
        await work();
      } catch (error) {
        if (error instanceof ApiError) offerNames(form, error);
        throw error;
      }
    };
    void submit(form, tried, text);
  };
}

/** 使えない名前を断られたら、使える名前に直すボタンを出す。 */
function offerNames(form: HTMLFormElement, { names }: ApiError): void {
  const fixes = [...form.querySelectorAll('input')].flatMap((field) => {
    const found = names.find(({ name }) => name === cleanName(field.value));
    return found?.suggestion ? [{ field, name: found.name, suggestion: found.suggestion }] : [];
  });
  if (fixes.length === 0) return;
  const offer = button(text.useName, () => {
    for (const { field, name, suggestion } of fixes) {
      // 断られたあとに、自分で書き直した名前には触れない。
      if (cleanName(field.value) !== name) continue;
      field.value = suggestion;
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const alert = form.querySelector('[role=alert]');
    // ほかにも直す名前が残っていれば、わけを消さない。
    if (alert && names.every(({ suggestion }) => suggestion)) alert.textContent = '';
    // 閉じた中の欄には、フォーカスを移せない。
    fixes[0]?.field.closest('details')?.setAttribute('open', '');
    fixes[0]?.field.focus();
    offer.remove();
  });
  offer.classList.add('name-offer');
  form.querySelector('[role=alert]')?.after(offer);
}

export const dateTime = (iso: string) =>
  new Date(iso).toLocaleString('ja-JP', { dateStyle: 'medium', timeStyle: 'short' });

/** 今日なら時刻だけ、ほかの日なら日付も。 */
export const clock = (iso: string) => {
  const at = new Date(iso);
  return at.toDateString() === new Date().toDateString()
    ? at.toLocaleTimeString('ja-JP', { timeStyle: 'short' })
    : dateTime(iso);
};

/** 途中で折ると読み違える、金額や日時。 */
export const fixed = (textContent: string) => el('span', { className: 'fixed', textContent });

/** 狭い画面では、1行ずつ縦に並べ、列の名前を値の横に出す。 */
export const table = (columns: string[], rows: (Node | string)[][]) =>
  el(
    'table',
    {},
    el(
      'thead',
      {},
      el('tr', {}, ...columns.map((textContent) => el('th', { scope: 'col', textContent }))),
    ),
    el(
      'tbody',
      {},
      ...rows.map((cells) =>
        el(
          'tr',
          {},
          ...cells.map((cell, i) => el('td', { data: { label: columns[i] ?? '' } }, cell)),
        ),
      ),
    ),
  );

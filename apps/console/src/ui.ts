import { el, submit } from '@game-api/window/dom';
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
      copyButton(text.copy, code),
    ),
    el('pre', { textContent: code }),
  );

/** フォームが送られたときの処理を決める。 */
export function onSubmit(form: HTMLFormElement, work: () => Promise<void>): void {
  form.onsubmit = (event) => {
    event.preventDefault();
    void submit(form, work, text);
  };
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

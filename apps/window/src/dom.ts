/** 画面を作る小さな道具。文字はすべて textContent で入れるので、名前に HTML が入っていても動かない。 */
type Child = Node | string | null | false;
type Props<K extends keyof HTMLElementTagNameMap> = Partial<
  Omit<HTMLElementTagNameMap[K], 'style' | 'children'>
> & { aria?: Record<string, string>; data?: Record<string, string> };

export function el<K extends keyof HTMLElementTagNameMap>(
  name: K,
  { aria = {}, data = {}, ...props }: Props<K> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(name);
  // 足りない所は submit が知らせる。ブラウザの吹き出しは、ブラウザの言葉で出てしまう。
  if (node instanceof HTMLFormElement) node.noValidate = true;
  Object.assign(node, props);
  for (const [key, value] of Object.entries(aria)) node.setAttribute(`aria-${key}`, value);
  Object.assign(node.dataset, data);
  node.append(...children.filter((child) => child !== null && child !== false));
  return node;
}

export const primary = (label: string, onclick?: () => void) =>
  el('button', {
    ...{ className: 'button primary', textContent: label },
    ...(onclick ? { type: 'button' as const, onclick } : { type: 'submit' as const }),
  });

export const secondary = (label: string, onclick: () => void) =>
  el('button', { className: 'button', type: 'button', textContent: label, onclick });

export const textButton = (label: string, onclick: () => void) =>
  el('button', { className: 'link', type: 'button', textContent: label, onclick });

export const note = (...lines: Child[]) => el('p', { className: 'note' }, ...lines);

export const heading = (title: string, lead?: string) =>
  el(
    'header',
    { className: 'heading' },
    el('h1', { textContent: title }),
    lead ? el('p', { textContent: lead }) : null,
  );

/** どの画面でも要る文。 */
export interface ScreenMessages {
  failed: string;
  offline: string;
  /** 欄の書き方が違うとき。label は欄の名前。 */
  invalid: Record<
    'missing' | 'unchecked' | 'email' | 'url' | 'other',
    (label: string) => string
  > & {
    range: (label: string, min: string, max: string) => string;
  };
}

/** 欄の名前。前後に付いた説明は入れない。 */
function labelOf(input: HTMLInputElement): string {
  if (input.ariaLabel) return input.ariaLabel;
  const label = input.closest('label');
  const text = input.type === 'checkbox' ? label?.textContent : label?.firstChild?.textContent;
  return text?.trim() ?? '';
}

function whatIsWrong(input: HTMLInputElement, text: ScreenMessages['invalid']): string {
  const { valueMissing, typeMismatch, rangeUnderflow, rangeOverflow } = input.validity;
  const label = labelOf(input);
  if (valueMissing) return input.type === 'checkbox' ? text.unchecked(label) : text.missing(label);
  if (typeMismatch && input.type === 'email') return text.email(label);
  if (typeMismatch && input.type === 'url') return text.url(label);
  if ((rangeUnderflow || rangeOverflow) && input.type === 'number') {
    return text.range(label, input.min, input.max);
  }
  return text.other(label);
}

/** 画面に出す誤り。言葉を替えたら、その言葉で言い直せるように、文の作り方を持つ。 */
export class SaidError extends Error {
  readonly say: () => string;

  constructor(say: () => string) {
    super(say());
    this.say = say;
  }
}

/** 送り終わったときに、画面に出す出来事。 */
export const SETTLED = 'settled';

/** 押された処理の間、画面のボタンを止める。失敗したら理由を出し、もう一度押せるように戻す。 */
export async function attempt(
  screen: HTMLElement,
  work: () => Promise<void>,
  text: ScreenMessages,
): Promise<void> {
  const controls = screen.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input');
  const before = [...controls].map((control) => control.disabled);
  const alert = screen.querySelector('[role=alert]');
  if (alert) alert.textContent = '';
  controls.forEach((control) => (control.disabled = true));
  screen.ariaBusy = 'true';
  try {
    await work();
  } catch (error) {
    if (alert) {
      alert.textContent = reasonOf(error, text);
    }
  } finally {
    screen.ariaBusy = 'false';
    controls.forEach((control, index) => (control.disabled = before[index] ?? false));
    screen.dispatchEvent(new Event(SETTLED));
  }
}

/** フォームが送られたとき。欄に足りない所があれば、先に知らせる。 */
export async function submit(
  form: HTMLFormElement,
  work: () => Promise<void>,
  text: ScreenMessages,
): Promise<void> {
  const wrong = [...form.querySelectorAll('input')].find((input) => !input.validity.valid);
  const alert = form.querySelector('[role=alert]');
  if (!wrong || !alert) return attempt(form, work, text);
  alert.textContent = whatIsWrong(wrong, text.invalid);
  wrong.focus();
}

/** 画面に出す理由。通信できないときに fetch が投げるのは TypeError で、文は英語になっている。 */
export function reasonOf(error: unknown, text: ScreenMessages): string {
  if (!(error instanceof Error)) return text.failed;
  if (error instanceof SaidError) return error.say();
  return error.name === 'TypeError' ? text.offline : error.message;
}

export const alertBox = () => el('p', { className: 'alert', role: 'alert' });

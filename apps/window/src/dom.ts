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

/** 押された処理の間、画面のボタンを止める。失敗したら理由を出し、もう一度押せるように戻す。 */
export async function attempt(
  screen: HTMLElement,
  work: () => Promise<void>,
  text: { failed: string; offline: string },
): Promise<void> {
  const controls = screen.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input');
  const before = [...controls].map((control) => control.disabled);
  const alert = screen.querySelector('[role=alert]');
  if (alert) alert.textContent = '';
  controls.forEach((control) => (control.disabled = true));
  try {
    await work();
  } catch (error) {
    if (alert) {
      alert.textContent = reasonOf(error, text);
    }
  } finally {
    controls.forEach((control, index) => (control.disabled = before[index] ?? false));
  }
}

/** 画面に出す理由。通信できないときに fetch が投げるのは TypeError で、文は英語になっている。 */
export function reasonOf(error: unknown, text: { failed: string; offline: string }): string {
  if (!(error instanceof Error)) return text.failed;
  return error.name === 'TypeError' ? text.offline : error.message;
}

export const alertBox = () => el('p', { className: 'alert', role: 'alert' });

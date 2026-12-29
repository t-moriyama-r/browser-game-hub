import { screenLanguage, sendWhenFree, type BusyReason } from '@game-api/sdk/host';
import { el, textButton } from './dom.ts';
import type { WindowText } from './text.ts';

/** 空くのを待つ長さ。これより長いと、待っている間にゲームのほうが閉じられる。 */
const WAIT_MS = 2 * 60_000;

/** 待っている依頼の、やめ方。同時にいくつ待っても、出す知らせは1つにする。 */
const waiting = new Set<() => void>();
let notice: HTMLElement | null = null;

/** 待っている間に言葉を替えられることがあるので、送り直すたびに、いまの言葉で書き直す。 */
function show({ waiting: messages, stop }: WindowText['crowd'], reason: BusyReason): void {
  const message = messages[reason];
  if (notice?.dataset.message === message) return;
  const button = textButton(stop, () => {
    button.disabled = true;
    waiting.forEach((leave) => leave());
  });
  const next = el('p', { className: 'crowd', role: 'status', data: { message } }, message, button);
  if (notice) notice.replaceWith(next);
  else (document.querySelector('main') ?? document.body).before(next);
  notice = next;
}

/** 混んでいれば、そのことを出して、空くまで送り直す。本人はいつでもやめられる。 */
export async function whenFree(
  send: () => Promise<Response>,
  { crowd }: Pick<WindowText, 'crowd'>,
): Promise<Response> {
  let leave = () => {};
  /** やめると false になる。送り直した答えを待つ間に押されても、次は待たない。 */
  const left = new Promise<boolean>((resolve) => (leave = () => resolve(false)));
  const pause = (ms: number, reason: BusyReason) => {
    waiting.add(leave);
    show(crowd, reason);
    return Promise.race([left, new Promise<boolean>((done) => setTimeout(done, ms, true))]);
  };
  try {
    return await sendWhenFree(send, { forMs: WAIT_MS, lang: screenLanguage, pause });
  } finally {
    waiting.delete(leave);
    if (waiting.size === 0) {
      notice?.remove();
      notice = null;
    }
  }
}

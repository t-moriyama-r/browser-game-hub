import { screenLanguage, sendWhenFree } from '@game-api/sdk/host';
import { el, textButton } from './dom.ts';
import type { WindowText } from './text.ts';

/** 空くのを待つ長さ。これより長いと、待っている間にゲームのほうが閉じられる。 */
const WAIT_MS = 2 * 60_000;

/** 待っている依頼の、やめ方。同時にいくつ待っても、出す知らせは1つにする。 */
const waiting = new Set<() => void>();
let notice: HTMLElement | null = null;

function show({ waiting: message, stop }: WindowText['crowd']): void {
  if (notice) return;
  const giveUp = () => waiting.forEach((leave) => leave());
  notice = el('p', { className: 'crowd', role: 'status' }, message, textButton(stop, giveUp));
  (document.querySelector('main') ?? document.body).before(notice);
}

/** 混んでいれば、そのことを出して、空くまで送り直す。本人はいつでもやめられる。 */
export async function whenFree(
  send: () => Promise<Response>,
  { crowd }: Pick<WindowText, 'crowd'>,
): Promise<Response> {
  let leave = () => {};
  /** やめると false になる。送り直した答えを待つ間に押されても、次は待たない。 */
  const left = new Promise<boolean>((resolve) => (leave = () => resolve(false)));
  const pause = (ms: number) => {
    waiting.add(leave);
    show(crowd);
    return Promise.race([left, new Promise<boolean>((done) => setTimeout(done, ms, true))]);
  };
  try {
    return await sendWhenFree(send, { forMs: WAIT_MS, lang: screenLanguage(), pause });
  } finally {
    waiting.delete(leave);
    if (waiting.size === 0) {
      notice?.remove();
      notice = null;
    }
  }
}

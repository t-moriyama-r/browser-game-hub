import type { GameGuideView } from '@game-api/contracts';
import { alertBox, attempt, el, note } from '@game-api/window/dom';
import { text } from './text.ts';
import { button, copyButton } from './ui.ts';

const t = text.handOver;
const SVG = 'http://www.w3.org/2000/svg';

/** 手順の絵。線だけで描く。 */
const DRAWINGS = {
  copy: 'M9 9h11v12H9z M5 15H4V3h11v2',
  paste: 'M4 4h16v12H10l-5 4v-4H4z M8 8h8 M8 12h5',
  open: 'M7 2h10v20H7z M9.5 12l2 2 3.5-4',
};

function drawing(name: keyof typeof DRAWINGS): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', DRAWINGS[name]);
  svg.append(path);
  return svg;
}

/** AI に貼る2行。頼みごとは開発者の言葉で書き、くわしいことは URL の先に置く。 */
export const requestOf = ({ url }: GameGuideView): string => `${t.request}\n${url}`;

interface HandOverOptions {
  guide: GameGuideView;
  /** 販売が止まっている間は、URL を開いても説明が出ないので、丸ごと渡す。 */
  isStopped: boolean;
  /** 売っている商品がまだ1つもない。売るものから、AI に決めてもらう。 */
  isNew: boolean;
  read: () => Promise<GameGuideView>;
  renew: () => Promise<GameGuideView>;
  /** 作り直しが終わったとき。うまくいかなかったときも呼ぶ。 */
  onSettled: () => void;
}

/** ゲームを作っている AI に、組み込みを頼む所。 */
export function handOver({
  guide,
  isStopped,
  isNew,
  read,
  renew,
  onSettled,
}: HandOverOptions): HTMLElement {
  let current = guide;
  /** いまの URL が分からない。分かるまでは、丸ごと渡す。 */
  let isUnknown = false;
  const step = (name: keyof typeof DRAWINGS, words = t.steps[name]) =>
    el('li', {}, drawing(name), el('span', { textContent: words }));
  const request = el('pre', { textContent: requestOf(current) });
  const said = el('p', { className: 'note', role: 'status' });

  const replaceUrl = async () => {
    try {
      const before = current.url;
      current = await renew().catch(async (error: unknown) => {
        // 新しくなったのに、返事だけが届かないことがある。使えない URL を見せたままにしない。
        isUnknown = true;
        const now = await read().catch(() => null);
        if (!now) throw new Error(t.renewUnknown, { cause: error });
        isUnknown = false;
        if (now.url === before) throw error;
        return now;
      });
      isUnknown = false;
      said.textContent = t.renewed;
    } finally {
      request.hidden = isUnknown;
      request.textContent = requestOf(current);
      onSettled();
    }
  };

  // 売るものから決めてもらう説明は、日本語のものしかない。
  const english = isNew ? null : copyButton(t.copyAllEnglish, () => current.text.en);
  const more = isStopped
    ? [note(t.stopped), english && el('div', { className: 'actions' }, english)]
    : [
        request,
        note(isNew ? t.againNew : t.again),
        el(
          'details',
          {},
          el('summary', { textContent: t.closed }),
          note(t.closedNote),
          el(
            'div',
            { className: 'actions' },
            copyButton(t.copyAll, () => current.text.ja),
            english,
          ),
        ),
        el(
          'details',
          {},
          el('summary', { textContent: t.renew }),
          note(t.renewNote),
          button(t.renew, () => {
            said.textContent = '';
            void attempt(section, replaceUrl, text);
          }),
          said,
        ),
      ];
  const section = el(
    'section',
    { className: 'code ai' },
    el('h2', { textContent: isNew ? t.titleNew : t.title }),
    el(
      'ol',
      { className: 'hand-over-steps' },
      step('copy'),
      step('paste'),
      step('open', isNew ? t.steps.openNew : t.steps.open),
    ),
    copyButton(t.copy, () => (isStopped || isUnknown ? current.text.ja : requestOf(current)), true),
    ...more,
    alertBox(),
  );
  return section;
}

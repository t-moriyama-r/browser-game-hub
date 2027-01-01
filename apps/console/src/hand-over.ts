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
  tryOut: 'M7 2h10v20H7z M9.5 12l2 2 3.5-4',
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

/** ゲームを作っている AI に、組み込みを頼む所。 */
export function handOver(
  guide: GameGuideView,
  renew: () => Promise<GameGuideView>,
  isRenewed = false,
): HTMLElement {
  const step = (name: keyof typeof DRAWINGS) =>
    el('li', {}, drawing(name), el('span', { textContent: t.steps[name] }));
  const section = el(
    'section',
    { className: 'code ai' },
    el('h2', { textContent: t.title }),
    el('ol', { className: 'hand-over-steps' }, step('copy'), step('paste'), step('tryOut')),
    copyButton(t.copy, requestOf(guide), true),
    el('pre', { textContent: requestOf(guide) }),
    note(t.again),
    el(
      'details',
      {},
      el('summary', { textContent: t.closed }),
      note(t.closedNote),
      el(
        'div',
        { className: 'actions' },
        copyButton(t.copyAll, guide.text.ja),
        copyButton(t.copyAllEnglish, guide.text.en),
      ),
    ),
    el(
      'details',
      { open: isRenewed },
      el('summary', { textContent: t.renew }),
      note(isRenewed ? t.renewed : t.renewNote),
      button(
        t.renew,
        () =>
          void attempt(
            section,
            async () => section.replaceWith(handOver(await renew(), renew, true)),
            text,
          ),
      ),
    ),
    alertBox(),
  );
  return section;
}

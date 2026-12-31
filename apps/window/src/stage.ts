import type { SignInProvider, Words } from '@game-api/contracts';
import { SETTLED } from './dom.ts';

export interface WindowConfig {
  serviceName: Words;
  /** ボタンを出す SSO。この順に並べる。 */
  providers: SignInProvider[];
  links: { terms: string; privacy: string; seller: string };
}

/** 画面を1つずつ出す場所。小窓ではページ全体、一覧ではゲームに重ねた枠になる。 */
export interface Stage {
  /** render が返した画面を出し、done が呼ばれるまで待つ。 */
  show<T>(
    render: (done: (result: T) => void) => HTMLElement,
    /** 作り直せない画面。よその部品を中に出しているときに付ける。 */
    options?: { fixed?: boolean },
  ): Promise<T>;
  /** いまの画面を作り直す。言葉を替えたときに使う。入れた文字は残す。送っている間は、送り終わってから作り直す。 */
  redraw(): void;
}

/** 本人が文字を入れる欄。 */
const TYPED = 'input[name]:not([type=radio]):not([type=checkbox])';

const alertOf = (screen: HTMLElement) => screen.querySelector('[role=alert]');

export function createStage(
  root: HTMLElement,
  {
    onOpen,
    onClose,
  }: { onOpen?: (options: { fixed: boolean }) => void; onClose?: () => void } = {},
): Stage {
  let redraw = () => {};
  return {
    show: (render, { fixed = false } = {}) =>
      new Promise((resolve) => {
        let screen: HTMLElement;
        let isStale = false;
        const draw = () => {
          isStale = false;
          screen = render((result) => {
            // 次の画面に替わっていれば、消さない。
            if (screen.parentNode === root) root.replaceChildren();
            onClose?.();
            resolve(result);
          });
          root.replaceChildren(screen);
          screen.addEventListener(SETTLED, () => {
            // 済んで次の画面に替わっていれば、そちらは作り直さない。
            if (isStale && screen.parentNode === root) redraw();
          });
          // 印の付いたものか、最初の欄から始める。
          screen.querySelector<HTMLElement>('[data-focus], input:not([type=radio])')?.focus();
        };
        draw();
        onOpen?.({ fixed });
        redraw = () => {
          // 送っている間に作り直すと、もう一度押せてしまい、返事も見えない。
          const isBusy = screen.ariaBusy === 'true';
          if (fixed || screen.parentNode !== root) return;
          if (isBusy) {
            isStale = true;
            return;
          }
          // 送り終わるまで待っていたなら、いま出たばかりの誤りも残す。
          const reason = isStale ? alertOf(screen)?.textContent : null;
          const typed = [...screen.querySelectorAll<HTMLInputElement>(TYPED)];
          draw();
          for (const { name, value } of typed) {
            const input = screen.querySelector<HTMLInputElement>(`input[name="${name}"]`);
            if (input) input.value = value;
          }
          const alert = alertOf(screen);
          if (alert && reason) alert.textContent = reason;
        };
      }),
    redraw: () => redraw(),
  };
}

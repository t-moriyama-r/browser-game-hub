export interface WindowConfig {
  serviceName: string;
  /** Google でのログインを出すか。 */
  google: boolean;
  links: { terms: string; privacy: string; seller: string };
}

/** 画面を1つずつ出す場所。小窓ではページ全体、一覧ではゲームに重ねた枠になる。 */
export interface Stage {
  /** render が返した画面を出し、done が呼ばれるまで待つ。 */
  show<T>(render: (done: (result: T) => void) => HTMLElement): Promise<T>;
}

export function createStage(
  root: HTMLElement,
  { onOpen, onClose }: { onOpen?: () => void; onClose?: () => void } = {},
): Stage {
  return {
    show: (render) =>
      new Promise((resolve) => {
        const screen = render((result) => {
          // 次の画面に替わっていれば、消さない。
          if (screen.parentNode === root) root.replaceChildren();
          onClose?.();
          resolve(result);
        });
        root.replaceChildren(screen);
        onOpen?.();
        // 印の付いたものか、最初の欄から始める。
        screen.querySelector<HTMLElement>('[data-focus], input:not([type=radio])')?.focus();
      }),
  };
}

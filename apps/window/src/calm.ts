/** 押した勢いのまま、気づかずに払ってしまうのを防ぐ。Firefox が大事な確認の画面で待つ長さと同じ。仮の値。 */
const CALM_MS = 1_000;
const LOOK_MS = 100;
/** ボタンを押せるキー。 */
const PRESSING = ['Enter', 'NumpadEnter', 'Space'];

/**
 * 画面が手前にあり、何も押さないまま1秒たったら、押せるようにしてよいと伝える。その間に押されたら数え直す。
 * 後ろに回ったら押せない状態に戻し、手前に戻ってから数え直す。画面が消えると、ひとりでに終わる。
 */
export function watchCalm(screen: HTMLElement, onChange: (isCalm: boolean) => void): void {
  /** 押したまま離していない、キーや指。 */
  const held = new Set<string>();
  let since = performance.now();
  let isCalm = false;
  const down = (what: string) => {
    held.add(what);
    since = performance.now();
  };
  const up = (what: string) => {
    held.delete(what);
    since = performance.now();
  };
  const listeners = new AbortController();
  const on = <K extends keyof WindowEventMap>(type: K, run: (event: WindowEventMap[K]) => void) =>
    window.addEventListener(type, run, { capture: true, signal: listeners.signal });
  on('keydown', ({ code, metaKey }) => {
    // Mac では、⌘ と一緒に押したキーを離しても、知らせが来ない。数え直すだけにする。
    if (PRESSING.includes(code) && !metaKey) down(code);
    else up(code);
  });
  on('keyup', ({ code }) => up(code));
  on('pointerdown', ({ pointerId }) => down(String(pointerId)));
  on('pointerup', ({ pointerId }) => up(String(pointerId)));
  on('pointercancel', ({ pointerId }) => up(String(pointerId)));
  on('click', () => (since = performance.now()));

  const look = () => {
    if (!screen.isConnected) {
      clearInterval(timer);
      listeners.abort();
      return;
    }
    // blur の知らせは、中に出した決済会社の欄を押したときにも届く。ここでは、いまの状態を聞く。
    if (!document.hasFocus()) {
      held.clear();
      since = performance.now();
      if (isCalm) onChange((isCalm = false));
    } else if (!isCalm && held.size === 0 && performance.now() - since >= CALM_MS) {
      onChange((isCalm = true));
    }
  };
  const timer = setInterval(look, LOOK_MS);
  // 後ろにある画面の時計は遅れるので、回ったときにも見る。
  on('blur', () => setTimeout(look));
}

import { alertBox, attempt, el, SaidError, type ScreenMessages } from '@game-api/window/dom';
import { call } from './call.ts';
import { button } from './ui.ts';

/** ログアウトのボタン。できなければ、まだログインしていることを出す。共用の端末で、気づかずに離れさせない。 */
export function logoutButton(
  text: ScreenMessages & { logout: string; logoutFailed: string },
  done: () => void,
): HTMLElement {
  const alert = alertBox();
  const work = async () => {
    await call('POST', '/auth/sign-out').catch(() => {
      throw new SaidError(() => text.logoutFailed);
    });
    done();
  };
  const box = el(
    'div',
    { className: 'logout' },
    button(text.logout, () => void attempt(box, work, text)),
    alert,
  );
  return box;
}

/** /pay の下のページで動く。どのページかは住所で決まる。 */
import { SdkError, servePage, servePopup } from '@game-api/sdk/host';
import { el, heading, note } from './dom.ts';
import { SIGNED_IN } from './login.ts';
import { ja } from './text.ts';
import { createScreens, createStage, type WindowConfig } from './screens.ts';

const root = document.querySelector('main') ?? document.body;
const config = JSON.parse(document.documentElement.dataset.config ?? '{}') as WindowConfig;

async function openWindow(): Promise<void> {
  const screens = createScreens(createStage(root), config);
  try {
    if (!(await servePage({ window, ...screens }))) servePopup({ window, ...screens });
  } catch (error) {
    const reason = error instanceof SdkError ? error.message : ja.failed;
    root.replaceChildren(el('section', { className: 'panel' }, heading(ja.refused), note(reason)));
  }
}

/** ログインは別の窓で行う。同じ窓で移動すると、ゲームとの接続を切られることがある。 */
async function startGoogle(): Promise<void> {
  const response = await fetch('/auth/sign-in/social', {
    ...{ method: 'POST', headers: { 'content-type': 'application/json' } },
    body: JSON.stringify({
      provider: 'google',
      callbackURL: '/pay/signed-in',
      errorCallbackURL: '/pay/signed-in',
    }),
  });
  const { url } = (await response.json()) as { url?: string };
  if (url) window.location.replace(url);
  else finishGoogle();
}

function finishGoogle(): void {
  new BroadcastChannel(SIGNED_IN).postMessage(null);
  window.close();
}

if (window.location.pathname === '/pay/google') void startGoogle();
else if (window.location.pathname === '/pay/signed-in') finishGoogle();
else void openWindow();

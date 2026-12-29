/** /pay の下のページで動く。どのページかは住所で決まる。 */
import { SdkError, servePage, servePopup } from '@game-api/sdk/host';
import { whenFree } from './crowd.ts';
import { el, heading, note, primary, reasonOf, secondary } from './dom.ts';
import { SIGNED_IN } from './login.ts';
import { languagePicker, liveText, nameOf } from './language.ts';
import { createScreens, createStage, windowTexts, type WindowConfig } from './screens.ts';

const root = document.querySelector('main') ?? document.body;
const config = JSON.parse(document.documentElement.dataset.config ?? '{}') as WindowConfig;

async function openWindow(): Promise<void> {
  const { text, use } = liveText(windowTexts);
  const header = document.querySelector('header');
  const picker = languagePicker((lang) => {
    use(lang);
    document.title = nameOf(config.serviceName);
    header?.firstChild?.replaceWith(document.title);
    stage.redraw();
  });
  // カードの入力欄は、作り直すと入れたものが消える。
  const stage = createStage(root, { onOpen: ({ fixed }) => (picker.hidden = fixed) });
  header?.append(picker);
  const screens = createScreens(stage, config, text);
  try {
    if (!(await servePage({ window, ...screens }))) servePopup({ window, ...screens });
  } catch (error) {
    // ページごと移ってきた人には、ここが最初の画面になる。サイトをまだ確かめていないので、教わった住所へは戻さない。
    if (error instanceof SdkError && ['busy', 'stopped'].includes(error.code)) {
      void stage.show(() =>
        el(
          'section',
          { className: 'panel' },
          heading(text.crowd.title, text.crowd.lead),
          primary(text.crowd.again, () => window.location.reload()),
          secondary(text.backToGame, () => window.history.back()),
        ),
      );
      return;
    }
    void stage.show(() =>
      el('section', { className: 'panel' }, heading(text.refused), note(reasonOf(error, text))),
    );
  }
}

/** ログインは別の窓で行う。同じ窓で移動すると、ゲームとの接続を切られることがある。 */
async function startGoogle(): Promise<void> {
  const { text } = liveText(windowTexts);
  const request = {
    ...{ method: 'POST', headers: { 'content-type': 'application/json' } },
    body: JSON.stringify({
      provider: 'google',
      callbackURL: '/pay/signed-in',
      errorCallbackURL: '/pay/signed-in',
    }),
  };
  const response = await whenFree(() => fetch('/auth/sign-in/social', request), text);
  const { url } = (await response.json()) as { url?: string };
  if (url) window.location.replace(url);
  else finishGoogle();
}

function finishGoogle(): void {
  new BroadcastChannel(SIGNED_IN).postMessage(null);
  window.close();
}

// 始められなければ、Google の側でやめたときと同じに、元の窓へ戻す。
if (window.location.pathname === '/pay/google') startGoogle().catch(finishGoogle);
else if (window.location.pathname === '/pay/signed-in') finishGoogle();
else void openWindow();

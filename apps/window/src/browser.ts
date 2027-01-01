/** /pay の下のページで動く。どのページかは住所で決まる。 */
import { signInProviders, type SignInProvider } from '@game-api/contracts';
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
async function startSignIn(provider: SignInProvider): Promise<void> {
  const { text } = liveText(windowTexts);
  const request = {
    ...{ method: 'POST', headers: { 'content-type': 'application/json' } },
    body: JSON.stringify({
      provider,
      callbackURL: '/pay/signed-in',
      errorCallbackURL: '/pay/signed-in',
    }),
  };
  const response = await whenFree(() => fetch('/auth/sign-in/social', request), text);
  const { url } = (await response.json()) as { url?: string };
  if (url) window.location.replace(url);
  else finishSignIn();
}

/** said は、まだ会員につながっていない SSO の名前か、つなげなかったわけ。 */
function finishSignIn(said: string | null = null): void {
  new BroadcastChannel(SIGNED_IN).postMessage(said);
  window.close();
}

const { pathname, search } = window.location;
const provider = signInProviders.find((one) => pathname === `/pay/${one}`);
// 始められなければ、相手の画面でやめたときと同じに、元の窓へ戻す。
if (provider) startSignIn(provider).catch(() => finishSignIn());
else if (pathname === '/pay/signed-in') {
  const back = new URLSearchParams(search);
  finishSignIn(back.get('link') ?? back.get('error'));
} else void openWindow();

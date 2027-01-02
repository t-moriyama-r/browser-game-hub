import {
  SIGN_IN_NAMES,
  SIGNED_IN_COOKIE,
  signInProviders,
  type GameNameView,
  type MeView,
  type NotForSale,
  type ScreenGameView,
  type SignInProvider,
} from '@game-api/contracts';
import {
  inScreenLanguage,
  screenLanguage,
  type ScreenOptions,
  type SignInContext,
} from '@game-api/sdk/host';
import { whenFree } from './crowd.ts';
import {
  SaidError,
  alertBox,
  attempt,
  el,
  heading,
  note,
  primary,
  secondary,
  submit,
  textButton,
} from './dom.ts';
import { canOpen, providerButton } from './providers.ts';
import type { Stage, WindowConfig } from './stage.ts';
import type { GameName, WindowText } from './text.ts';

/** SSO から戻った窓が、終わったことを知らせる。開いた元の窓との接続が切られても届く。初めての SSO ならその名前を、つなげなかったならそのわけを添える。 */
export const SIGNED_IN = 'signed-in';

/** ログインしている印がないか。ログインの Cookie はスクリプトから読めないので、一緒に付く印を見る。 */
const isNewcomer = () => !document.cookie.split('; ').includes(`${SIGNED_IN_COOKIE}=1`);

/** ゲームの名前を待つ長さ。眠っているサーバーを待つより、名前なしで先に出す。 */
const NAME_WAIT_MS = 1_000;

/** 配信網が控えている名前。すぐに分からなければ null。 */
async function knownName(gameId: string): Promise<GameName | null> {
  const ask = async () => {
    const response = await fetch(`/v1/games/${encodeURIComponent(gameId)}/name`);
    return response.ok ? ((await response.json()) as GameNameView) : null;
  };
  return Promise.race([
    ask().catch(() => null),
    new Promise<null>((done) => setTimeout(done, NAME_WAIT_MS, null)),
  ]);
}

/** サーバーと同じ回数。これだけ間違えると、その番号は使えなくなる。 */
const CODE_ATTEMPTS = 3;

/** 初めての SSO なら、その名前。よその値は、なかったことにする。 */
const linkIn = (message: unknown) => signInProviders.find((one) => one === message) ?? null;

/** ログインの前に、サーバーに聞いた答え。 */
type Checked = Partial<ScreenGameView> & { failure?: { error: unknown } };

class RefusedError extends Error {
  readonly code: string | undefined;

  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

export function loginScreens(
  stage: Stage,
  config: WindowConfig,
  text: WindowText,
  /** 戻る先のない画面では、やめるボタンを出さない。 */
  { cancel = true } = {},
) {
  const { login } = text;
  const { links } = config;
  const providers = config.providers.filter(canOpen);
  const link = (label: string, href: string) =>
    el('a', { href, target: '_blank', rel: 'noopener', textContent: label });
  const run = (screen: HTMLElement, work: () => Promise<void>) => void attempt(screen, work, text);
  const onSubmit = (form: HTMLFormElement, work: () => Promise<void>) => {
    form.onsubmit = (event) => {
      event.preventDefault();
      void submit(form, work, text);
    };
  };

  async function send(method: 'POST' | 'PATCH', path: string, body: unknown): Promise<void> {
    const input = {
      ...{ method, headers: { 'content-type': 'application/json', ...inScreenLanguage() } },
      body: JSON.stringify(body),
    };
    const response = await whenFree(() => fetch(path, input), text);
    if (response.ok) return;
    const result = (await response.json().catch(() => null)) as {
      error?: { message?: string };
      code?: string;
      message?: string;
    } | null;
    // code があるのはログインの部品の返事で、message は英語。
    const reason = result?.code ? login.errors[result.code] : result?.message;
    throw new RefusedError(result?.error?.message ?? reason ?? text.failed, result?.code);
  }

  async function currentMe(): Promise<MeView | null> {
    const response = await whenFree(() => fetch('/app/me'), text).catch((error: unknown) => {
      // 待つのをやめた。戻る先のない画面では、ログインの画面に戻す。
      if (cancel) throw error;
      return null;
    });
    return response?.ok ? ((await response.json()) as MeView) : null;
  }

  /**
   * メールの番号か SSO。登録とログインは同じ画面で、やめたら null。
   * check があれば、入力を始めたときに呼ぶ。続けられない答えなら、途中でも、この画面を終える。
   */
  const enterEmail = (
    game: GameName | null,
    { email = '', check }: { email?: string; check?: (() => Promise<Checked>) | undefined } = {},
  ) => {
    /** いま出ている欄。言葉を替えると、作り直される。 */
    let shown: HTMLFormElement;
    return stage.show<
      | { email: string }
      | { email: string; stopped: Checked }
      | { email: string; link: SignInProvider | null }
      | null
    >((done) => {
      /** 続けてよければ true。 */
      const isOpen = async () => {
        const checked = await check?.();
        if (!checked || (!checked.failure && !checked.notForSale)) return true;
        done({ email: input.value, stopped: checked });
        return false;
      };
      const input = el('input', {
        ...{ type: 'email', required: true, value: email, autocomplete: 'email', id: 'email' },
        name: 'email',
        oninput: () => void isOpen(),
      });
      const form = el(
        'form',
        { className: 'panel' },
        game ? heading(login.title(game), login.lead) : heading(login.lead),
        el('label', { className: 'field' }, login.email, input),
        primary(text.next),
        alertBox(),
        providers.length > 0 && el('p', { className: 'or' }, login.or),
        ...providers.map((provider) =>
          providerButton(provider, login.signInWith(SIGN_IN_NAMES[provider]), () => {
            const popup = window.open(`/pay/${provider}`, 'sso', 'popup,width=480,height=640');
            // 小窓を止める設定のブラウザでは、押しても何も起きないように見える。
            if (!popup) {
              const blocked = () => login.blocked(SIGN_IN_NAMES[provider]);
              return run(form, () => Promise.reject(new SaidError(blocked)));
            }
            form.querySelector('[role=alert]')?.replaceChildren();
            void isOpen().then((isOn) => {
              if (!isOn) popup.close();
            });
            const channel = new BroadcastChannel(SIGNED_IN);
            channel.onmessage = ({ data }) => {
              channel.close();
              popup.close();
              if (data === 'TOO_MANY_LINKS') {
                const tooMany = () => login.errors.TOO_MANY_LINKS ?? text.failed;
                return run(shown, () => Promise.reject(new SaidError(tooMany)));
              }
              done({ email: input.value, link: linkIn(data) });
            };
          }),
        ),
        note(
          login.newcomer,
          el('br'),
          ...login.agree(link(login.terms, links.terms), link(login.privacy, links.privacy)),
        ),
        cancel && secondary(text.leave, () => done(null)),
      );
      onSubmit(form, async () => {
        const address = input.value.trim();
        if (!(await isOpen())) return;
        await sendCode(address);
        done({ email: address });
      });
      shown = form;
      return form;
    });
  };

  const sendCode = (email: string) =>
    send('POST', '/auth/email-otp/send-verification-otp', { email, type: 'sign-in' });

  /** 初めて使う SSO を、確かめたアドレスの会員につなぐ。別の方法を選んだら null。 */
  const enterLinkEmail = (provider: SignInProvider, email: string) =>
    stage.show<{ email: string } | null>((done) => {
      const name = SIGN_IN_NAMES[provider];
      const input = el('input', {
        ...{ type: 'email', required: true, value: email, autocomplete: 'email', id: 'email' },
        name: 'email',
      });
      const form = el(
        'form',
        { className: 'panel' },
        heading(login.link.title, login.link.lead(name)),
        el('label', { className: 'field' }, login.email, input),
        primary(login.link.submit),
        alertBox(),
        note(...login.link.notes(name).flatMap((line, at) => (at ? [el('br'), line] : [line]))),
        secondary(login.link.other, () => done(null)),
      );
      onSubmit(form, async () => {
        const address = input.value.trim();
        await sendLinkCode(address);
        done({ email: address });
      });
      return form;
    });

  const sendLinkCode = (email: string) => send('POST', '/auth/link/code', { email });

  /** つないだら null。別の方法を選んだら、入れたアドレスを返し、サーバーに置いた控えを消す。 */
  async function linkMember(provider: SignInProvider, email: string): Promise<string | null> {
    const stop = async () => {
      // 消せなくても、10分で使えなくなる。
      await send('POST', '/auth/link/cancel', {}).catch(() => undefined);
      return email;
    };
    for (;;) {
      const entered = await enterLinkEmail(provider, email);
      if (!entered) return stop();
      ({ email } = entered);
      const isLinked = await enterCode(email, {
        resend: () => sendLinkCode(email),
        finish: (otp) => send('POST', '/auth/link', { otp }),
        other: login.link.other,
      });
      if (isLinked) return null;
      if (isLinked === null) return stop();
    }
  }

  const enterCode = (
    email: string,
    {
      resend = () => sendCode(email),
      finish = (otp: string) => send('POST', '/auth/sign-in/email-otp', { email, otp }),
      other = '',
      submit: label = login.submit,
      canFixEmail = true,
    } = {},
  ) => {
    let misses = 0;
    /** 別の方法を選んだら null。 */
    return stage.show<boolean | null>((done) => {
      // 1つの欄にする。届いた番号の貼り付けと、携帯の自動入力がそのまま使える。
      const input = el('input', {
        ...{ type: 'text', inputMode: 'numeric', autocomplete: 'one-time-code', id: 'code' },
        ...{ className: 'code', required: true, maxLength: 6, pattern: '[0-9]{6}', name: 'code' },
      });
      const form = el(
        'form',
        { className: 'panel' },
        heading(login.codeTitle, login.codeSent(email)),
        el('label', { className: 'field' }, login.code, input),
        primary(label),
        alertBox(),
        note(
          ...[login.expires, el('br'), login.notArrived],
          textButton(login.resend, () => {
            run(form, async () => {
              await resend().catch((error: unknown) => {
                if (!(error instanceof RefusedError) || error.code !== 'CODE_NOT_SENT') throw error;
                throw new Error(`${error.message}${login.oldCodeGone}`);
              });
              misses = 0;
              input.value = '';
            });
          }),
          canFixEmail && ' ',
          canFixEmail && textButton(login.fixEmail, () => done(false)),
        ),
        other !== '' && secondary(other, () => done(null)),
      );
      onSubmit(form, async () => {
        await finish(input.value).catch((error: unknown) => {
          if (error instanceof RefusedError && error.code === 'INVALID_OTP') misses += 1;
          // 使えなくなった番号にも「番号が違います」と返るので、こちらで数えておく。
          if (misses >= CODE_ATTEMPTS)
            throw new SaidError(() => login.errors.TOO_MANY_ATTEMPTS ?? text.failed);
          throw error;
        });
        done(true);
      });
      return form;
    });
  };

  /** 会員登録をさせてから断ると、入れてもらった手間が無駄になる。先に知らせる。 */
  const closedGame = ({ reason, ownerCanTest }: NotForSale) =>
    stage.show<boolean>((done) =>
      el(
        'section',
        { className: 'panel' },
        heading(reason[screenLanguage()]),
        primary(text.backToGame, () => done(false)),
        ownerCanTest &&
          note(
            text.notForSale.owner,
            el('br'),
            textButton(text.notForSale.signIn, () => done(true)),
          ),
      ),
    );

  /** メールか SSO でログインする。やめたら false。 */
  async function signIn(
    context: SignInContext | { game: GameName & { notForSale?: NotForSale | null } },
  ): Promise<boolean> {
    let check: (() => Promise<Checked>) | undefined;
    let game: GameName | null;
    if ('game' in context) {
      ({ game } = context);
      const { notForSale } = context.game as Partial<ScreenGameView>;
      if (notForSale && !(await closedGame(notForSale))) return false;
    } else {
      game = await knownName(context.gameId);
      let asked: Promise<Checked> | undefined;
      check = () => (asked ??= context.check().catch((error: unknown) => ({ failure: { error } })));
    }
    let email = '';
    for (;;) {
      const entered = await enterEmail(game, { email, check });
      if (!entered) return false;
      ({ email } = entered);
      if ('link' in entered) {
        // SSO の側でやめたときは、もう一度選んでもらう。
        if (entered.link) {
          const typed = await linkMember(entered.link, email);
          if (typed === null) return true;
          email = typed;
        } else if (await currentMe()) return true;
        continue;
      }
      if ('stopped' in entered) {
        const { failure, notForSale } = entered.stopped;
        if (failure) throw failure.error;
        if (notForSale && !(await closedGame(notForSale))) return false;
        // 開発者本人が試すとき。もう聞いたので、続けてもらう。
        check = undefined;
        continue;
      }
      if (await enterCode(email)) return true;
    }
  }

  /** 戻るものと、ゲームに渡すものを見せる。誰として戻すかも、ここで確かめられる。 */
  const restore: ScreenOptions['restore'] = ({ game, me, items }) =>
    stage.show<boolean | 'switch'>((done) => {
      const account = accountNote(text, me, () => done('switch'));
      if (items.length === 0) {
        return el(
          'section',
          { className: 'panel' },
          heading(text.restore.title, text.restore.none(game)),
          primary(text.backToGame, () => done(false)),
          account,
        );
      }
      const list = (title: string, className: string, ...lines: (string | [string, string])[]) =>
        el(
          'div',
          { className },
          el('small', { textContent: title }),
          el(
            'ul',
            {},
            ...lines.map((line) => {
              const [text, detail] = typeof line === 'string' ? [line] : line;
              return el('li', {}, text, detail ? el('small', { textContent: detail }) : null);
            }),
          ),
        );
      return el(
        'section',
        { className: 'panel' },
        heading(text.restore.title, text.restore.found(game, items.length)),
        list(
          text.restore.given,
          'given',
          [text.restore.number, text.restore.numberDetail],
          [text.restore.bought(game), items.map(({ name }) => name).join(text.separator)],
        ),
        list(text.restore.kept, 'kept', ...text.restore.keptItems),
        game.keepsLocked && el('p', { className: 'test', textContent: text.test.locked }),
        el(
          'div',
          { className: 'row' },
          secondary(text.leave, () => done(false)),
          primary(text.restore.submit, () => done(true)),
        ),
        account,
      );
    });

  /** メールのほかに、ログインできる方法がない人か。分からなければ、違うとみなす。 */
  const hasOnlyMail = async () => {
    if (config.providers.length === 0) return false;
    const me = await currentMe().catch(() => null);
    return me?.linked.length === 0;
  };

  /** 初めて買うときに1回だけ聞く。 */
  const birthDate = async () => {
    const isAlone = await hasOnlyMail();
    return stage.show<boolean>((done) => {
      const input = el('input', {
        ...{ type: 'date', required: true, id: 'birth-date', autocomplete: 'bday' as AutoFill },
        ...{ name: 'birthDate', min: '1900-01-01' },
      });
      const form = el(
        'form',
        { className: 'panel' },
        heading(text.birthDate.title, text.birthDate.lead),
        el('label', { className: 'field' }, text.birthDate.label, input),
        primary(text.next),
        alertBox(),
        note(text.birthDate.note),
        isAlone &&
          note(
            text.birthDate.spare(
              config.providers.map((one) => SIGN_IN_NAMES[one]).join(text.birthDate.spareOr),
            ),
          ),
        secondary(text.leave, () => done(false)),
      );
      onSubmit(form, async () => {
        await send('PATCH', '/app/me', { birthDate: input.value });
        done(true);
      });
      return form;
    });
  };

  return { signIn, isNewcomer, restore, birthDate, enterCode };
}

/** 共用の端末で、前の人のまま買ったり戻したりしないように、いつも見せる。 */
export const accountNote = ({ login }: WindowText, me: MeView, onSwitch: () => void) =>
  note(...[login.signedIn(me.email ?? ''), el('br')], textButton(login.switch, onSwitch));

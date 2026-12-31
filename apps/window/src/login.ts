import {
  SIGNED_IN_COOKIE,
  type GameNameView,
  type MeView,
  type NotForSale,
  type ScreenGameView,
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
import { googleButton } from './google.ts';
import type { Stage, WindowConfig } from './stage.ts';
import type { GameName, WindowText } from './text.ts';

/** Google から戻った窓が、終わったことを知らせる。開いた元の窓との接続が切られても届く。 */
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
   * メールの番号か Google。登録とログインは同じ画面で、やめたら null。
   * check があれば、入力を始めたときに呼ぶ。続けられない答えなら、途中でも、この画面を終える。
   */
  const enterEmail = (
    game: GameName | null,
    { email = '', check }: { email?: string; check?: (() => Promise<Checked>) | undefined } = {},
  ) =>
    stage.show<{ email: string } | { email: string; stopped: Checked } | 'google' | null>(
      (done) => {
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
          config.google && el('p', { className: 'or' }, login.or),
          config.google &&
            googleButton(login.google, () => {
              const popup = window.open('/pay/google', 'google', 'popup,width=480,height=640');
              // 小窓を止める設定のブラウザでは、押しても何も起きないように見える。
              if (!popup)
                return run(form, () => Promise.reject(new SaidError(() => login.blocked)));
              form.querySelector('[role=alert]')?.replaceChildren();
              void isOpen().then((isOn) => {
                if (!isOn) popup?.close();
              });
              const channel = new BroadcastChannel(SIGNED_IN);
              channel.onmessage = () => {
                channel.close();
                popup?.close();
                done('google');
              };
            }),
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
        return form;
      },
    );

  const sendCode = (email: string) =>
    send('POST', '/auth/email-otp/send-verification-otp', { email, type: 'sign-in' });

  const enterCode = (email: string) => {
    let misses = 0;
    return stage.show<boolean>((done) => {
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
        primary(login.submit),
        alertBox(),
        note(
          ...[login.expires, el('br'), login.notArrived],
          textButton(login.resend, () => {
            run(form, async () => {
              await sendCode(email).catch((error: unknown) => {
                if (!(error instanceof RefusedError) || error.code !== 'CODE_NOT_SENT') throw error;
                throw new Error(`${error.message}${login.oldCodeGone}`);
              });
              misses = 0;
              input.value = '';
            });
          }),
          ' ',
          textButton(login.fixEmail, () => done(false)),
        ),
      );
      onSubmit(form, async () => {
        await send('POST', '/auth/sign-in/email-otp', { email, otp: input.value }).catch(
          (error: unknown) => {
            if (error instanceof RefusedError && error.code === 'INVALID_OTP') misses += 1;
            // 使えなくなった番号にも「番号が違います」と返るので、こちらで数えておく。
            if (misses >= CODE_ATTEMPTS)
              throw new SaidError(() => login.errors.TOO_MANY_ATTEMPTS ?? text.failed);
            throw error;
          },
        );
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

  /** メールか Google でログインする。やめたら false。 */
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
      if (entered === 'google') {
        // Google の側でやめたときは、もう一度選んでもらう。
        if (await currentMe()) return true;
        continue;
      }
      ({ email } = entered);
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

  /** 初めて買うときに1回だけ聞く。 */
  const birthDate = () =>
    stage.show<boolean>((done) => {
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
        secondary(text.leave, () => done(false)),
      );
      onSubmit(form, async () => {
        await send('PATCH', '/app/me', { birthDate: input.value });
        done(true);
      });
      return form;
    });

  return { signIn, isNewcomer, restore, birthDate };
}

/** 共用の端末で、前の人のまま買ったり戻したりしないように、いつも見せる。 */
export const accountNote = ({ login }: WindowText, me: MeView, onSwitch: () => void) =>
  note(...[login.signedIn(me.email ?? ''), el('br')], textButton(login.switch, onSwitch));

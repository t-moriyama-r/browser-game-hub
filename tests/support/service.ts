/**
 * 利用者から見えるものを全部つないだ状態。本物の API、ログイン、購入画面のページ、SDK を使い、
 * 代わりを置くのは、メールと決済会社とブラウザ(jsdom)だけ。
 */
import { APPROVE_ORIGIN } from './approvals.ts';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { CookieJar, JSDOM, requestInterceptor, VirtualConsole } from 'jsdom';
import { expect, onTestFinished, vi } from 'vitest';
import type { SignInProvider } from '@game-api/contracts';
import { createApp, defaultCrowd, type CrowdLimits } from '@game-api/api';
import { leaveWith } from '../../apps/server/src/screens.ts';
import { createMemberAuth } from '@game-api/auth';
import { schema } from '@game-api/db';
import { FakePaymentProvider, type Checkout, type CheckoutInput } from '@game-api/payments';
import { SERVICE_NAME, SERVICE_NAMES } from '@game-api/sdk/service';
import { accountPages, consolePages } from '@game-api/console';
import { createDeveloperPasskeys } from '@game-api/auth/developers';
import { createOperatorAuth } from '@game-api/auth/operators';
import { operatorPages } from '@game-api/ops';
import { withServiceOrigin } from '@game-api/approve';
import { bundleApproval, bundleScripts, sdkWith } from '@game-api/server';
import { windowPages, type WindowConfig } from '@game-api/window';
import type { GoogleProfile } from './google.ts';
import { chosenAt, lineAnswers, ssoKeys, type Person } from './sso.ts';
import { SERVICE_URL, TERMS_VERSION, type createHarness } from './harness.ts';
import { giveStorage, type Devices } from './indexed-db.ts';
import type { Passkey } from './passkey.ts';

const [scripts, approval] = await Promise.all([
  bundleScripts({ minify: false }),
  bundleApproval({ minify: false }),
]);
/** jsdom は、ほかの住所へ移れない。移る先を控えて、テストがその住所を開く。 */
const noteMoves = (script: string) =>
  script.replaceAll(/window\.location\.(assign|replace)\(/g, 'window.moveTo(');

/** 支払いの画面を作った会社。画面の代わりが、カードを残すかを選べるかを見る。 */
const madeBy = new Map<string, CardPayments>();
/** カードを残すと選んで払うボタン。選べる画面だけに出す。 */
const SAVE_AND_PAY = 'カードを保存して支払う';

/** 支払いは Stripe と同じ形で始まり、通知はお金の動かない決済から届く。 */
export class CardPayments extends FakePaymentProvider {
  /** 支払いに付ける顧客。残すかを選べる画面では、払うたびに新しくできる。 */
  customerOf(orderId: string, isSaving: boolean): string | null {
    const use = this.cardUses.get(orderId);
    if (!use) return null;
    return use.kind === 'saved' ? use.customer : this.newCustomer(isSaving);
  }

  override async createCheckout(input: CheckoutInput): Promise<Checkout> {
    madeBy.set(input.orderId, this);
    const { reference } = await super.createCheckout(input);
    const { orderId, expiresAt } = input;
    const action = { type: 'stripe', publishableKey: 'pk_test', clientSecret: orderId } as const;
    return { reference, action, expiresAt };
  }
}

/** Stripe が配るスクリプトの代わり。カードの入力欄のかわりに、押すと支払いが済むボタンを出す。 */
const STRIPE_JS = `
  window.Stripe = (key) => ({
    createEmbeddedCheckoutPage: async ({ fetchClientSecret, onComplete }) => {
      const orderId = await fetchClientSecret();
      const buttons = ['カードで支払う', ...window.cardButtons(orderId)].map((label) => {
        const button = document.createElement('button');
        button.textContent = label;
        button.onclick = () => window.payByCard(orderId, label).then(onComplete);
        return button;
      });
      return {
        mount: (box) => box.append(...buttons),
        destroy: () => buttons.forEach((button) => button.remove()),
      };
    },
  });`;

/** 振込先の入力欄の代わり。合言葉を受け取り、押すと入力が済んだことになるボタンを出す。 */
const CONNECT_JS = `
  window.StripeConnect.init = ({ fetchClientSecret }) => ({
    create: (name) => {
      const box = document.createElement('div');
      fetchClientSecret().then((secret) => {
        const button = document.createElement('button');
        button.textContent = name + ' ' + secret;
        button.onclick = () => box.exit?.();
        box.append(button);
      });
      if (name === 'account-onboarding') box.setOnExit = (exit) => (box.exit = exit);
      return box;
    },
  });
  window.StripeConnect.onLoad();`;

const lastOf = (list: string[]) => {
  const last = list.at(-1);
  if (!last) throw new Error('まだ移っていません');
  return last;
};

/** 承認の画面を置く所。サーバーは通らない。 */
const approvalFile = (url: string) => {
  const name = new URL(url).pathname.slice(1) || 'index.html';
  const file = approval[name as keyof typeof approval];
  const body = withServiceOrigin(noteMoves(file.body), SERVICE_URL);
  return new Response(body, { headers: { 'content-type': file.type } });
};

const wait = <T>(find: () => T) => vi.waitFor(find, { timeout: 7000 });

/** 画面の文字を読み、押して、書く。find は、いま出ているページ。 */
function hands(find: () => Document | undefined) {
  return {
    /** この文が出るまで待つ。画面の文字をすべて返す。 */
    see: (text: string) =>
      wait(() => {
        const shown = find()?.querySelector('main')?.textContent ?? '';
        expect(shown).toContain(text);
        return shown;
      }),
    press: (label: string) =>
      wait(() => {
        const buttons = [...(find()?.querySelectorAll<HTMLElement>('main button, main a') ?? [])];
        const button = buttons.find(
          (b) => b.textContent === label && !b.matches(':disabled') && !b.closest('[hidden]'),
        );
        if (!button) throw new Error(`「${label}」が押せません`);
        button.click();
      }),
    choose: (label: string) =>
      wait(() => {
        const labels = [...(find()?.querySelectorAll('main label') ?? [])];
        const choice = labels.find((l) => l.textContent.includes(label))?.querySelector('input');
        if (!choice) throw new Error(`「${label}」が選べません`);
        choice.click();
      }),
    /** 同じ名前の欄が並ぶときは、index 番目に書く。 */
    type: (name: string, value: string, index = 0) =>
      wait(() => {
        const page = find();
        const input = page?.querySelectorAll<HTMLInputElement>(
          `:is(input, textarea)[name=${name}]`,
        )[index];
        if (!input || !page?.defaultView) throw new Error(`${name} の欄がありません`);
        input.value = value;
        input.dispatchEvent(new page.defaultView.Event('input', { bubbles: true }));
      }),
    /** 言葉を選ぶ欄で替える。 */
    pickLanguage: (lang: 'ja' | 'en') => {
      const page = find();
      const picker = page?.querySelector<HTMLSelectElement>('.language');
      if (!picker || !page?.defaultView) throw new Error('言葉を選ぶ欄がありません');
      picker.value = lang;
      picker.dispatchEvent(new page.defaultView.Event('change'));
    },
    wait,
    /** 画面が次に見に行くまでの長い間を、待たずに試す。 */
    hurry: () => {
      const view = find()?.defaultView;
      if (!view) throw new Error('画面がありません');
      const real = view.setTimeout.bind(view);
      view.setTimeout = ((work: () => void, ms = 0) =>
        real(work, Math.min(ms, 1_000))) as typeof view.setTimeout;
    },
    /** これから、この名前の欄がある画面を作った回数を数える。 */
    countDrawn: (name: string) => {
      const page = find();
      if (!page?.defaultView) throw new Error('画面がありません');
      const seen = { count: 0 };
      const isDrawn = (node: Node) =>
        'querySelector' in node && (node as Element).querySelector(`input[name=${name}]`) !== null;
      new page.defaultView.MutationObserver((changes) => {
        for (const { addedNodes } of changes) seen.count += [...addedNodes].filter(isDrawn).length;
      }).observe(page.body, { childList: true, subtree: true });
      return seen;
    },
  };
}

type Message = [data: unknown, targetOrigin: string, ports?: MessagePort[]];

/** at は、端末が開く住所。formerOrigins に入れた、前の住所でもよい。 */
export function createService(
  h: Awaited<ReturnType<typeof createHarness>>,
  {
    at = SERVICE_URL,
    formerOrigins = [],
    termsVersion = TERMS_VERSION,
    crowd = defaultCrowd,
    isAwake = () => Promise.resolve(true),
    sso = [],
  }: {
    at?: string;
    formerOrigins?: string[];
    termsVersion?: string;
    crowd?: CrowdLimits;
    isAwake?: () => Promise<boolean>;
    /** ボタンを出す SSO。押したあとは、端末の atProvider で進める。 */
    sso?: SignInProvider[];
  } = {},
) {
  const codes = new Map<string, string>();
  /** SSO を会員につなぐための番号。 */
  const linkCodes = new Map<string, string>();
  /** 退会の前に入れてもらう番号。 */
  const recheckCodes = new Map<string, string>();
  /** 番号のメールを書く言葉。 */
  const codeLangs = new Map<string, string>();
  /** true にすると、番号を送れなくなる。 */
  const outage = { mail: false };
  /** メールを送り終えるまでの間。 */
  let sending = Promise.resolve();
  /** 返した関数を呼ぶまで、メールを送り終えない。 */
  const hold = () => {
    let release = () => {};
    sending = new Promise((resolve) => (release = resolve));
    return () => release();
  };
  /** 買う人がいる国。 */
  const place: { country: string | null } = { country: 'JP' };
  const auth = createMemberAuth({
    ...{
      db: h.db,
      serviceOrigin: SERVICE_URL,
      formerOrigins,
      secret: 'test-only-secret-test-only-secret',
      termsVersion,
      providers: Object.fromEntries(sso.map((one) => [one, ssoKeys[one]])),
    },
    sendCode: async ({ email, code, lang, linking, before }) => {
      codeLangs.set(email, lang);
      await sending;
      if (outage.mail) throw new Error('メールを送れない');
      (before ? recheckCodes : linking ? linkCodes : codes).set(email, code);
    },
    onNewDevice: h.core.postNewLogin,
    onLinked: h.core.postLinked,
    onLeave: leaveWith(h.core),
    hasBought: (userId, tx) => h.core.hasBought(userId, tx),
  });
  const links = { terms: '/terms', privacy: '/privacy', seller: '/seller' };
  const config: WindowConfig = { serviceName: SERVICE_NAMES, providers: sso, links };
  const app = new Hono();
  app.route(
    '/',
    windowPages({ sdk: sdkWith(h.core, scripts.sdk), script: noteMoves(scripts.window), config }),
  );
  app.route('/', consolePages({ script: scripts.console, config }));
  app.route('/', accountPages({ script: noteMoves(scripts.account), config }));
  const operatorAuth = createOperatorAuth({
    ...{ db: h.db, serviceOrigin: SERVICE_URL, serviceName: SERVICE_NAME },
  });
  const passkeys = createDeveloperPasskeys({
    ...{ db: h.db, serviceOrigin: SERVICE_URL, serviceName: SERVICE_NAME },
    addPasskey: h.core.addPasskey,
  });
  const ops = {
    ...{ core: h.core, auth: operatorAuth, script: noteMoves(scripts.ops) },
    approveOrigin: APPROVE_ORIGIN,
  };
  app.route('/', operatorPages({ ...ops, serviceOrigin: SERVICE_URL, serviceName: SERVICE_NAME }));
  app.route(
    '/',
    createApp({
      countryOf: () => place.country,
      core: h.core,
      serviceOrigin: SERVICE_URL,
      formerOrigins,
      ...{ crowd, isAwake },
      ...{ auth, passkeys },
    }),
  );

  /** 1台の端末。Cookie と localStorage を持ち、ほかの端末とは分かれている。language は、ブラウザの言葉の設定。agent は、ブラウザの名乗り。 */
  function device({ language = 'ja-JP', agent = '' } = {}) {
    /** 画面のスクリプトから読める Cookie。 */
    const jar = new CookieJar();
    const cookies = new Map<string, string>();
    const storage: Record<string, string> = {};
    /** 承認の画面の localStorage。 */
    const approvals: Record<string, string> = {};
    /** サイトごとの IndexedDB。 */
    const devices = new Map<string, Devices>();
    const errors: unknown[] = [];
    /** この端末で開いている画面どうしの連絡。 */
    const channels = new Set<{ name: string; onmessage?: (event: { data: unknown }) => void }>();
    const channelOf = (onPost?: (message: unknown) => void) =>
      class {
        onmessage?: (event: { data: unknown }) => void;
        name: string;
        constructor(name: string) {
          this.name = name;
          channels.add(this);
        }
        postMessage(data: unknown) {
          onPost?.(data);
          for (const channel of channels) {
            if (channel !== this && channel.name === this.name) channel.onmessage?.({ data });
          }
        }
        close() {
          channels.delete(this);
        }
      };
    /** サービスの画面が開いた小窓の住所。blocksPopups を true にすると、ブラウザが小窓を止める。closedPopups は、開いた画面のほうから閉じた数。isInFront は、サービスの画面が手前にあるか。 */
    const popups: string[] = [];
    const browser = { blocksPopups: false, closedPopups: 0, isInFront: true };
    /** settles を false にすると、カードの入力が済んでも、支払いの通知が届かない。cardCountry は、入れたカードの発行国、authentication は本人確認の結果。 */
    const network = {
      ...{ online: true, settles: true, cardCountry: 'JP' },
      authentication: 'authenticated',
    };

    const cookieHeader = () =>
      [...[...cookies].map(([name, value]) => `${name}=${value}`), jar.getCookieStringSync(at)]
        .filter(Boolean)
        .join('; ');
    /** サービスのページを開く。 */
    const visit = (url: string) =>
      app.request(url, { headers: { cookie: cookieHeader(), 'accept-language': language } });

    /** そのページからの通信。ブラウザと同じく、Cookie はサービスのページからだけ付く。 */
    const fetchFrom =
      (origin: string, failure: typeof TypeError) => async (input: string, init?: RequestInit) => {
        if (!network.online) throw new failure('Failed to fetch');
        const headers = new Headers(init?.headers);
        headers.set('origin', origin);
        if (origin === at) {
          headers.set('cookie', cookieHeader());
        }
        // ブラウザは、画面が決めていなければ、自分の言葉の設定を付ける。
        if (!headers.has('accept-language')) headers.set('accept-language', language);
        const response = await app.request(new URL(input, origin).href, { ...init, headers });
        for (const line of response.headers.getSetCookie()) {
          // 画面のスクリプトから読めるものは、画面が入れたものと同じ所に入れる。
          if (!/; *httponly/i.test(line)) {
            jar.setCookieSync(line, at);
            continue;
          }
          const [name = '', value = ''] = (line.split(';')[0] ?? '').split(/=(.*)/s);
          cookies.set(name, value);
        }
        return response;
      };

    async function load(html: string, url: string, extend: (window: Window) => void) {
      const { origin } = new URL(url);
      const virtualConsole = new VirtualConsole();
      virtualConsole.on('jsdomError', (error) => errors.push(error));
      virtualConsole.on('error', (...args) => errors.push(...(args as unknown[])));
      const dom = new JSDOM(html, {
        ...{
          url,
          runScripts: 'dangerously',
          virtualConsole,
          pretendToBeVisual: true,
          cookieJar: jar,
        },
        resources: {
          interceptors: [
            requestInterceptor((request) =>
              /^https:\/\/(connect-)?js\.stripe\.com\//.test(request.url)
                ? new Response(request.url.includes('connect') ? CONNECT_JS : STRIPE_JS, {
                    headers: { 'content-type': 'text/javascript' },
                  })
                : request.url.startsWith(APPROVE_ORIGIN)
                  ? approvalFile(request.url)
                  : app.request(request.url),
            ),
          ],
        },
        beforeParse: (window) => {
          Object.defineProperty(window.navigator, 'language', { value: language });
          if (agent) Object.defineProperty(window.navigator, 'userAgent', { value: agent });
          Object.assign(window, {
            fetch: fetchFrom(origin, window.TypeError),
            MessageChannel,
            BroadcastChannel: channelOf(),
          });
          if (origin === at) {
            window.open = (path): Window | null => {
              if (browser.blocksPopups) return null;
              popups.push(String(path));
              return { close: () => void (browser.closedPopups += 1) } as unknown as Window;
            };
          }
          // jsdom では、何かを選ぶまで、手前にないことになる。
          window.document.hasFocus = () => browser.isInFront;
          extend(window as unknown as Window);
        },
      });
      onTestFinished(() => dom.window.close());
      await new Promise((resolve) => dom.window.addEventListener('load', resolve));
      return dom;
    }

    /** ゲームのページを開く。html は、ゲームの作者が公開しているもの。 */
    async function openGame(html: string, url: string) {
      const { origin } = new URL(url);
      let popup: Window | undefined;
      let closePopup = () => {};
      /** jsdom はウィンドウどうしの通信に送り主を付けないので、ブラウザの決まりどおりに届ける。 */
      const deliver = (
        to: Window,
        toOrigin: string,
        from: { source: unknown; origin: string },
        [data, targetOrigin, ports = []]: Message,
      ) => {
        if (targetOrigin !== '*' && targetOrigin !== toOrigin) return;
        const { Event } = to as unknown as { Event: typeof globalThis.Event };
        queueMicrotask(() =>
          to.dispatchEvent(Object.assign(new Event('message'), { data, ports, ...from })),
        );
      };

      const dom = await load(html, url, (game) => {
        const saved = devices.get(origin) ?? new Map<string, unknown>();
        devices.set(origin, saved);
        giveStorage(game, saved);
        for (const [key, value] of Object.entries(storage)) game.localStorage.setItem(key, value);
        game.open = (target) => {
          const early: Message[] = [];
          const handle = {
            closed: false,
            close: () => {
              if (handle.closed) return;
              handle.closed = true;
              popup?.close();
              popup = undefined;
            },
            postMessage: (...message: Message) => {
              if (popup) deliver(popup, at, { source: opener, origin }, message);
              else early.push(message);
            },
          };
          closePopup = handle.close;
          const opener = {
            postMessage: (...message: Message) =>
              deliver(game, origin, { source: handle, origin: at }, message),
          };
          void (async () => {
            const page = await visit(String(target));
            await load(await page.text(), String(target), (window) => {
              popup = window;
              Object.assign(window, {
                opener,
                cardButtons: (orderId: string) =>
                  madeBy.get(orderId)?.cardUses.get(orderId)?.kind === 'offer'
                    ? [SAVE_AND_PAY]
                    : [],
                payByCard: async (orderId: string, label: string) => {
                  if (!network.settles) return;
                  const order = await h.db.query.orders.findFirst({
                    where: eq(schema.orders.id, orderId),
                  });
                  // 枠を押さえた通知のあと、引き落としたときだけ、支払いの通知が続く。
                  const amount = order?.amount ?? 0;
                  const customer = madeBy.get(orderId)?.customerOf(orderId, label === SAVE_AND_PAY);
                  const held = await h.authorize(
                    ...([orderId, amount, network.cardCountry, undefined] as const),
                    { customer: customer ?? null, authentication: network.authentication },
                  );
                  if (held.status === 'applied') await h.pay(orderId, amount);
                },
              });
            });
          })();
          return handle as unknown as Window;
        };
      });
      const { document } = dom.window;
      return {
        document,
        click: (selector: string) => document.querySelector<HTMLElement>(selector)?.click(),
        ...hands(() => popup?.document),
        popup: () => popup?.document,
        /** 遊ぶ人が、小窓を×で閉じる。 */
        closePopup: () => closePopup(),
        closed: () => wait(() => expect(popup).toBeUndefined()),
        /** 小窓の時計を進める。 */
        passTime: (ms: number) => {
          const clock = (popup as unknown as { Date: DateConstructor }).Date;
          const now = clock.now.bind(clock);
          clock.now = () => now() + ms;
        },
        /** 遊ぶ人がブラウザを閉じる。端末には localStorage が残る。 */
        leave: () => {
          Object.assign(storage, { ...dom.window.localStorage });
          dom.window.close();
        },
      };
    }

    /** 開発者の管理画面を開く。key は、その人の端末にあるパスキー。 */
    async function openConsole(key?: Passkey, hash = '') {
      const copied: string[] = [];
      /** 保存のボタンに付けたファイル。 */
      const saved: Blob[] = [];
      const url = `${at}/console${hash}`;
      const dom = await load(await (await visit(`${at}/console`)).text(), url, (window) => {
        const clipboard = { writeText: (text: string) => Promise.resolve(copied.push(text)) };
        Object.defineProperty(window.navigator, 'clipboard', { value: clipboard });
        // jsdom にない、ブラウザの部品。
        Object.defineProperty(window, 'crypto', { value: crypto });
        Object.assign(window, { Blob, TextEncoder, TextDecoder });
        Reflect.set(Reflect.get(window, 'URL') as object, 'createObjectURL', (blob: Blob) => {
          saved.push(blob);
          return `blob:${saved.length}`;
        });
        key?.attach(window);
      });
      return { ...hands(() => dom.window.document), document: dom.window.document, copied, saved };
    }

    /** 会員のマイページを開く。 */
    async function openAccount(path = '/account') {
      const url = `${at}${path}`;
      const moves: string[] = [];
      const dom = await load(await (await visit(url)).text(), url, (window) => {
        Object.assign(window, { moveTo: (to: string) => moves.push(to) });
        Object.assign(window.localStorage, storage);
      });
      const { document } = dom.window;
      /** 移った先の SSO で選び、戻ったページを開く。person が null なら、途中でやめる。 */
      const goTo = async (provider: SignInProvider, person: Person | GoogleProfile | null) => {
        const to = await wait(() => lastOf(moves));
        Object.assign(storage, { ...dom.window.localStorage });
        dom.window.close();
        const back = await comeBack(provider, to, person);
        return openAccount(back);
      };
      return {
        ...{ ...hands(() => document), document, goTo },
        storage: dom.window.localStorage,
        /** SSO の画面へ移ったまま、戻らない。 */
        leave: () => {
          for (const name of Object.keys(storage)) delete storage[name];
          Object.assign(storage, { ...dom.window.localStorage });
          dom.window.close();
        },
      };
    }

    /** SSO の画面で選んで、サービスに戻る。次に開く住所を返す。 */
    async function comeBack(
      provider: SignInProvider,
      url: string,
      person: GoogleProfile | Person | null,
    ) {
      const nobody =
        provider === 'google' ? { sub: '', email: '', email_verified: false } : { id: '0' };
      const { answer, path } = chosenAt(provider, url, person ?? nobody);
      const real = globalThis.fetch;
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        const asked = input instanceof Request ? input.url : String(input);
        const said = lineAnswers(asked, init) ?? answer(asked);
        if (said instanceof Response) return Promise.resolve(said);
        return said === undefined ? real(input, init) : Promise.resolve(Response.json(said));
      });
      const back = await request(path(undefined, !person));
      vi.stubGlobal('fetch', real);
      return back.headers.get('location') ?? '';
    }

    /** ゲームからではなく、購入画面のページを直接開く。path は /pay から始まる。 */
    async function openPay(path: string) {
      const url = `${at}${path}`;
      const said: unknown[] = [];
      const moves: string[] = [];
      const state = { closed: false };
      const dom = await load(await (await visit(url)).text(), url, (window) =>
        Object.assign(window, {
          BroadcastChannel: channelOf((message) => void said.push(message)),
          moveTo: (to: string) => moves.push(to),
          close: () => (state.closed = true),
        }),
      );
      const { document } = dom.window;
      return { ...hands(() => document), document, said, state, moves };
    }

    /** 押した SSO の小窓で、相手の画面から戻るまでを進める。person が null なら、途中でやめる。 */
    async function atProvider(provider: SignInProvider, person: GoogleProfile | Person | null) {
      const opened = await wait(() => {
        const path = popups.shift();
        expect(path).toBe(`/pay/${provider}`);
        return path ?? '';
      });
      const window = await openPay(opened);
      const to = await wait(() => lastOf(window.moves));
      const next = new URL(await comeBack(provider, to, person), at);
      const last = await openPay(next.pathname + next.search);
      await wait(() => expect(last.state.closed).toBe(true));
    }

    /** 運営の画面を開く。key は、その人の端末にあるパスキー。tab は、同じタブで前に開いた画面の控え。 */
    async function openOps(key: Passkey, hash = '#/', tab: Record<string, string> = {}) {
      const moves: string[] = [];
      const url = `${at}/ops${hash}`;
      const dom = await load(await (await visit(`${at}/ops`)).text(), url, (window) => {
        key.attach(window);
        Object.assign(window, { moveTo: (to: string) => moves.push(to) });
        for (const [name, value] of Object.entries(tab)) window.sessionStorage.setItem(name, value);
      });
      const { document } = dom.window;
      return {
        ...{ ...hands(() => document), document },
        /** 承認の画面へ移る。 */
        toApproval: async (approver: Passkey) => {
          const url = await wait(() => lastOf(moves));
          const kept = { ...dom.window.sessionStorage } as Record<string, string>;
          const page = await openApproval(approver, url);
          /** 承認して、署名を持って運営の画面に戻る。 */
          const sign = async () => {
            await page.press('パスキーで承認する');
            const back = new URL(await page.next());
            expect(back.origin + back.pathname).toBe(`${at}/ops`);
            return openOps(key, back.hash, kept);
          };
          return { ...page, sign };
        },
      };
    }

    /** 承認の画面を開く。サービスとは別の住所で、控えも別に持つ。 */
    async function openApproval(approver: Passkey, url: string) {
      const moves: string[] = [];
      const dom = await load(await approvalFile(url).text(), url, (window) => {
        approver.attach(window);
        Object.defineProperty(window, 'crypto', { value: crypto });
        Object.assign(window, {
          ...{ TextEncoder, TextDecoder, Uint8Array },
          moveTo: (to: string) => moves.push(to),
        });
        for (const [name, value] of Object.entries(approvals))
          window.localStorage.setItem(name, value);
      });
      const { document, localStorage } = dom.window;
      /** 移った先と一緒に、この端末の控えを、次に開く画面に引き継ぐ。 */
      const next = () =>
        wait(() => {
          const to = lastOf(moves);
          Object.assign(approvals, { ...localStorage });
          return to;
        });
      return { ...hands(() => document), document, next };
    }

    /** 画面を使わずに、この端末からサービスを呼ぶ。 */
    const request = (path: string, init?: RequestInit) => fetchFrom(at, TypeError)(path, init);
    const logIn = async (email: string) => {
      const post = (path: string, input: object) =>
        request(`/auth/${path}`, {
          ...{ method: 'POST', headers: { 'content-type': 'application/json' } },
          body: JSON.stringify(input),
        });
      await post('email-otp/send-verification-otp', { email, type: 'sign-in' });
      await post('sign-in/email-otp', { email, otp: codes.get(email) });
    };

    return {
      /** この端末がサービスに送る Cookie。 */
      cookie: cookieHeader,
      openGame,
      openPay,
      openConsole,
      openAccount,
      /** ほかの画面が入れた Cookie。 */
      setCookie: (line: string) => jar.setCookieSync(line, at),
      atProvider,
      browser,
      openOps,
      openApproval,
      request,
      logIn,
      errors,
      network,
    };
  }

  return {
    app,
    codes,
    linkCodes,
    recheckCodes,
    codeLangs,
    outage,
    hold,
    place,
    device,
    operatorAuth,
  };
}

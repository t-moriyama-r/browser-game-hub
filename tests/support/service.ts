/**
 * 利用者から見えるものを全部つないだ状態。本物の API、ログイン、購入画面のページ、SDK を使い、
 * 代わりを置くのは、メールと決済会社とブラウザ(jsdom)だけ。
 */
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { JSDOM, requestInterceptor, VirtualConsole } from 'jsdom';
import { expect, onTestFinished, vi } from 'vitest';
import { createApp } from '@game-api/api';
import { createMemberAuth } from '@game-api/auth';
import { schema } from '@game-api/db';
import { FakePaymentProvider, type Checkout, type CheckoutInput } from '@game-api/payments';
import { SERVICE_NAME } from '@game-api/sdk/service';
import { windowPages } from '@game-api/window';
import { SERVICE_URL, type createHarness } from './harness.ts';

const bundle = async (entry: string) => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(`../../${entry}`, import.meta.url))],
    ...{ bundle: true, write: false, format: 'iife', target: 'es2022' },
  });
  return result.outputFiles[0]?.text ?? '';
};
const sdk = await bundle('packages/sdk/src/browser.ts');
const script = await bundle('apps/window/src/browser.ts');

/** 支払いは Stripe と同じ形で始まり、通知はお金の動かない決済から届く。 */
export class CardPayments extends FakePaymentProvider {
  override createCheckout({ orderId }: CheckoutInput): Promise<Checkout> {
    const action = { type: 'stripe', publishableKey: 'pk_test', clientSecret: orderId } as const;
    return Promise.resolve({ reference: `card_${orderId}`, action, expiresAt: null });
  }
}

/** Stripe が配るスクリプトの代わり。カードの入力欄のかわりに、押すと支払いが済むボタンを出す。 */
const STRIPE_JS = `
  window.Stripe = (key) => ({
    createEmbeddedCheckoutPage: async ({ fetchClientSecret, onComplete }) => {
      const orderId = await fetchClientSecret();
      const button = document.createElement('button');
      button.textContent = 'カードで支払う';
      button.onclick = () => window.payByCard(orderId).then(onComplete);
      return { mount: (box) => box.append(button), destroy: () => button.remove() };
    },
  });`;

type Message = [data: unknown, targetOrigin: string, ports?: MessagePort[]];

export function createService(h: Awaited<ReturnType<typeof createHarness>>) {
  const codes = new Map<string, string>();
  const auth = createMemberAuth({
    ...{ db: h.db, serviceOrigin: SERVICE_URL, secret: 'test-only-secret-test-only-secret' },
    sendCode: ({ email, code }) => {
      codes.set(email, code);
      return Promise.resolve();
    },
  });
  const links = { terms: '/terms', privacy: '/privacy', seller: '/seller' };
  const app = new Hono();
  app.route(
    '/',
    windowPages({ sdk, script, config: { serviceName: SERVICE_NAME, google: false, links } }),
  );
  app.route('/', createApp({ core: h.core, serviceOrigin: SERVICE_URL, auth }));

  /** 1台の端末。Cookie と localStorage を持ち、ほかの端末とは分かれている。 */
  function device() {
    const cookies = new Map<string, string>();
    const storage: Record<string, string> = {};
    const errors: unknown[] = [];

    /** そのページからの通信。ブラウザと同じく、Cookie はサービスのページからだけ付く。 */
    const fetchFrom = (origin: string) => async (input: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set('origin', origin);
      if (origin === SERVICE_URL) {
        headers.set('cookie', [...cookies].map(([name, value]) => `${name}=${value}`).join('; '));
      }
      const response = await app.request(new URL(input, origin).href, { ...init, headers });
      for (const line of response.headers.getSetCookie()) {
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
        ...{ url, runScripts: 'dangerously', virtualConsole },
        resources: {
          interceptors: [
            requestInterceptor((request) =>
              request.url.startsWith('https://js.stripe.com/')
                ? new Response(STRIPE_JS, { headers: { 'content-type': 'text/javascript' } })
                : app.request(request.url),
            ),
          ],
        },
        beforeParse: (window) => {
          Object.assign(window, { fetch: fetchFrom(origin), MessageChannel });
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
              if (popup) deliver(popup, SERVICE_URL, { source: opener, origin }, message);
              else early.push(message);
            },
          };
          const opener = {
            postMessage: (...message: Message) =>
              deliver(game, origin, { source: handle, origin: SERVICE_URL }, message),
          };
          void (async () => {
            const page = await app.request(String(target));
            await load(await page.text(), String(target), (window) => {
              popup = window;
              Object.assign(window, {
                opener,
                payByCard: async (orderId: string) => {
                  const order = await h.db.query.orders.findFirst({
                    where: eq(schema.orders.id, orderId),
                  });
                  await h.pay(orderId, order?.amount ?? 0);
                },
              });
            });
          })();
          return handle as unknown as Window;
        };
      });
      const { document } = dom.window;
      const wait = <T>(find: () => T) => vi.waitFor(find, { timeout: 5000 });

      return {
        document,
        click: (selector: string) => document.querySelector<HTMLElement>(selector)?.click(),
        /** 購入画面に、この文が出るまで待つ。画面の文字をすべて返す。 */
        see: (text: string) =>
          wait(() => {
            const shown = popup?.document.querySelector('main')?.textContent ?? '';
            expect(shown).toContain(text);
            return shown;
          }),
        press: (label: string) =>
          wait(() => {
            const buttons = [...(popup?.document.querySelectorAll('button') ?? [])];
            const button = buttons.find((b) => b.textContent === label && !b.disabled);
            if (!button) throw new Error(`「${label}」が押せません`);
            button.click();
          }),
        choose: (label: string) => {
          const choice = [...(popup?.document.querySelectorAll('label') ?? [])].find((l) =>
            l.textContent.includes(label),
          );
          choice?.querySelector('input')?.click();
        },
        type: (name: string, value: string) =>
          wait(() => {
            const input = popup?.document.querySelector<HTMLInputElement>(`input[name=${name}]`);
            if (!input) throw new Error(`${name} の欄がありません`);
            input.value = value;
          }),
        closed: () => wait(() => expect(popup).toBeUndefined()),
        /** 遊ぶ人がブラウザを閉じる。端末には localStorage が残る。 */
        leave: () => {
          Object.assign(storage, { ...dom.window.localStorage });
          dom.window.close();
        },
        wait,
      };
    }

    return { openGame, errors };
  }

  return { app, codes, device };
}

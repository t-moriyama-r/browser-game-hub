import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { createApp } from '@game-api/api';
import { createMemberAuth, type MemberAuthOptions } from '@game-api/auth';
import type { RecheckMail, SignInProvider } from '@game-api/contracts';
import type { GoogleProfile } from './google.ts';
import { SERVICE_URL, TERMS_VERSION, type createHarness } from './harness.ts';
import { leaveWith } from '../../apps/server/src/screens.ts';
import { chosenAt, lineAnswers, ssoKeys, type Person } from './sso.ts';

interface SentCode {
  email: string;
  code: string;
  linking?: SignInProvider;
  before?: RecheckMail;
  origin: string;
}

/** 画面を使わずに、サービスだけを動かす。 */
export function signInService(
  h: Awaited<ReturnType<typeof createHarness>>,
  formerOrigins: string[] = [],
  serviceOrigin = SERVICE_URL,
  /** 本番の組み立てを試すとき。省くと、ここで組み立てる。 */
  built?: Pick<ReturnType<typeof createApp>, 'request'>,
  more: Partial<MemberAuthOptions> = {},
) {
  const sent: SentCode[] = [];
  const outage = { mail: false };
  const told: string[] = [];
  const errors: unknown[] = [];
  const auth = createMemberAuth({
    ...{ db: h.db, serviceOrigin, termsVersion: TERMS_VERSION, providers: ssoKeys },
    secret: 'test-only-secret-test-only-secret',
    onLinked: (tx, link) => h.core.postLinked(tx, link),
    onNewDevice: ({ userId }) => Promise.resolve(void told.push(userId)),
    formerOrigins,
    onLeave: leaveWith(h.core),
    sendCode: (mail) =>
      outage.mail
        ? Promise.reject(new Error('メールを送れない'))
        : Promise.resolve(void sent.push(mail)),
    onError: (error) => void errors.push(error),
    hasBought: (userId, tx) => h.core.hasBought(userId, tx),
    ...more,
  });
  const app =
    built ??
    createApp({
      countryOf: () => 'JP',
      core: h.core,
      serviceOrigin,
      formerOrigins,
      auth,
    });
  const browser = (at = SERVICE_URL) => {
    const cookies = new Map<string, string>();
    /** Cookie の期限。ブラウザと同じく、過ぎたら送らない。 */
    const ends = new Map<string, number>();
    const request = async (method: string, path: string, body?: unknown) => {
      for (const [name, end] of ends) if (end <= Date.now()) cookies.delete(name);
      const response = await app.request(`${at}${path}`, {
        ...{ method, redirect: 'manual' },
        headers: {
          ...{ origin: at, 'content-type': 'application/json' },
          // 購入の画面と同じく、注文するたびに新しい番号を付ける。
          ...(path === '/app/orders' ? { 'idempotency-key': randomUUID() } : {}),
          cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      for (const line of response.headers.getSetCookie()) {
        const [name = '', value = ''] = (line.split(';')[0] ?? '').split(/=(.*)/s);
        if (/max-age=0/i.test(line)) cookies.delete(name);
        else cookies.set(name, value);
        const [, age] = /max-age=(\d+)/i.exec(line) ?? [];
        if (!Number(age)) ends.delete(name);
        else ends.set(name, Date.now() + Number(age) * 1000);
      }
      return response;
    };
    const post = (path: string, body: unknown = {}) => request('POST', `/auth/${path}`, body);
    /** url の画面で選んで戻る。person が null なら、途中でやめる。 */
    const back = async (
      provider: SignInProvider,
      url: string,
      person: Person | GoogleProfile | null,
      state?: string,
    ) => {
      const { answer, path } = chosenAt(provider, url, person ?? { id: '0' }, at);
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        const asked = input instanceof Request ? input.url : input.toString();
        return Promise.resolve(lineAnswers(asked, init) ?? Response.json(answer(asked)));
      });
      const response = await request('GET', path(state, !person));
      vi.unstubAllGlobals();
      const to = response.headers.get('location') ?? '';
      // マイページの画面だけが読む、戻ったときの結果。
      const came = response.headers.getSetCookie().find((one) => one.includes('came-back='));
      return { to, came: came?.split(';')[0]?.split('=')[1] ?? '', response };
    };
    return {
      ...{ cookies, request, post, back },
      /** 相手の画面で選んで、戻ってくるまで。戻り先を返す。 */
      come: async (provider: SignInProvider, person: Person | GoogleProfile) => {
        const started = await post('sign-in/social', {
          ...{ provider, callbackURL: '/signed-in', errorCallbackURL: '/sign-in-failed' },
        });
        const { url } = (await started.json()) as { url: string };
        return back(provider, url, person);
      },
      me: async () => {
        const response = await request('GET', '/app/me');
        return response.ok ? ((await response.json()) as { email: string }) : null;
      },
      login: async (email: string) => {
        await post('email-otp/send-verification-otp', { email, type: 'sign-in' });
        return post('sign-in/email-otp', { email, otp: sent.at(-1)?.code });
      },
    };
  };
  const reasonOf = async (response: Response) => [
    response.status,
    ((await response.json()) as { code?: string }).code,
  ];
  return { sent, told, errors, outage, browser, reasonOf, auth };
}

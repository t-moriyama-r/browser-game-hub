import { expect } from 'vitest';
import type { SignInProvider } from '@game-api/contracts';
import { chosenAtGoogle, google, returnedTo, type GoogleProfile } from './google.ts';
import { SERVICE_URL } from './harness.ts';

export const ssoKeys = {
  google,
  line: { clientId: 'line-client', clientSecret: 'line-secret' },
  github: { clientId: 'github-client', clientSecret: 'github-secret' },
};

/** 相手のサービスで選んだ人。LINE と GitHub は、利用者の番号だけを決める。extra は、頼んでいないのに届いたもの。 */
export interface Person {
  id: string;
  extra?: Record<string, unknown>;
}

const PLACES = {
  line: 'https://access.line.me/oauth2/v2.1/authorize',
  github: 'https://github.com/login/oauth/authorize',
};
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** 相手の画面で本人が選んだあと。answer は、サービスが相手に聞いたときの返事。よその住所なら undefined。 */
export function chosenAt(
  provider: SignInProvider,
  url: string,
  person: GoogleProfile | Person,
  at = SERVICE_URL,
): {
  answer: (asked: string) => unknown;
  path: (state?: string, gaveUp?: boolean) => string;
} {
  if (!('id' in person)) {
    const { token, path } = chosenAtGoogle(url, person);
    const isGoogle = (asked: string) => asked.startsWith('https://oauth2.googleapis.com/');
    return { answer: (asked) => (isGoogle(asked) ? token : undefined), path };
  }
  if (provider === 'google') throw new Error('Google で選んだ人は、アドレスも決めてください');
  const target = new URL(url);
  expect(target.origin + target.pathname).toBe(PLACES[provider]);
  expect(target.searchParams.get('client_id')).toBe(ssoKeys[provider].clientId);
  const { pathname } = returnedTo(target, provider, at);
  // アドレスも名前も頼まない。
  expect(target.searchParams.get('scope') ?? '').toBe(provider === 'line' ? 'openid' : '');
  const { id, extra = {} } = person;
  const answers: Record<string, unknown> =
    provider === 'line'
      ? {
          'https://api.line.me/oauth2/v2.1/token': {
            access_token: 'secret-access',
            id_token: `${part({ alg: 'none' })}.${part({ sub: id, ...extra })}.x`,
            expires_in: 2_592_000,
          },
        }
      : {
          'https://github.com/login/oauth/access_token': { access_token: 'secret-access' },
          'https://api.github.com/user': { id: Number(id), login: 'someone', ...extra },
          'https://api.github.com/user/emails':
            typeof extra.email === 'string'
              ? [{ email: extra.email, primary: true, verified: true }]
              : [],
        };
  return {
    answer: (asked) => answers[asked],
    path: (state = target.searchParams.get('state') ?? '', gaveUp = false) => {
      const query = new URLSearchParams({
        ...(gaveUp ? { error: 'access_denied' } : { code: `from-${provider}` }),
        state,
      });
      return `${pathname}?${query.toString()}`;
    },
  };
}

/** LINE の、権限を取り消す入口。revoked は、取り消しを頼まれたトークン。 */
export const lineDesk = {
  status: 204,
  revoked: [] as string[],
  /** この分だけ、断る。 */
  refuses: [] as string[],
  /** チャネルの鍵を作った数。 */
  keys: 0,
  reset() {
    Object.assign(this, { status: 204, refuses: [], keys: 0 });
    this.revoked.length = 0;
  },
};

/** 権限の取り消しへの返事。ほかの住所なら undefined。 */
export function lineAnswers(asked: string, init?: RequestInit): Response | undefined {
  const sent = new Request(asked, init);
  if (asked === 'https://api.line.me/oauth2/v3/token') {
    expect(sent.method).toBe('POST');
    const form = new URLSearchParams(String(init?.body as URLSearchParams));
    expect(Object.fromEntries(form)).toEqual({
      grant_type: 'client_credentials',
      ...{ client_id: ssoKeys.line.clientId, client_secret: ssoKeys.line.clientSecret },
    });
    lineDesk.keys += 1;
    return Response.json({ token_type: 'Bearer', access_token: 'channel', expires_in: 900 });
  }
  if (asked !== 'https://api.line.me/user/v1/deauthorize') return undefined;
  expect(sent.method).toBe('POST');
  expect(sent.headers.get('authorization')).toBe('Bearer channel');
  const { userAccessToken } = JSON.parse(String(init?.body as string)) as {
    userAccessToken: string;
  };
  lineDesk.revoked.push(userAccessToken);
  const isRefused = lineDesk.refuses.includes(userAccessToken);
  return new Response(null, { status: isRefused ? 403 : lineDesk.status });
}

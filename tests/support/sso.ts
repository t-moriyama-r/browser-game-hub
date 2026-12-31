import { expect } from 'vitest';
import type { SignInProvider } from '@game-api/contracts';
import { chosenAtGoogle, google, type GoogleProfile } from './google.ts';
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
  expect(target.searchParams.get('redirect_uri')).toBe(`${at}/auth/callback/${provider}`);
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
      return `/auth/callback/${provider}?${query.toString()}`;
    },
  };
}

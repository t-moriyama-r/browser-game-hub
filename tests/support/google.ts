import { expect } from 'vitest';
import { SERVICE_URL } from './harness.ts';

export const google = { clientId: 'google-client', clientSecret: 'google-secret' };

export interface GoogleProfile {
  sub: string;
  email: string;
  email_verified: boolean;
  name?: string;
  picture?: string;
  /** 会社や学校が管理するアカウントの、組織のドメイン。省くと、アドレスのドメインにする。 */
  hd?: string | undefined;
}

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** Google の画面で本人が選んだあと。url は、こちらが開かせた Google の住所。path は戻る先、token は Google に聞くと返る答え。 */
export function chosenAtGoogle(url: string, profile: GoogleProfile) {
  const target = new URL(url);
  expect(target.origin).toBe('https://accounts.google.com');
  expect(target.searchParams.get('client_id')).toBe(google.clientId);
  expect(target.searchParams.get('redirect_uri')).toBe(`${SERVICE_URL}/auth/callback/google`);
  // 名前と顔写真(profile)は聞かない。
  expect(target.searchParams.get('scope')).toBe('openid email');
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    ...{ iss: 'https://accounts.google.com', aud: google.clientId, iat: now, exp: now + 3600 },
    ...{ hd: profile.email.split('@')[1], ...profile },
  };
  const token = {
    access_token: 'secret-access',
    id_token: `${part({ alg: 'none' })}.${part(claims)}.x`,
    expires_in: 3600,
  };
  /** 途中でやめると、エラーを持って戻る。 */
  const path = (state = target.searchParams.get('state') ?? '', gaveUp = false) => {
    const query = new URLSearchParams({
      ...(gaveUp ? { error: 'access_denied' } : { code: 'from-google' }),
      state,
    });
    return `/auth/callback/google?${query.toString()}`;
  };
  return { token, path };
}

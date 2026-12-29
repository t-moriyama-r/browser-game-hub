import { createHash, randomBytes } from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';

/** 残しておくパスキー。秘密の部分は、本人の端末から出ない。 */
export interface StoredPasskey {
  id: string;
  publicKey: string;
  counter: number;
}

/** 断るわけ。画面にそのまま出す。 */
export class Refused extends Error {}

const UNCONFIRMED = 'パスキーを確かめられませんでした';

/** 確かめる部品は、合わない答えを Error で知らせる。どこが違ったかは、相手には教えない。 */
async function confirm<T>(verify: () => Promise<T>): Promise<T> {
  try {
    return await verify();
  } catch (cause) {
    throw new Refused(UNCONFIRMED, { cause });
  }
}

/** 本人の端末にあるパスキーで確かめる。いつも、指紋や顔などで本人と確かめたものだけを受ける。 */
export function passkeyChecks(serviceOrigin: string) {
  const { hostname } = new URL(serviceOrigin);
  const expected = { expectedOrigin: serviceOrigin, expectedRPID: hostname };

  return {
    registration: (who: { id: string; name: string; site: string }, known: { id: string }[]) =>
      generateRegistrationOptions({
        ...{ rpName: who.site, rpID: hostname, userName: who.name },
        userID: new TextEncoder().encode(who.id),
        attestationType: 'none',
        excludeCredentials: known.map(({ id }) => ({ id })),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      }),

    async register(expectedChallenge: string, response: unknown): Promise<StoredPasskey> {
      const { registrationInfo } = await confirm(() =>
        verifyRegistrationResponse({
          ...{ ...expected, expectedChallenge },
          response: response as RegistrationResponseJSON,
        }),
      );
      if (!registrationInfo) throw new Refused(UNCONFIRMED);
      const { id, publicKey, counter } = registrationInfo.credential;
      return { id, counter, publicKey: Buffer.from(publicKey).toString('base64url') };
    },

    question: (allowed?: { id: string }[]) =>
      generateAuthenticationOptions({
        ...{ rpID: hostname, userVerification: 'required' as const },
        ...(allowed ? { allowCredentials: allowed.map(({ id }) => ({ id })) } : {}),
      }),

    /** 合っていれば、残しておく回数を返す。 */
    async answer(
      expectedChallenge: string,
      response: unknown,
      { id, publicKey, counter }: StoredPasskey,
    ): Promise<number> {
      const { verified, authenticationInfo } = await confirm(() =>
        verifyAuthenticationResponse({
          ...{ ...expected, expectedChallenge, response: response as AuthenticationResponseJSON },
          credential: {
            ...{ id, counter },
            publicKey: new Uint8Array(Buffer.from(publicKey, 'base64url')),
          },
        }),
      );
      if (!verified) throw new Refused(UNCONFIRMED);
      return authenticationInfo.newCounter;
    },
  };
}

/** 合言葉は乱数なので、鍵なしのハッシュで元に戻せない。 */
export const digest = (token: string) => createHash('sha256').update(token).digest('base64url');
export const newToken = () => randomBytes(32).toString('base64url');

/** そのパスの下だけで使い、画面のスクリプトからも、ほかのサイトからも使えない Cookie。 */
export const cookieFor =
  (path: string, serviceOrigin: string) =>
  (name: string, value: string, life: number): string =>
    [
      `${name}=${value}`,
      ...[`Path=${path}`, 'HttpOnly', 'SameSite=Strict', `Max-Age=${Math.floor(life / 1000)}`],
      ...(new URL(serviceOrigin).protocol === 'https:' ? ['Secure'] : []),
    ].join('; ');

export function readCookie(request: Request, name: string): string | undefined {
  const pairs = (request.headers.get('cookie') ?? '').split('; ').map((pair) => pair.split('='));
  return pairs.find(([key]) => key === name)?.[1];
}

export function reply(value: unknown, cookies: string[]): Response {
  const response = Response.json(value, { headers: { 'cache-control': 'no-store' } });
  for (const line of cookies) response.headers.append('set-cookie', line);
  return response;
}

export const refuse = (message: string, status: number) =>
  Response.json({ error: { code: 'forbidden', message } }, { status });

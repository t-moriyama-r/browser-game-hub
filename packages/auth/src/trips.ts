/** ログインではない用事で、SSO の画面に行って戻るまで。戻っても、ログインも会員登録もさせない。 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { github, google, line } from 'better-auth/social-providers';
import { and, eq, gt } from 'drizzle-orm';
import type { SignInProvider } from '@game-api/contracts';
import { schema, type Database } from '@game-api/db';

const { verifications } = schema;
const KEEP_MS = 10 * 60_000;
/** 印は、控えより長く持たせる。期限が切れてから戻った人に、何が終わらなかったのかを伝えるため。 */
const MARK_SECONDS = 60 * 60;
const ANSWER_MS = 10_000;

/** leaving は退会の前の確かめ直し。revoking は、LINE に残った連携の解除。 */
const PURPOSES = ['leaving', 'revoking'] as const;
export type Purpose = (typeof PURPOSES)[number];

interface Trip {
  purpose: Purpose;
  provider: SignInProvider;
  codeVerifier: string;
  state: string;
  /** 退会を頼んだログイン。 */
  session?: string | undefined;
}

type Keys = Partial<Record<SignInProvider, { clientId: string; clientSecret: string }>>;

export function createTrips({
  db,
  digest,
  keys,
}: {
  db: Database;
  digest: (purpose: string, value: string) => string;
  keys: Keys;
}) {
  const random = () => randomBytes(32).toString('base64url');
  const keyOf = (token: string) => `trip:${digest('trip', token)}`;
  const cookieName = (isSecure: boolean) => (isSecure ? '__Host-trip' : 'trip');
  const cookie = (value: string, seconds: number, isSecure: boolean) =>
    [
      `${cookieName(isSecure)}=${value}`,
      ...['Path=/', `Max-Age=${seconds}`, 'HttpOnly', 'SameSite=Lax'],
      ...(isSecure ? ['Secure'] : []),
    ].join('; ');

  /** ログインと同じ範囲だけを頼む。LINE では、前に同意していれば、同意の画面は出ない。 */
  const providerOf = (provider: SignInProvider) => {
    const found = keys[provider];
    if (!found) return null;
    const base = { ...found, disableDefaultScope: true };
    if (provider === 'google')
      return google({ ...base, prompt: 'select_account', scope: ['openid'] });
    return provider === 'line' ? line({ ...base, scope: ['openid'] }) : github(base);
  };
  const returnTo = (origin: string, provider: SignInProvider) =>
    `${origin}/auth/confirm/${provider}`;

  async function ask(
    { provider, codeVerifier }: Trip,
    { code, origin }: { code: string; origin: string },
  ): Promise<{ accountId: string; token: string } | null> {
    const target = providerOf(provider);
    const redirectURI = returnTo(origin, provider);
    const tokens = await target?.validateAuthorizationCode({ code, codeVerifier, redirectURI });
    if (!target || !tokens) return null;
    const found = (await target.getUserInfo(tokens))?.data as
      { sub?: string; id?: string | number } | undefined;
    const accountId = found?.sub ?? found?.id;
    return accountId === undefined
      ? null
      : { accountId: String(accountId), token: tokens.accessToken ?? '' };
  }

  return {
    cleared: (isSecure: boolean) => cookie('', 0, isSecure),
    tokenIn: (cookies: [name: string, value: string][], isSecure: boolean) =>
      new Map(cookies).get(cookieName(isSecure)) ?? '',

    /** 何のために行ったか。印がなければ null。 */
    purposeOf: (token: string): Purpose | null =>
      PURPOSES.find((purpose) => token.startsWith(`${purpose}.`)) ?? null,

    /** 行き先と、戻ったときに同じブラウザだと確かめる Cookie。鍵のない SSO なら null。 */
    async start(
      { purpose, provider, session }: Pick<Trip, 'purpose' | 'provider' | 'session'>,
      { origin, isSecure }: { origin: string; isSecure: boolean },
    ): Promise<{ url: string; cookie: string } | null> {
      const target = providerOf(provider);
      if (!target) return null;
      // 控えが消えたあとでも、何のために行ったのかが分かるようにする。
      const [token, state, codeVerifier] = [`${purpose}.${random()}`, random(), random()];
      const trip: Trip = {
        purpose,
        provider,
        codeVerifier,
        state: digest('state', state),
        session,
      };
      const redirectURI = returnTo(origin, provider);
      const url = await target.createAuthorizationURL({ state, codeVerifier, redirectURI });
      await db.insert(verifications).values({
        ...{ identifier: keyOf(token), value: JSON.stringify(trip) },
        expiresAt: new Date(Date.now() + KEEP_MS),
      });
      return { url: url.toString(), cookie: cookie(token, MARK_SECONDS, isSecure) };
    },

    /** 戻ってきた人の用事。1回だけ読める。 */
    async finish(token: string, state: string): Promise<Trip | null> {
      const [row] = await db
        .delete(verifications)
        .where(
          and(eq(verifications.identifier, keyOf(token)), gt(verifications.expiresAt, new Date())),
        )
        .returning({ value: verifications.value });
      if (!row) return null;
      const trip = JSON.parse(row.value) as Trip;
      const [expected, given] = [trip.state, digest('state', state)].map((one) => Buffer.from(one));
      return expected && given && timingSafeEqual(expected, given) ? trip : null;
    },

    /** 相手に聞いて、利用者の番号とトークンを受け取る。答えがなければ null。待つのは10秒まで。 */
    arrive: (
      trip: Trip,
      from: { code: string; origin: string },
    ): Promise<{ accountId: string; token: string } | null> =>
      Promise.race([
        ask(trip, from),
        new Promise<null>((resolve) => setTimeout(resolve, ANSWER_MS, null).unref()),
      ]),
  };
}

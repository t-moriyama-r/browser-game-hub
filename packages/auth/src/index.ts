import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError } from 'better-auth/api';
import { emailOTP } from 'better-auth/plugins';
import { eq } from 'drizzle-orm';
import { languageOf, openedOrigin, SIGNED_IN_COOKIE, type Lang } from '@game-api/contracts';
import {
  recordConsent,
  schema,
  takeLimit,
  withoutValues,
  type Database,
  type Limit,
} from '@game-api/db';

/** ログインの差し替え口。会員の情報や購入の処理は、どの方法でログインしたかを知らない。 */
export interface MemberAuth {
  /** handle が答える入口。`POST /auth/sign-out` のように書く。 */
  entries: string[];
  /** /auth の下への依頼を受ける。 */
  handle(request: Request): Promise<Response>;
  /** ログインしている会員の番号。していなければ null。 */
  authenticate(request: Request): Promise<string | null>;
  /** ログインの Cookie に、こちらの署名があるか。データベースを使わない。いまも使えるかは authenticate で決める。 */
  hasSignedCookie(request: Request): boolean;
}

export interface MemberAuthOptions {
  db: Database;
  /** 購入画面のオリジン。Cookie はここだけで使う。 */
  serviceOrigin: string;
  /** 前に使っていた住所。そこで開いた購入画面では、ログインの Cookie も、Google からの戻り先も、その住所にする。 */
  formerOrigins?: string[];
  /** Cookie の署名と、番号を読めない形にするための鍵。32文字以上。 */
  secret: string;
  /** いま出している規約の版。ログインの画面で同意したことを、この版で残す。 */
  termsVersion: string;
  /** origin は、番号を入れてよい画面の住所。 */
  sendCode: (input: { email: string; code: string; lang: Lang; origin: string }) => Promise<void>;
  /** 会員が、初めて使うブラウザでログインした。会員になったときは呼ばない。 */
  onNewDevice: (login: { userId: string }) => Promise<void>;
  /** 省くと、メールの番号だけでログインする。 */
  google?: { clientId: string; clientSecret: string };
  /** 接続元。前にプロキシを置くときは、そのプロキシが書いた値だけを返すこと。 */
  clientIp?: (request: Request) => string | null;
  /** 思いがけない誤りの記録。会員のアドレスなどの値は、外してから渡す。 */
  onError?: (...details: unknown[]) => void;
}

export const CODE_MINUTES = 5;
const CODE_ATTEMPTS = 3;

/** 番号を送る回数。1通で3回まで試せるので、これがそのまま、当てずっぽうに試せる回数の上限になる。 */
const SENDS_PER_EMAIL: Limit[] = [
  { max: 5, seconds: 10 * 60 },
  { max: 20, seconds: 24 * 60 * 60 },
];
const SENDS_PER_IP: Limit = { max: 30, seconds: 60 * 60 };

/** 新しい端末の知らせを送る回数。 */
const NOTICES_PER_MEMBER: Limit = { max: 10, seconds: 24 * 60 * 60 };

/** このブラウザでログインしたことのある会員の印。ログアウトしても残す。 */
const DEVICE_COOKIE = 'signed-in-before';
const DEVICE_SECONDS = 400 * 24 * 60 * 60;
/** 1つのブラウザで覚えておく会員の数。家族で使うときのため。 */
const MAX_KNOWN = 5;

/** Google から戻った小窓が、元の画面に知らせて閉じるページ。 */
const SIGN_IN_ENDED = '/pay/signed-in?error=refused';

const SEND_CODE = '/auth/email-otp/send-verification-otp';
/** 部品が持つほかの入口(名前の書き換えなど)は、会員の決まりを通らないので閉じておく。 */
const ALLOWED = new Set([
  `POST ${SEND_CODE}`,
  'POST /auth/sign-in/email-otp',
  'POST /auth/sign-in/social',
  'GET /auth/callback/google',
  'POST /auth/sign-out',
]);

/**
 * Google が、いまの持ち主を保証しているアドレスか。Gmail と、Google Workspace の組織のもの。
 * https://developers.google.com/identity/sign-in/web/backend-auth
 */
const isKeptByGoogle = ({ email, email_verified: isVerified, hd }: Record<string, unknown>) =>
  isVerified === true &&
  (/@gmail\.com$/i.test(String(email)) || (typeof hd === 'string' && hd !== ''));

/** Better Auth を使ったログイン。メールの6桁の番号と Google。 */
export function createMemberAuth(options: MemberAuthOptions): MemberAuth {
  const { db, serviceOrigin, formerOrigins = [], secret, sendCode, google, clientIp } = options;
  const report = (...details: unknown[]) =>
    (options.onError ?? console.error)(...details.map(withoutValues));
  if (secret.length < 32) throw new Error('ログイン用の鍵は32文字以上にしてください');
  const digest = (purpose: string, value: string) =>
    createHmac('sha256', secret).update(`${purpose}:${value}`).digest('base64url');

  /** 番号を送る依頼ごとの、送れなかった印。部品は送信の失敗を握りつぶし、送れたと答えてしまう。 */
  const sending = new AsyncLocalStorage<{ failed: boolean; lang: Lang }>();

  /** いま受けている依頼で、ログインした会員。 */
  const signingIn = new AsyncLocalStorage<Login>();

  const authAt = (origin: string) =>
    betterAuth({
      ...{ baseURL: origin, basePath: '/auth', secret, trustedOrigins: [origin] },
      database: drizzleAdapter(db, {
        provider: 'pg',
        schema: {
          user: schema.users,
          account: schema.userAccounts,
          session: schema.userSessions,
          verification: schema.verifications,
        },
      }),
      // トークン、名前、顔写真、接続元は残さないので、列ごと置いていない。部品の起動時の点検は、その列を必須と
      // みなして止まるため切る。足りない列に書こうとしたときは、書き込みの時点でエラーになる。
      advanced: {
        database: { generateId: 'uuid', validateSchema: false },
        // 部品は、テスト環境だと思うと行き先の確認を自分で切る。環境変数の置き間違いで外れないように決めておく。
        ...{ disableOriginCheck: false, disableCSRFCheck: false },
      },
      // 下の takeLimit で、メールアドレスごとにも数える。部品の 429 には理由の記号がないので、有効にすると、画面が混雑と取り違える。
      rateLimit: { enabled: false },
      telemetry: { enabled: false },
      // 部品が自分で記録に出すものも、値を外してから出す。
      logger: { log: (_level, message, ...details: unknown[]) => report(message, ...details) },
      // 思いがけない誤りは、部品に記録させず、呼び出し側へ投げる。
      onAPIError: { throw: true },
      session: { expiresIn: 30 * 24 * 60 * 60, updateAge: 24 * 60 * 60 },
      account: {
        fields: { providerId: 'provider' },
        // 相手がメールアドレスを確認済みのときだけ、同じアドレスの会員にまとめる。
        accountLinking: { enabled: true, requireLocalEmailVerified: true },
      },
      ...(google
        ? {
            socialProviders: {
              google: {
                ...google,
                prompt: 'select_account' as const,
                // はじめのままだと、使わない名前と顔写真まで聞く。
                disableDefaultScope: true,
                scope: ['openid', 'email'],
                mapProfileToUser: (profile) => ({ emailVerified: isKeptByGoogle({ ...profile }) }),
              },
            },
          }
        : {}),
      plugins: [
        emailOTP({
          ...{ otpLength: 6, expiresIn: CODE_MINUTES * 60, allowedAttempts: CODE_ATTEMPTS },
          // 6桁は総当たりが速いので、鍵なしのハッシュでは元の番号が分かってしまう。
          storeOTP: { hash: (code) => Promise.resolve(digest('code', code)) },
          sendVerificationOTP: async ({ email, otp }) => {
            const lang = sending.getStore()?.lang ?? 'ja';
            try {
              await sendCode({ email, code: otp, lang, origin });
            } catch (error) {
              const current = sending.getStore();
              if (current) current.failed = true;
              throw error;
            }
          },
        }),
      ],
      databaseHooks: {
        user: {
          create: {
            before: ({ id, email, emailVerified }) => {
              // 確認できていないアドレスで会員を作ると、後から本人が入れなくなる。
              if (!emailVerified) {
                throw new APIError('FORBIDDEN', { message: 'メールアドレスが確認されていません' });
              }
              // 名前も顔写真も使わないので、受け取らない。
              return Promise.resolve({
                data: { ...(id ? { id } : {}), email, emailVerified, ...NO_PROFILE },
              });
            },
            after: () => {
              const login = signingIn.getStore();
              if (login) login.isNew = true;
              return Promise.resolve();
            },
          },
        },
        account: {
          create: {
            // Google の API は使わないので、トークンは残さない。
            before: ({ userId, providerId, accountId }) =>
              Promise.resolve({ data: { ...{ userId, providerId, accountId }, ...NO_TOKENS } }),
          },
          update: { before: () => Promise.resolve({ data: { ...NO_TOKENS } }) },
        },
        session: {
          create: {
            before: async (session) => {
              const user = await db.query.users.findFirst({
                where: eq(schema.users.id, session.userId),
              });
              if (user?.status !== 'active' || user.deletedAt) {
                const refusal = {
                  code: 'ACCOUNT_NOT_USABLE',
                  message: 'このアカウントは使えません',
                };
                throw new APIError('FORBIDDEN', refusal);
              }
              const login = signingIn.getStore();
              if (login) login.user = { id: user.id, forgottenAt: user.devicesForgottenAt };
              return { data: { ...session, ipAddress: undefined, userAgent: undefined } };
            },
            // ログインの画面には、続けると規約に同意すると書いてある。入れたときだけ残す。
            after: ({ userId }) =>
              recordConsent(db, { userId, role: 'member', version: options.termsVersion }),
          },
        },
      },
    });

  const current = authAt(serviceOrigin);
  const former = new Map(formerOrigins.map((origin) => [origin, authAt(origin)]));
  /** 開いている住所のもの。知らない住所なら、いまの住所のものにする。 */
  const authFor = (request: Request) =>
    former.get(openedOrigin(request.url, { serviceOrigin, formerOrigins })) ?? current;

  /** 中身を読む。部品にも渡せるように、写しから読む。 */
  async function bodyOf(request: Request) {
    const body: unknown = await request
      .clone()
      .json()
      .catch(() => null);
    return body as { email?: unknown; type?: unknown } | null;
  }

  async function isSendingTooMuch(request: Request): Promise<boolean> {
    const input = await bodyOf(request);
    const email = typeof input?.email === 'string' ? input.email.trim().toLowerCase() : '';
    const ip = clientIp?.(request);
    const checks = [
      ...(ip ? [{ key: `ip:${digest('ip', ip)}`, limit: SENDS_PER_IP }] : []),
      ...SENDS_PER_EMAIL.map((limit) => ({
        key: `email:${limit.seconds}:${digest('email', email)}`,
        limit,
      })),
    ];
    for (const { key, limit } of checks) {
      if (!(await takeLimit(db, key, limit))) return true;
    }
    return false;
  }

  /** 送れなくても、回数には数えたままにする。番号は作られているので、戻すと当てずっぽうに試せる回数が増える。 */
  async function requestCode(request: Request): Promise<Response> {
    // ログイン以外の種類だと、部品は会員にだけ送る。返事や速さから、会員かどうかが分かってしまう。
    if ((await bodyOf(request))?.type !== 'sign-in') {
      return Response.json({ message: 'Not found' }, { status: 404 });
    }
    if (await isSendingTooMuch(request)) {
      const message =
        '確認コードの送信回数が上限に達しました。時間をおいて、もう一度お試しください';
      return Response.json({ code: 'TOO_MANY_CODES', message }, { status: 429 });
    }
    const lang = languageOf(request.headers.get('accept-language'));
    const result = { failed: false, lang };
    const response = await sending.run(result, () => authFor(request).handler(request));
    if (!result.failed) return response;
    const message =
      '確認コードを送信できませんでした。メールアドレスを確認し、少し待ってからもう一度お試しください';
    return Response.json({ code: 'CODE_NOT_SENT', message }, { status: 503 });
  }

  /** ログインできたら、このブラウザを覚える。覚えていないブラウザなら、本人に知らせる。 */
  async function noteDevice(request: Request, response: Response, { user, isNew }: Login) {
    const session = response.headers.getSetCookie().find((line) => SESSION_COOKIE.test(line));
    if (!user || !session) return;
    const mark = digest('device', `${user.id}:${user.forgottenAt?.getTime() ?? 0}`).slice(0, 22);
    // 手で書き換えられた値を、そのまま返事に書き戻さない。
    const known = (new Map(cookiesOf(request)).get(DEVICE_COOKIE) ?? '')
      .split('.')
      .filter((one) => /^[\w-]{22}$/.test(one));
    const kept = [mark, ...known.filter((one) => one !== mark)].slice(0, MAX_KNOWN).join('.');
    const attributes = session
      .split(/; */)
      .slice(1)
      .filter((one) => !/^(max-age|expires)=/i.test(one));
    response.headers.append(
      'set-cookie',
      [`${DEVICE_COOKIE}=${kept}`, `Max-Age=${DEVICE_SECONDS}`, ...attributes].join('; '),
    );
    if (isNew || known.includes(mark)) return;
    try {
      if (await takeLimit(db, `new-device:${user.id}`, NOTICES_PER_MEMBER))
        await options.onNewDevice({ userId: user.id });
    } catch (error) {
      // 知らせを出せなくても、ログインは止めない。
      report(error);
    }
  }

  return {
    entries: [...ALLOWED],

    async handle(request) {
      const { pathname } = new URL(request.url);
      if (!ALLOWED.has(`${request.method} ${pathname}`)) {
        return Response.json({ message: 'Not found' }, { status: 404 });
      }
      if (pathname === SEND_CODE) return requestCode(request);
      const login: Login = { user: null, isNew: false };
      const response = await signingIn.run(login, () => authFor(request).handler(request));
      // 断ったときも、小窓に部品の返事を見せずに、元の画面へ戻す。
      if (request.method === 'GET' && response.status === 403) {
        return new Response(null, { status: 302, headers: { location: SIGN_IN_ENDED } });
      }
      await noteDevice(request, response, login);
      return withSignedInMark(response);
    },

    async authenticate(request) {
      const session = await authFor(request).api.getSession({ headers: request.headers });
      return session?.user.id ?? null;
    },

    hasSignedCookie(request) {
      return cookiesOf(request).some(([name, value]) => {
        if (!name.endsWith('session_token')) return false;
        const end = value.lastIndexOf('.');
        const expected = createHmac('sha256', secret).update(value.slice(0, end)).digest();
        const given = Buffer.from(value.slice(end + 1), 'base64');
        return end > 0 && given.length === expected.length && timingSafeEqual(given, expected);
      });
    },
  };
}

interface Login {
  user: { id: string; forgottenAt: Date | null } | null;
  /** この依頼で会員になった。 */
  isNew: boolean;
}

function cookiesOf(request: Request): [name: string, value: string][] {
  return (request.headers.get('cookie') ?? '').split(/; */).map((pair) => {
    const [name = '', ...value] = pair.split('=');
    try {
      return [name, decodeURIComponent(value.join('=').replace(/^"(.*)"$/, '$1'))];
    } catch {
      return [name, ''];
    }
  });
}

const SESSION_COOKIE = /^[^=;]*session_token=/;

/** ログインの Cookie と同じ期限と範囲で、画面のスクリプトから読める印を付ける。ログアウトでは一緒に消える。 */
function withSignedInMark(response: Response): Response {
  for (const line of response.headers.getSetCookie()) {
    if (!SESSION_COOKIE.test(line)) continue;
    const [, ...attributes] = line.split(/; */);
    const readable = attributes.filter((attribute) => !/^httponly$/i.test(attribute));
    response.headers.append('set-cookie', [`${SIGNED_IN_COOKIE}=1`, ...readable].join('; '));
  }
  return response;
}

const NO_PROFILE = { name: undefined, image: undefined };
const NO_TOKENS = {
  accessToken: undefined,
  refreshToken: undefined,
  idToken: undefined,
  accessTokenExpiresAt: undefined,
  refreshTokenExpiresAt: undefined,
  scope: undefined,
  password: undefined,
};

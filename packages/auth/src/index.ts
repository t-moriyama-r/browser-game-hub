import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError, createAuthEndpoint } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { line } from 'better-auth/social-providers';
import { and, eq } from 'drizzle-orm';
import {
  isEmail,
  languageOf,
  MAILS_CROWDED,
  openedOrigin,
  SIGNED_IN_COOKIE,
  signInProviders,
  isSettled,
  type Lang,
  cameBackCookie,
  type CameBack,
  type LeaveResult,
  type RecheckKind,
  type RecheckMail,
  type RevokeResult,
  writeCameBack,
  type SignInProvider,
} from '@game-api/contracts';
import {
  BY_CODE,
  recordConsent,
  schema,
  takeLimit,
  withoutValues,
  type Database,
  type Limit,
  type Transaction,
} from '@game-api/db';
import {
  createPending,
  LINKABLE_MS,
  type Arrival,
  type ChangeCodes,
  type CodeRefusal,
  type PendingKind,
} from './pending.ts';
import { createLineRevoker, type LineRevoker } from './revocations.ts';
import { createTrips, type Purpose } from './trips.ts';

export { createLineRevoker, type LineRevoker } from './revocations.ts';

/** ログインの差し替え口。会員の情報や購入の処理は、どの方法でログインしたかを知らない。 */
export interface MemberAuth {
  /** handle が答える入口。`POST /auth/sign-out` のように書く。 */
  entries: string[];
  /** /auth の下への依頼を受ける。 */
  handle(request: Request): Promise<Response>;
  /** ログインしている会員の番号。していなければ null。 */
  authenticate(request: Request): Promise<string | null>;
  /**
   * このブラウザで、その会員がまたログインしても知らせないようにする Cookie。端末をすべて忘れさせた本人に渡す。
   * hasCode は、届いた番号で入ったか、番号を入れて押した人のとき。
   */
  remember(
    request: Request,
    userId: string,
    forget: () => Promise<void>,
    options: { hasCode: boolean },
  ): Promise<string | null>;
  /** 取り消せない操作の前に、登録したアドレスへ番号を送る。いまのログインと、その操作だけで使える。 */
  sendRecheck(request: Request, kind: RecheckKind): Promise<SentRecheck>;
  /** その番号を確かめる関数を返す。操作と同じ処理の中で、会員の行を押さえてから呼ぶ。合えば null が返る。 */
  recheck(
    request: Request,
    kind: RecheckKind,
    given: string,
  ): Promise<(tx: Transaction, email: string | null) => Promise<CodeRefusal | null>>;
  /** アドレスを変えるための番号を、いまのアドレスと、変えた先の to に、別々に送る。 */
  sendChange(request: Request, to: string): Promise<SentRecheck | 'same'>;
  /** その2つを確かめる関数を返す。recheck と同じところで呼ぶ。両方が合えば、変えた先のアドレスが返る。 */
  recheckChange(
    request: Request,
    given: ChangeCodes,
  ): Promise<
    (
      tx: Transaction,
      email: string | null,
    ) => Promise<{ to: string } | { refused: CodeRefusal; which: keyof ChangeCodes }>
  >;
  /** いまのログイン。していなければ null。 */
  sessionOf(request: Request): Promise<{ id: string; openedBy: string | null } | null>;
  /** 退会の前に、つないだ SSO で入り直してもらう。行き先と Cookie を返す。鍵のない SSO なら null。 */
  startLeaving(
    request: Request,
    provider: SignInProvider,
  ): Promise<{ url: string; cookie: string } | null>;
  /** LINE に頼みそこねた取り消しを、もう一度頼む。 */
  revoker: LineRevoker;
  /** ログインの Cookie に、こちらの署名があるか。データベースを使わない。いまも使えるかは authenticate で決める。 */
  hasSignedCookie(request: Request): boolean;
}

type SentRecheck = 'sent' | 'crowded' | 'too_many' | 'not_sent' | 'signed_out';

/** wrong は番号の間違い、unsent は番号のメールの送信の失敗。 */
export type CodeTrouble = 'wrong' | 'unsent';

export interface MemberAuthOptions {
  db: Database;
  /** 購入画面のオリジン。Cookie はここだけで使う。 */
  serviceOrigin: string;
  /** 前に使っていた住所。そこで開いた購入画面では、ログインの Cookie も、SSO からの戻り先も、その住所にする。 */
  formerOrigins?: string[];
  /** Cookie の署名と、番号を読めない形にするための鍵。32文字以上。 */
  secret: string;
  /** いま出している規約の版。ログインの画面で同意したことを、この版で残す。 */
  termsVersion: string;
  /** origin は、番号を入れてよい画面の住所。linking があれば、その SSO を会員につなぐための番号。before があれば、その操作の前の番号。 */
  sendCode: (input: {
    email: string;
    code: string;
    lang: Lang;
    origin: string;
    linking?: SignInProvider;
    before?: RecheckMail;
  }) => Promise<void>;
  /** 会員が、初めて使うブラウザでログインした。会員になったときは呼ばない。 */
  onNewDevice: (login: { userId: string }) => Promise<void>;
  /** SSO が会員につながった。ここで失敗したら、つながない。 */
  onLinked: (
    tx: Database | Transaction,
    link: { userId: string; provider: SignInProvider },
  ) => Promise<void>;
  /** SSO で確かめ直した会員を消す。confirm は、会員の行を押さえた同じ処理の中で呼び、false なら消さない。消したら true。省くと、消さない。 */
  onLeave:
    | ((userId: string, confirm: (tx: Transaction) => Promise<boolean>) => Promise<boolean>)
    | undefined;
  /** 使える SSO の鍵。省くと、メールの番号だけでログインする。 */
  providers?: SignInKeys;
  /** 確認コードを送る回数。 */
  limits?: CodeLimits;
  /** 確認コードに使えるメールの数。サービス全体で数える。省くと、限らない。 */
  mailShare?: {
    /** まだ送れるか。数えはしない。 */
    hasRoom: () => Promise<boolean>;
    /** 1通分を使う。false なら送らない。 */
    take: () => Promise<boolean>;
  };
  /** 番号が合わなかったか、番号のメールを送れなかった。1回ごとに呼ぶ。運営が、急に増えたことに気づくため。 */
  onCodeTrouble?: (trouble: CodeTrouble, error?: unknown) => void;
  /** 返金していない、本当の購入がある会員か。省くと、だれも買っていないとみなす。 */
  hasBought?: (userId: string, tx: Transaction) => Promise<boolean>;
  /** 接続元。前にプロキシを置くときは、そのプロキシが書いた値だけを返すこと。 */
  clientIp?: (request: Request) => string | null;
  /** 思いがけない誤りの記録。会員のアドレスなどの値は、外してから渡す。 */
  onError?: (...details: unknown[]) => void;
}

export type SignInKeys = Partial<
  Record<SignInProvider, { clientId: string; clientSecret: string }>
>;

export const CODE_MINUTES = 5;
export const CODE_ATTEMPTS = 3;

/** 確認コードを送る回数のうち、設定で変えるもの。会員ではなくアドレスで数え、退会しても、つなぎ直しても、続きから数える。 */
export interface CodeLimits {
  /** 番号で入ったことのある印で送る分。1つのアドレスで、1日に。 */
  marksPerEmail: number;
  /** 同じ分を、1つの接続元で、1時間に。買ったことのある会員は、超えても送る。 */
  marksPerIp: number;
  /** 取り消せない操作の前に送る分。入った方法ごとに、1日に。 */
  rechecksPerMethod: number;
  /** 同じ分を、1つのアドレスで、1日に。 */
  rechecksPerEmail: number;
  /** 同じ分を、1つの接続元で、1時間に。買ったことのある会員は、超えても送る。 */
  rechecksPerIp: number;
  /** SSO をつなぐ回数。1つのアドレスで、1日に。つなぐたびに、知らせを1通送る。 */
  linksPerEmail: number;
}
/** どれも仮の値。 */
export const defaultCodeLimits: CodeLimits = {
  ...{ marksPerEmail: 50, marksPerIp: 60 },
  ...{ rechecksPerMethod: 50, rechecksPerEmail: 200, rechecksPerIp: 60 },
  linksPerEmail: 5,
};

/** 番号を送る回数。1通で3回まで試せるので、これがそのまま、当てずっぽうに試せる回数の上限になる。 */
const SENDS_PER_EMAIL: Limit[] = [
  { max: 5, seconds: 10 * 60 },
  { max: 20, seconds: 24 * 60 * 60 },
];
/** 取り消せない操作の前に送る番号。1つのログインの分。 */
const RECHECKS_PER_SESSION: Limit = { max: 5, seconds: 24 * 60 * 60 };
/** 前に番号で入ったことのあるブラウザの本人に、取っておく分。ブラウザごとに数える。ほかの人が上の回数を使い切っても、入れるようにする。 */
const SENDS_FOR_KNOWN: Limit = { max: 10, seconds: 24 * 60 * 60 };
const SENDS_PER_IP: Limit = { max: 30, seconds: 60 * 60 };

/** 新しい端末の知らせを送る回数。 */
const NOTICES_PER_MEMBER: Limit = { max: 10, seconds: 24 * 60 * 60 };

/** このブラウザでログインしたことのある会員の印。ログアウトしても残す。 */
const DEVICE_COOKIE = 'signed-in-before';
const DEVICE_SECONDS = 400 * 24 * 60 * 60;
/** 1つのブラウザで覚えておく印の数。家族で使うときのため。番号で入ったことのある印は、別に数える。 */
const MAX_KNOWN = 5;

/** SSO から戻った小窓が、元の画面に知らせて閉じるページ。 */
const SIGN_IN_ENDED = '/pay/signed-in';
/** 初めて使う SSO を、会員につなぐ入口。 */
const LINK = { code: '/auth/link/code', cancel: '/auth/link/cancel', finish: '/auth/link' };
const REVOKE_WAIT_MS = 3_000;

const LOGIN = { code: '/auth/email-otp/send-verification-otp', finish: '/auth/sign-in/email-otp' };
/** 退会の前の確かめ直しと、LINE の連携の解除で、SSO から戻る先。ログインの戻り先とは分ける。 */
const CONFIRM = '/auth/confirm';
const REVOKE = '/auth/revoke/line';
/** 部品が持つほかの入口(名前の書き換えなど)は、会員の決まりを通らないので閉じておく。 */
const ALLOWED = new Set([
  ...Object.values(LOGIN).map((path) => `POST ${path}`),
  'POST /auth/sign-in/social',
  ...signInProviders.map((provider) => `GET /auth/callback/${provider}`),
  ...Object.values(LINK).map((path) => `POST ${path}`),
  'POST /auth/sign-out',
  `POST ${REVOKE}`,
  ...signInProviders.map((provider) => `GET ${CONFIRM}/${provider}`),
]);

/**
 * Google が、いまの持ち主を保証しているアドレスか。Gmail と、Google Workspace の組織のもの。
 * https://developers.google.com/identity/sign-in/web/backend-auth
 */
const isKeptByGoogle = ({ email, email_verified: isVerified, hd }: Record<string, unknown>) =>
  isVerified === true &&
  (/@gmail\.com$/i.test(String(email)) || (typeof hd === 'string' && hd !== ''));

/** Better Auth を使ったログイン。メールの6桁の番号と SSO。 */
export function createMemberAuth(options: MemberAuthOptions): MemberAuth {
  const {
    db,
    serviceOrigin,
    formerOrigins = [],
    secret,
    sendCode,
    providers = {},
    limits = defaultCodeLimits,
    hasBought = () => Promise.resolve(false),
    mailShare = { hasRoom: () => Promise.resolve(true), take: () => Promise.resolve(true) },
    clientIp,
  } = options;
  const report = (...details: unknown[]) =>
    (options.onError ?? console.error)(...details.map(withoutValues));
  /** 知らせる先が壊れても、ログインの答えと、間違えた回数の記録は変えない。 */
  const onCodeTrouble: NonNullable<MemberAuthOptions['onCodeTrouble']> = (...trouble) => {
    try {
      options.onCodeTrouble?.(...trouble);
    } catch (error) {
      report(error);
    }
  };
  if (secret.length < 32) throw new Error('ログイン用の鍵は32文字以上にしてください');
  const digest = (purpose: string, value: string) =>
    createHmac('sha256', secret).update(`${purpose}:${value}`).digest('base64url');

  /** 会員ではなくアドレスで数える。退会して入り直しても、続きから数える。 */
  const takeLink = (tx: Database | Transaction, email: string) => {
    const perDay = { max: limits.linksPerEmail, seconds: 24 * 60 * 60 };
    return takeLimit(tx, `links:${digest('email', email)}`, perDay);
  };

  const trips = createTrips({ db, digest, keys: providers });
  const revoker = createLineRevoker({ db, line: providers.line, secret, onError: report });
  const pending = createPending({
    ...{ db, digest },
    ...{ codeMs: CODE_MINUTES * 60_000, attempts: CODE_ATTEMPTS },
    onLinked: async (tx, { provider, accountId, userId, email, isNew }) => {
      if (isNew && !(await takeLink(tx, email))) return false;
      if (provider === 'line') await revoker.discard(tx, accountId);
      if (isNew) await options.onLinked(tx, { userId, provider });
      return true;
    },
  });

  /** 入った SSO。つないだ行の番号だと、つなぎ直すたびに変わり、外したあとは分からなくなる。 */
  const methodOf = ({ provider, accountId }: Arrival) =>
    digest('method', `${provider}:${accountId}`);

  /** いま受けている依頼で、ログインした会員。 */
  const signingIn = new AsyncLocalStorage<Login>();

  /**
   * SSO が示すのは、前と同じ番号の人であることだけ。アドレスで会員を探させないように、使われない仮のものに替える。
   * 持ち主が分かるアドレスだけは、部品がそのまま使う。
   */
  async function arrive(provider: SignInProvider, accountId: string, ownedEmail?: string) {
    const login = signingIn.getStore();
    if (login) {
      login.arrival = { provider, accountId };
      const forgottenAt = schema.users.devicesForgottenAt;
      const [linked] = await db
        .select({ forgottenAt })
        .from(schema.userAccounts)
        .innerJoin(schema.users, eq(schema.users.id, schema.userAccounts.userId))
        .where(isAccount({ provider, accountId }));
      // 初めての Google は、部品がこのあと、同じアドレスの会員につなぐ。
      const [owner] =
        linked || !ownedEmail
          ? [linked]
          : await db
              .select({ forgottenAt })
              .from(schema.users)
              .where(eq(schema.users.email, ownedEmail.toLowerCase()));
      if (owner) login.provenAt = owner;
    }
    if (ownedEmail) return { emailVerified: true };
    const name = digest('arrival', `${provider}:${accountId}`);
    return { email: `${provider}.${name}@login.invalid`, emailVerified: false };
  }

  /** LINE が遅くても、画面を待たせない。済まなければ、見回りがやり直す。 */
  const revokeSoon = (id: string) =>
    Promise.race([
      revoker.run(id),
      new Promise((resolve) => setTimeout(resolve, REVOKE_WAIT_MS).unref()),
    ]);

  const lineProfile =
    providers.line &&
    line({
      ...providers.line,
      mapProfileToUser: (profile: { sub: string }) => arrive('line', profile.sub),
    });

  /** 番号が合えば、その会員のログインを作る。 */
  const finish = (path: string, kind: PendingKind) =>
    createAuthEndpoint(path, { method: 'POST' }, async (ctx) => {
      const { request } = ctx;
      const token = request ? tokenOf(kind, request) : '';
      const { otp } = (ctx.body ?? {}) as { otp?: unknown };
      const result = await pending.finish(kind, token, String(otp));
      if ('refused' in result) {
        if (result.refused === 'INVALID_OTP') onCodeTrouble('wrong');
        if (result.revocation) await revokeSoon(result.revocation);
        return refusedCode(result.refused);
      }
      const login = signingIn.getStore();
      if (login) {
        login.isNew ||= result.isNew;
        login.email = result.email;
        login.provenAt = { forgottenAt: result.forgottenAt };
        login.arrival = result.arrival;
      }
      const { internalAdapter } = ctx.context;
      const user = await internalAdapter.findUserById(result.userId);
      if (!user) throw new APIError('NOT_FOUND');
      const session = await internalAdapter.createSession(user.id);
      await setSessionCookie(ctx, { session, user });
      return ctx.json({ success: true });
    });

  const forgetLinks = (tx: Pick<Database, 'delete'>, userId: string) =>
    tx.delete(schema.userAccounts).where(eq(schema.userAccounts.userId, userId));

  /**
   * ログインを書いたあとで、会員の行を押さえて見直す。書いている間に、止める、退会する、すべての端末でログアウトするが
   * 済んでいたら、書いたログインを消して断る。先に押さえておくことは、ログインを書くのが部品なので、できない。
   */
  async function confirmSession(session: { id: string; userId: string }, login: Login) {
    const isValid = await db.transaction(async (tx) => {
      const mine = eq(schema.users.id, session.userId);
      const [user] = await tx.select().from(schema.users).where(mine).for('no key update');
      const { arrival, email, provenAt } = login;
      const linked =
        arrival &&
        (await tx.query.userAccounts.findFirst({
          where: and(
            eq(schema.userAccounts.userId, session.userId),
            eq(schema.userAccounts.provider, arrival.provider),
            eq(schema.userAccounts.accountId, arrival.accountId),
          ),
        }));
      const isGood =
        user?.status === 'active' &&
        !user.deletedAt &&
        (!arrival || linked) &&
        (email === undefined || user.email === email) &&
        // 時刻の前後ではなく、確かめたときから変わっていないかを見る。サーバーの時計がずれていても、間違えない。
        user.devicesForgottenAt?.getTime() === provenAt?.forgottenAt?.getTime();
      if (!isGood) {
        await tx.delete(schema.userSessions).where(eq(schema.userSessions.id, session.id));
        // 断ったログインでつないだものは、残さない。
        if (login.linked)
          await tx
            .delete(schema.userAccounts)
            .where(and(isAccount(login.linked), eq(schema.userAccounts.userId, session.userId)));
        if (user?.deletedAt) await forgetLinks(tx, user.id);
      } else {
        const openedBy = email !== undefined ? BY_CODE : arrival ? methodOf(arrival) : null;
        const isThis = eq(schema.userSessions.id, session.id);
        await tx.update(schema.userSessions).set({ openedBy }).where(isThis);
      }
      return isGood;
    });
    if (!isValid) throw notUsable();
  }

  /** 止めた会員か、退会した会員。SSO から戻ったときに、わけを出せるようにする。 */
  const stopped = () => {
    const login = signingIn.getStore();
    if (login) login.isStopped = true;
    return notUsable();
  };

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
      // 続きが分からなくなった小窓も、取り残さずに元の画面へ戻す。
      onAPIError: { throw: true, errorURL: SIGN_IN_ENDED },
      session: { expiresIn: 30 * 24 * 60 * 60, updateAge: 24 * 60 * 60 },
      account: {
        fields: { providerId: 'provider' },
        // 相手がメールアドレスを確認済みのときだけ、同じアドレスの会員にまとめる。
        accountLinking: { enabled: true, requireLocalEmailVerified: true },
      },
      socialProviders: {
        ...(providers.google && {
          google: {
            ...providers.google,
            prompt: 'select_account' as const,
            // はじめのままだと、使わない名前と顔写真まで聞く。
            ...{ disableDefaultScope: true, scope: ['openid', 'email'] },
            mapProfileToUser: (profile: { sub: string; email: string }) =>
              arrive('google', profile.sub, isKeptByGoogle({ ...profile }) ? profile.email : ''),
          },
        }),
        // LINE と GitHub のアドレスは、本人のものか分からないので、もらわない。
        ...(providers.line && {
          line: {
            ...providers.line,
            ...{ disableDefaultScope: true, scope: ['openid'] },
            getUserInfo: async (tokens) => {
              const login = signingIn.getStore();
              if (login) login.lineToken = tokens.accessToken;
              return lineProfile?.getUserInfo(tokens) ?? null;
            },
          },
        }),
        ...(providers.github && {
          github: {
            ...providers.github,
            ...{ disableDefaultScope: true, scope: [] },
            mapProfileToUser: (profile: { id: string | number }) =>
              arrive('github', String(profile.id)),
          },
        }),
      },
      plugins: [
        {
          id: 'codes',
          // ログインの Cookie は部品に作らせたいので、番号を確かめる入口だけは、部品の中に置く。
          endpoints: {
            finishLink: finish('/link', 'linking'),
            finishLogin: finish('/sign-in/email-otp', 'login'),
          },
        },
      ],
      databaseHooks: {
        user: {
          create: {
            before: ({ id, email, emailVerified }) => {
              const login = signingIn.getStore();
              // 確認できていないアドレスで会員を作ると、後から本人が入れなくなる。
              if (!emailVerified) {
                if (login) login.isUnlinked = true;
                throw new APIError('FORBIDDEN', { message: 'メールアドレスが確認されていません' });
              }
              if (login) login.isNew = true;
              // 名前も顔写真も使わないので、受け取らない。
              return Promise.resolve({
                data: { ...(id ? { id } : {}), email, emailVerified, ...NO_PROFILE },
              });
            },
          },
        },
        account: {
          create: {
            // SSO の API は使わないので、トークンは残さない。
            before: async ({ userId, providerId, accountId }) => {
              // 部品は、つないでからログインを作る。使えない会員は、つなぐ前に断る。
              const user = await db.query.users.findFirst({ where: eq(schema.users.id, userId) });
              if (user && (user.status !== 'active' || user.deletedAt)) throw stopped();
              // 先に知らせを残す。あとにすると、間で止まったときに、知らせないままつながる。
              // ここを通るのは、Google が持ち主を保証するアドレスだけ。いま会員になった人は、自分でつないだので知らせない。
              const provider = signInProviders.find((one) => one === providerId);
              if (provider && !signingIn.getStore()?.isNew) {
                if (user?.email && !(await takeLink(db, user.email)))
                  throw new APIError('TOO_MANY_REQUESTS', { code: 'TOO_MANY_LINKS' });
                await options.onLinked(db, { userId, provider });
                const login = signingIn.getStore();
                if (login) login.linked = { provider, accountId };
              }
              return { data: { ...{ userId, providerId, accountId }, ...NO_TOKENS } };
            },
          },
          update: { before: () => Promise.resolve({ data: { ...NO_TOKENS } }) },
        },
        session: {
          create: {
            before: async (session) => {
              const user = await db.query.users.findFirst({
                where: eq(schema.users.id, session.userId),
              });
              // 部品は、つないでからログインを作る。その間に退会したら、つながりだけが残って、その SSO で会員になれなくなる。
              if (user?.deletedAt) await forgetLinks(db, user.id);
              if (user?.status !== 'active' || user.deletedAt) throw stopped();
              const login = signingIn.getStore();
              if (login) {
                const { id, email, devicesForgottenAt: forgottenAt } = user;
                login.user = { id, email, forgottenAt };
              }
              return { data: { ...session, ipAddress: undefined, userAgent: undefined } };
            },
            after: async (session) => {
              const login = signingIn.getStore();
              if (login) await confirmSession(session, login);
              // ログインの画面には、続けると規約に同意すると書いてある。入れたときだけ残す。
              const { userId } = session;
              await recordConsent(db, { userId, role: 'member', version: options.termsVersion });
            },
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

  async function isSendingTooMuch(request: Request, email: string): Promise<boolean> {
    // 同じ接続元を、ほかの人も使っていることがある。
    const isFree = (await takeFromIp(db, request)) && (await takeForEmail(db, email));
    return !isFree && !(await isKnownTo(request, email));
  }

  /** だれでも頼める番号の、1つの接続元の分。 */
  async function takeFromIp(tx: Database | Transaction, request: Request): Promise<boolean> {
    const ip = clientIp?.(request);
    return !ip || takeLimit(tx, `ip:${digest('ip', ip)}`, SENDS_PER_IP);
  }

  /** だれでも頼める番号の分。 */
  async function takeForEmail(tx: Database | Transaction, email: string): Promise<boolean> {
    for (const limit of SENDS_PER_EMAIL) {
      const key = `email:${limit.seconds}:${digest('email', email)}`;
      if (!(await takeLimit(tx, key, limit))) return false;
    }
    return true;
  }

  /** このブラウザで、番号で入ったことのある本人なら、取っておいた分から使う。SSO だけで入った人は、本人のアドレスを確かめていないので使えない。 */
  async function isKnownTo(request: Request, email: string): Promise<boolean> {
    const known = knownIn(request);
    if (known.length === 0) return false;
    const user = await db.query.users.findFirst({ where: eq(schema.users.email, email) });
    const mark = user && known.find((one) => isCodeMark(one, user));
    if (!mark) return false;
    const perEmail = { max: limits.marksPerEmail, seconds: 24 * 60 * 60 };
    return takeAll(async (tx) => {
      if (!(await takeLimit(tx, `known:${mark}`, SENDS_FOR_KNOWN))) return false;
      if (!(await takeLimit(tx, `marks:${digest('email', email)}`, perEmail))) return false;
      return takeForIp(tx, 'marks-ip', { request, userId: user.id, max: limits.marksPerIp });
    });
  }

  /** 1つの接続元で、1時間に送る分。同じ接続元の人が使い切っても、買ったことのある会員は止めない。 */
  async function takeForIp(
    tx: Transaction,
    name: string,
    { request, userId, max }: { request: Request; userId: string; max: number },
  ): Promise<boolean> {
    const ip = clientIp?.(request);
    if (!ip) return true;
    const isFree = await takeLimit(tx, `${name}:${digest('ip', ip)}`, { max, seconds: 60 * 60 });
    // 別の接続で調べると、一度に頼まれたときに、接続を使い切って待ち合う。
    return isFree || hasBought(userId, tx);
  }

  /** いくつかの上限から一緒に使う。1つでも超えていたら、どれも使わなかったことにして、false を返す。 */
  async function takeAll(take: (tx: Transaction) => Promise<boolean>): Promise<boolean> {
    const full = new Error('回数の上限');
    try {
      await db.transaction(async (tx) => {
        if (!(await take(tx))) throw full;
      });
      return true;
    } catch (error) {
      if (error === full) return false;
      throw error;
    }
  }

  /** 会員とブラウザの印。会員の番号は、印から分からない。 */
  const markOf = (userId: string, forgottenAt: Date | null) =>
    digest('device', `${userId}:${forgottenAt?.getTime() ?? 0}`).slice(0, 22);
  /**
   * 番号で入ったことのあるブラウザの印。1つずつ違い、分けて数えるので、ほかのブラウザに使い切られない。
   * すべての端末でログアウトしても無効にしない。できると、先に入った人が、本人の分をなくせる。
   * アドレスを変えたら使えなくなるように、番号を送ったアドレスも入れて作る。
   */
  const codeMarkFor = ({ id: userId, email }: Owner, id = randomBytes(16).toString('base64url')) =>
    id + digest('device-by-code', `${userId}:${email ?? ''}:${id}`).slice(0, 22);
  const isCodeMark = (mark: string, owner: Owner) =>
    mark.length === 44 && mark === codeMarkFor(owner, mark.slice(0, 22));
  /**
   * 番号で入ったことのあるブラウザなら、その印を新しいもの1つに替える。前の印は、ほかで使われても、別に数える。
   * アドレスを変えたブラウザは、新しいアドレスの番号を入れたので、印がなくても渡す。
   */
  const renewed = (known: string[], before: Owner, now: Owner) => {
    const others = known.filter((one) => !isCodeMark(one, before));
    const isProven = others.length < known.length || before.email !== now.email;
    return isProven ? [codeMarkFor(now), ...others] : known;
  };
  /** 手で書き換えられた値は、使わず、返事にも書き戻さない。 */
  const knownIn = (request: Request) =>
    (new Map(cookiesOf(request)).get(DEVICE_COOKIE) ?? '')
      .split('.')
      .filter((one) => /^([\w-]{22}){1,2}$/.test(one));

  const tooManyCodes = () => {
    const message = '確認コードの送信回数が上限に達しました。時間をおいて、もう一度お試しください';
    return Response.json({ code: 'TOO_MANY_CODES', message }, { status: 429 });
  };
  /** だれが頼んでも同じ文にする。会員か、買ったことがあるかは、調べもしない。 */
  const mailsCrowded = () =>
    Response.json({ code: 'MAILS_CROWDED', message: MAILS_CROWDED.ja }, { status: 429 });
  const codeNotSent = (headers: Headers) => {
    const message =
      '確認コードを送信できませんでした。メールアドレスを確認し、少し待ってからもう一度お試しください';
    return Response.json({ code: 'CODE_NOT_SENT', message }, { status: 503, headers });
  };

  const originOf = (request: Request) =>
    openedOrigin(request.url, { serviceOrigin, formerOrigins });

  const tokenOf = (kind: PendingKind, request: Request) =>
    pending.tokenIn(kind, cookiesOf(request), isSecure(originOf(request)));
  const cleared = (kind: PendingKind, request: Request) =>
    pending.cleared(kind, isSecure(originOf(request)));

  /**
   * 番号を送る。会員がいるかどうかは、返事から分からないようにする。
   * 送れなくても、回数には数えたままにする。番号は作られているので、戻すと当てずっぽうに試せる回数が増える。
   */
  async function requestCode(request: Request, kind: PendingKind): Promise<Response> {
    const body = await bodyOf(request);
    // 画面が頼むのは、ログインの番号だけ。
    if (kind === 'login' && body?.type !== 'sign-in') {
      return Response.json({ message: 'Not found' }, { status: 404 });
    }
    let token = tokenOf(kind, request);
    const provider = kind === 'linking' ? await pending.providerOf(token) : null;
    if (kind === 'linking' && !provider) return refusedCode('LINK_EXPIRED');
    const email = emailIn(body);
    if (!isEmail(email)) {
      return Response.json(
        { code: 'INVALID_EMAIL', message: 'メールアドレスの形式が正しくありません' },
        { status: 400 },
      );
    }
    // 先に見て、送れないのに1人ずつの回数だけが減るのを防ぐ。番号も作り直さないので、前に届いた番号は使える。
    if (!(await mailShare.hasRoom())) return mailsCrowded();
    if (await isSendingTooMuch(request, email)) return tooManyCodes();
    if (!(await mailShare.take())) return mailsCrowded();
    const isHttps = isSecure(originOf(request));
    let made = await pending.makeCode(kind, token, email, isHttps);
    if (!made && kind === 'login') {
      ({ token } = await pending.keep('login', isHttps));
      made = await pending.makeCode('login', token, email, isHttps);
    }
    if (!made) return refusedCode('LINK_EXPIRED');
    const { code } = made;
    const headers = new Headers({ 'set-cookie': made.cookie });
    const lang = languageOf(request.headers.get('accept-language'));
    try {
      const linking = provider ? { linking: provider } : {};
      await sendCode({ email, code, lang, origin: originOf(request), ...linking });
    } catch (error) {
      report(error);
      onCodeTrouble('unsent', error);
      return codeNotSent(headers);
    }
    return Response.json({ success: true }, { headers });
  }

  async function cancelLink(request: Request): Promise<Response> {
    const revocation = await pending.drop('linking', tokenOf('linking', request));
    if (revocation) await revokeSoon(revocation);
    return Response.json(
      { success: true },
      { headers: { 'set-cookie': cleared('linking', request) } },
    );
  }

  /** SSO から戻った人を、小窓から元の画面へ戻す。まだ会員につながっていなければ、続きの控えを渡す。 */
  async function backFromProvider(request: Request, login: Login): Promise<Response> {
    const { arrival, isUnlinked, isStopped, lineToken } = login;
    if (!arrival || !isUnlinked) {
      const why = isStopped ? 'ACCOUNT_NOT_USABLE' : 'refused';
      return new Response(null, {
        status: 302,
        headers: { location: `${SIGN_IN_ENDED}?error=${why}` },
      });
    }
    const { cookie } = await db.transaction(async (tx) => {
      const { accountId } = arrival;
      // 会員にならずにやめたら、LINE の権限を取り消す。つながったら、この行は捨てる。
      const revocation = lineToken
        ? await revoker.queue(tx, lineToken, { accountId, ms: LINKABLE_MS })
        : null;
      const kept = { arrival, ...(revocation ? { revocation } : {}) };
      return pending.keep('linking', isSecure(originOf(request)), kept, tx);
    });
    const location = `${SIGN_IN_ENDED}?link=${arrival.provider}`;
    return new Response(null, { status: 302, headers: { location, 'set-cookie': cookie } });
  }

  const deviceCookie = (marks: string[], known: string[], attributes: string[]) => {
    const all = [...new Set([...marks, ...known])];
    // 「すべての端末でログアウト」のたびに古くなる印が、番号で入ったことのある印を押し出さないようにする。
    const kept = [22, 44]
      .flatMap((length) => all.filter((one) => one.length === length).slice(0, MAX_KNOWN))
      .join('.');
    return [`${DEVICE_COOKIE}=${kept}`, `Max-Age=${DEVICE_SECONDS}`, ...attributes].join('; ');
  };
  /** ログインの Cookie と同じ範囲にする。 */
  const attributesOf = (session: string) =>
    session
      .split(/; */)
      .slice(1)
      .filter((one) => !/^(max-age|expires)=/i.test(one));

  /** ログインできたら、このブラウザを覚える。覚えていないブラウザなら、本人に知らせる。 */
  async function noteDevice(request: Request, response: Response, login: Login) {
    const { user, isNew, email } = login;
    const session = response.headers.getSetCookie().find((line) => SESSION_COOKIE.test(line));
    if (!user || !session) return;
    const mark = markOf(user.id, user.forgottenAt);
    const known = knownIn(request);
    const isOwn = (one: string) => isCodeMark(one, user);
    // 番号で入ったら、いつも新しい印にする。
    const codeMark = email === undefined ? known.find(isOwn) : codeMarkFor(user);
    const others = known.filter((one) => !isOwn(one));
    const marks = codeMark ? [mark, codeMark] : [mark];
    response.headers.append('set-cookie', deviceCookie(marks, others, attributesOf(session)));
    if (isNew || known.includes(mark)) return;
    try {
      if (await takeLimit(db, `new-device:${user.id}`, NOTICES_PER_MEMBER))
        await options.onNewDevice({ userId: user.id });
    } catch (error) {
      // 知らせを出せなくても、ログインは止めない。
      report(error);
    }
  }

  const sessionIn = async (request: Request) =>
    (await authFor(request).api.getSession({ headers: request.headers }))?.session ?? null;

  /** 部品が返さない列も要るとき。 */
  const rowIn = async (request: Request) => {
    const id = (await sessionIn(request))?.id;
    if (!id) return undefined;
    return db.query.userSessions.findFirst({ where: eq(schema.userSessions.id, id) });
  };

  /**
   * ログインしている人の、操作の前の番号を送る。to があれば、アドレスを変えるときで、そのアドレスにも別の番号を送る。
   * 送れなくても、回数には数えたままにする。
   */
  async function sendBefore(
    request: Request,
    how: { kind: RecheckKind } | { to: string },
  ): Promise<SentRecheck | 'same'> {
    const session = await rowIn(request);
    if (!session) return 'signed_out';
    const user = await db.query.users.findFirst({ where: eq(schema.users.id, session.userId) });
    if (!user?.email) return 'signed_out';
    const { email } = user;
    const to = 'to' in how ? how.to : null;
    if (to === email) return 'same';
    const { openedBy } = session;
    const method =
      openedBy && openedBy !== BY_CODE ? openedBy : digest('method', `${BY_CODE}:${email}`);
    if (!(await mailShare.hasRoom())) return 'crowded';
    const perMethod = { max: limits.rechecksPerMethod, seconds: 24 * 60 * 60 };
    const perEmail = { max: limits.rechecksPerEmail, seconds: 24 * 60 * 60 };
    // ログインの番号とは別に数える。ほかの人が、ログインの番号を使い切っても送れる。
    // 入った方法でも分ける。だれかがつないだ SSO で使い切っても、本人は外せる。
    const isFree = await takeAll(
      async (tx) =>
        (await takeLimit(tx, `recheck:${session.id}`, RECHECKS_PER_SESSION)) &&
        (await takeLimit(tx, `rechecks-by:${method}`, perMethod)) &&
        (await takeLimit(tx, `rechecks:${digest('email', email)}`, perEmail)) &&
        (await takeForIp(tx, 'rechecks-ip', {
          ...{ request, userId: user.id, max: limits.rechecksPerIp },
        })) &&
        (to === null || ((await takeFromIp(tx, request)) && (await takeForEmail(tx, to)))),
    );
    if (!isFree) return 'too_many';
    for (let mails = to === null ? 1 : 2; mails > 0; mails -= 1)
      if (!(await mailShare.take())) return 'crowded';
    const member = { session: session.id, userId: user.id, email };
    const letters: { email: string; code: string; before: RecheckMail }[] = [];
    if ('kind' in how) {
      const code = await pending.makeRecheck(how.kind, member);
      if (code) letters.push({ email, code, before: how.kind });
    } else {
      const made = await pending.makeChange(member, how.to);
      if (made)
        letters.push(
          { email, code: made.current, before: 'changing' },
          { email: how.to, code: made.next, before: 'changing_to' },
        );
    }
    if (letters.length === 0) return 'not_sent';
    const lang = languageOf(request.headers.get('accept-language'));
    try {
      for (const letter of letters) await sendCode({ ...letter, lang, origin: originOf(request) });
      return 'sent';
    } catch (error) {
      report(error);
      onCodeTrouble('unsent', error);
      return 'not_sent';
    }
  }

  const startTrip = (
    request: Request,
    trip: { purpose: Purpose; provider: SignInProvider; session?: string },
  ) => {
    const origin = originOf(request);
    return trips.start(trip, { origin, isSecure: isSecure(origin) });
  };

  const accountOf = (tx: Pick<Database, 'select'>, arrival: Arrival) =>
    tx
      .select()
      .from(schema.userAccounts)
      .where(isAccount(arrival))
      .then(([row]) => row);

  /** 退会か連携の解除のために開いた SSO から、戻ってきた人。どうなっても、ログインはさせない。 */
  async function finishTrip(request: Request, provider: SignInProvider): Promise<Response> {
    const origin = originOf(request);
    const isHttps = isSecure(origin);
    const back = (result: CameBack) => {
      const headers = new Headers({ location: '/account' });
      headers.append('set-cookie', trips.cleared(isHttps));
      // 画面のスクリプトが読んで、すぐに消す。
      const attributes = ['Path=/', 'Max-Age=300', 'SameSite=Lax', ...(isHttps ? ['Secure'] : [])];
      const value = `${cameBackCookie(isHttps)}=${writeCameBack(result)}`;
      headers.append('set-cookie', [value, ...attributes].join('; '));
      return new Response(null, { status: 302, headers });
    };
    const leaving = (
      result: LeaveResult,
      line: Extract<CameBack, { about: 'leaving' }>['line'] = 'gone',
    ) => back({ about: 'leaving', result, provider, line });
    const revoking = (result: RevokeResult) => back({ about: 'revoking', result });
    const { searchParams } = new URL(request.url);
    const token = trips.tokenIn(cookiesOf(request), isHttps);
    const trip = await trips.finish(token, searchParams.get('state') ?? '');
    if (trip?.provider !== provider) {
      const purpose = trips.purposeOf(token);
      if (!purpose) return leaving('lost');
      return purpose === 'revoking' ? revoking('expired') : leaving('expired');
    }
    const isLeaving = trip.purpose === 'leaving';
    const code = searchParams.get('code');
    if (!code) return isLeaving ? leaving('stopped') : revoking('stopped');
    const arrived = await trips.arrive(trip, { code, origin }).catch((error: unknown) => {
      report(error);
      return null;
    });
    if (!arrived) return isLeaving ? leaving('failed') : revoking('failed');
    const arrival = { provider, accountId: arrived.accountId };
    const account = await accountOf(db, arrival);
    /** 会員につながっていない LINE の権限は、残しておく理由がない。 */
    const revoke = async () => {
      const id = provider === 'line' ? await revoker.queue(db, arrived.token) : null;
      return id !== null && (await revoker.run(id));
    };
    if (!isLeaving) {
      if (account) return revoking('in_use');
      return revoking((await revoke()) ? 'done' : 'later');
    }
    if (!account) await revoke();
    const session = await sessionIn(request);
    if (!session || session.id !== trip.session) return leaving('expired');
    if (account?.userId !== session.userId) return leaving('other');
    if (!isSettled(account.createdAt)) return leaving('recent');
    let queued: string | null = null;
    let keepsLine = false;
    const confirm = async (tx: Transaction) => {
      // 会員の行を待つ間に、外されたり、ログアウトしたりしていることがある。
      const mine = await accountOf(tx, arrival);
      if (mine?.userId !== session.userId || !isSettled(mine.createdAt)) return false;
      const isIn = await tx.$count(schema.userSessions, eq(schema.userSessions.id, session.id));
      if (isIn === 0) return false;
      // 消したあとで止まっても、取り消しを忘れないように、同じ処理の中で残す。
      if (provider === 'line') queued = await revoker.queue(tx, arrived.token);
      else {
        const { userAccounts } = schema;
        const isMine = eq(userAccounts.userId, session.userId);
        const onLine = and(isMine, eq(userAccounts.provider, 'line'));
        keepsLine = (await tx.$count(userAccounts, onLine)) > 0;
      }
      return true;
    };
    let isGone: boolean | undefined;
    try {
      isGone = await options.onLeave?.(session.userId, confirm);
    } catch (error) {
      report(error);
      return leaving('broken');
    }
    if (!isGone) return leaving('expired');
    if (queued !== null) return leaving('done', (await revoker.run(queued)) ? 'gone' : 'later');
    return leaving('done', keepsLine ? 'kept' : 'gone');
  }

  return {
    entries: [...ALLOWED],
    revoker,

    async startLeaving(request, provider) {
      const session = await sessionIn(request);
      if (!session) return null;
      return startTrip(request, { purpose: 'leaving', provider, session: session.id });
    },

    async sendRecheck(request, kind) {
      const sent = await sendBefore(request, { kind });
      return sent === 'same' ? 'not_sent' : sent;
    },

    sendChange: (request, to) => sendBefore(request, { to }),

    async recheckChange(request, given) {
      const session = (await sessionIn(request))?.id;
      return async (tx, email) => {
        if (!session) return { refused: 'OTP_EXPIRED', which: 'current' };
        const found = await pending.recheckChange(tx, { session, email, ...given });
        if ('refused' in found && found.refused === 'INVALID_OTP') onCodeTrouble('wrong');
        return found;
      };
    },

    async recheck(request, kind, given) {
      const session = (await sessionIn(request))?.id;
      return async (tx, email) => {
        if (!session) return 'OTP_EXPIRED';
        const refused = await pending.recheck(tx, kind, { session, email, given });
        if (refused === 'INVALID_OTP') onCodeTrouble('wrong');
        return refused;
      };
    },

    async sessionOf(request) {
      const session = await rowIn(request);
      return session ? { id: session.id, openedBy: session.openedBy } : null;
    },

    async handle(request) {
      const { pathname } = new URL(request.url);
      if (!ALLOWED.has(`${request.method} ${pathname}`)) {
        return Response.json({ message: 'Not found' }, { status: 404 });
      }
      if (pathname === LOGIN.code) return requestCode(request, 'login');
      if (pathname === LINK.code) return requestCode(request, 'linking');
      if (pathname === LINK.cancel) return cancelLink(request);
      if (pathname === REVOKE) {
        const trip = await startTrip(request, { purpose: 'revoking', provider: 'line' });
        if (!trip) return Response.json({ message: 'Not found' }, { status: 404 });
        return Response.json({ url: trip.url }, { headers: { 'set-cookie': trip.cookie } });
      }
      const confirming = signInProviders.find((one) => pathname === `${CONFIRM}/${one}`);
      if (confirming) return finishTrip(request, confirming);
      const login: Login = { user: null, isNew: false };
      const response = await signingIn.run(login, () => authFor(request).handler(request));
      // 断ったときも、小窓に部品の返事を見せずに、元の画面へ戻す。
      if (request.method === 'GET' && response.status === 403) {
        return backFromProvider(request, login);
      }
      await noteDevice(request, response, login);
      const finished =
        pathname === LINK.finish ? 'linking' : pathname === LOGIN.finish ? 'login' : null;
      if (finished && response.ok)
        response.headers.append('set-cookie', cleared(finished, request));
      return withSignedInMark(response);
    },

    async authenticate(request) {
      const session = await authFor(request).api.getSession({ headers: request.headers });
      return session?.user.id ?? null;
    },

    async remember(request, userId, forget, { hasCode }) {
      const find = () => db.query.users.findFirst({ where: eq(schema.users.id, userId) });
      const before = await find();
      await forget();
      const user = await find();
      if (!before || !user) return null;
      const attributes = ['Path=/', 'HttpOnly', 'SameSite=Lax'];
      if (isSecure(originOf(request))) attributes.push('Secure');
      const mark = markOf(userId, user.devicesForgottenAt);
      const old = markOf(userId, before.devicesForgottenAt);
      const known = knownIn(request).filter((one) => one !== old);
      const others = hasCode ? renewed(known, before, user) : known;
      return deviceCookie([mark], others, attributes);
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

/** ブラウザの印の持ち主。 */
interface Owner {
  id: string;
  email: string | null;
}

interface Login {
  user: (Owner & { forgottenAt: Date | null }) | null;
  /** この依頼で会員になった。 */
  isNew: boolean;
  /** 本人だと確かめたときの、「すべての端末でログアウト」の時刻。 */
  provenAt?: { forgottenAt: Date | null };
  /** 確認コードを送ったアドレス。 */
  email?: string;
  /** SSO から戻ってきた人。 */
  arrival?: Arrival | undefined;
  /** この依頼で、前からいる会員につないだ SSO。 */
  linked?: Arrival;
  /** 戻ってきた人が、どの会員にもつながっていない。 */
  isUnlinked?: boolean;
  /** 止めた会員か、退会した会員だった。 */
  isStopped?: boolean;
  /** LINE の権限を取り消すためのトークン。会員につながっていない人の分だけを、読めない形で残す。 */
  lineToken?: string | undefined;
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

const isAccount = ({ provider, accountId }: Arrival) =>
  and(eq(schema.userAccounts.provider, provider), eq(schema.userAccounts.accountId, accountId));

const isSecure = (origin: string) => origin.startsWith('https:');

/** 部品と同じく、前後の空白と大文字小文字を区別しない。 */
const emailIn = (body: { email?: unknown } | null): string =>
  typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';

const notUsable = () =>
  new APIError('FORBIDDEN', {
    code: 'ACCOUNT_NOT_USABLE',
    message: 'このアカウントは使えません',
  });

const CODE_REFUSALS: Record<CodeRefusal, [status: number, message: string]> = {
  LINK_EXPIRED: [410, '時間が過ぎたので、ログインをはじめからやり直してください'],
  OTP_EXPIRED: [400, '確認コードの有効期限が切れました'],
  TOO_MANY_ATTEMPTS: [403, '3回間違えたため、この確認コードは使えなくなりました'],
  INVALID_OTP: [400, '確認コードが違います'],
  ACCOUNT_NOT_USABLE: [403, 'このアカウントは使えません'],
  ALREADY_LINKED: [409, 'ほかの会員につながっています'],
  TOO_MANY_LINKS: [429, 'つなげる回数が、今日の上限に達しました'],
};

const refusedCode = (code: CodeRefusal): Response => {
  const [status, message] = CODE_REFUSALS[code];
  return Response.json({ code, message }, { status });
};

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

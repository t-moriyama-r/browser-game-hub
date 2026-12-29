import { createPublicKey, generateKeyPair, type KeyObject } from 'node:crypto';
import { promisify } from 'node:util';
import { and, eq, isNull } from 'drizzle-orm';
import { calculateJwkThumbprint, errors, exportJWK, jwtVerify, SignJWT, type JWK } from 'jose';
import type { DeviceKey, SessionView } from '@game-api/contracts';
import { schema, type Database, type Transaction } from '@game-api/db';
import type { CoreContext } from './context.ts';
import { ServiceError, notFound } from './errors.ts';
import { requireOrigin, requireVisit } from './origins.ts';

const { games, players, users } = schema;
const ALGORITHM = 'EdDSA';
const DAY_MS = 24 * 60 * 60 * 1000;

export async function generateSigningKey(): Promise<KeyObject> {
  return (await promisify(generateKeyPair)('ed25519')).privateKey;
}

export interface PlayerSession {
  playerId: string;
  gameId: string;
  origin: string;
  isTest: boolean;
  /** ログインした時刻。延ばしても変わらない。 */
  since: Date;
  /** 端末の鍵の指紋。鍵を渡さずに作ったトークンでは、購入の証明を受け取れない。 */
  jkt: string | null;
}

export function playerService(context: CoreContext) {
  const { db, issuer, formerOrigins, signingKey, sessionDays, sessionMaxDays } = context;
  const publicKey = createPublicKey(signingKey);
  const publicJwk: Promise<JWK> = exportJWK(publicKey).then(async (jwk) => ({
    ...jwk,
    alg: ALGORITHM,
    use: 'sig',
    kid: await calculateJwkThumbprint(jwk),
  }));

  async function issue(session: PlayerSession): Promise<SessionView> {
    const { playerId, gameId, origin, isTest, since, jkt } = session;
    const now = Date.now();
    const last = since.getTime() + sessionMaxDays * DAY_MS;
    const expiresAt = new Date(Math.min(now + sessionDays * DAY_MS, last));
    // もう延ばせないトークンを、呼び出しのたびに取り替えようとさせない。
    const renewAfter = new Date(
      expiresAt.getTime() === last ? last : now + (sessionDays * DAY_MS) / 2,
    );
    const { kid } = await publicJwk;
    const token = await new SignJWT({
      ...{ origin, since: since.getTime(), test: isTest },
      ...(jkt === null ? {} : { cnf: { jkt } }),
    })
      .setProtectedHeader({ alg: ALGORITHM, ...(kid === undefined ? {} : { kid }) })
      .setIssuer(issuer)
      .setAudience(gameId)
      .setSubject(playerId)
      .setIssuedAt()
      .setExpirationTime(expiresAt)
      .sign(signingKey);
    return {
      ...{ token, playerId, gameId, isTest },
      expiresAt: expiresAt.toISOString(),
      renewAfter: renewAfter.toISOString(),
    };
  }

  async function decode(token: string): Promise<PlayerSession> {
    try {
      const { payload } = await jwtVerify(token, publicKey, {
        // 住所を替える前に出したものも、期限までは使える。
        issuer: [issuer, ...formerOrigins],
        algorithms: [ALGORITHM],
        requiredClaims: ['sub', 'aud', 'exp', 'origin', 'since', 'test'],
      });
      const { sub, aud, origin, since, test } = payload;
      const strings =
        typeof sub === 'string' && typeof aud === 'string' && typeof origin === 'string';
      if (!strings || typeof since !== 'number' || typeof test !== 'boolean') {
        throw new errors.JWTInvalid('unexpected claims');
      }
      const { jkt = null } = (payload.cnf ?? {}) as { jkt?: string };
      return { playerId: sub, gameId: aud, origin, isTest: test, since: new Date(since), jkt };
    } catch (error) {
      if (error instanceof errors.JOSEError) {
        throw new ServiceError('unauthorized', {
          ja: 'トークンが正しくないか、期限が切れています',
          en: 'The token is not valid or has expired',
        });
      }
      throw error;
    }
  }

  /** 署名と期限と、呼び出したサイト。データベースには聞かない。 */
  async function read(token: string, origin: string | undefined): Promise<PlayerSession> {
    const session = await decode(token);
    if (session.origin !== origin) {
      throw new ServiceError('origin_not_allowed', {
        ja: '別のサイトで作られたトークンです',
        en: 'The token was created on a different site',
      });
    }
    return session;
  }

  return {
    /** 署名、期限、サイトの違うトークンを、データベースを起動させる前に断る。使ってよいかは verifySession で決める。 */
    refuseWrongToken: async (token: string, origin: string | undefined): Promise<void> =>
      void (await read(token, origin)),

    /**
     * ログインして本人と確かめた人が、あるゲームで遊ぶためのトークンを作る。
     * トークンでできるのは、そのゲームの持ち物と注文を見ることと、持ち物を使うことだけ。
     * 買うことはできないので、ゲームの側に渡してよい。
     */
    async createSession(
      userId: string,
      gameId: string,
      origin: string,
      key?: DeviceKey,
    ): Promise<SessionView> {
      await requireActiveGame(db, gameId);
      const { isTest } = await requireVisit(context, { gameId, origin, userId });
      const { id: playerId } = await requirePlayer(db, { userId, gameId, isTest });
      const jkt = key ? await calculateJwkThumbprint(key) : null;
      return issue({ playerId, gameId, origin, isTest, since: new Date(), jkt });
    },

    /** 遊び続けている人のトークンを、ログインし直さずに延ばす。盗まれたときのために、延ばせる合計には上限がある。 */
    async renewSession(session: PlayerSession): Promise<SessionView> {
      await requireActiveGame(db, session.gameId);
      return issue(session);
    },

    /**
     * トークンと、呼び出したサイトを確かめる。
     * ほかのサイトに漏れたトークンと、登録から外したサイトのトークンは使えない。
     * 本人が連携を外したゲームと、停止か退会をした会員のトークンも、期限を待たずに断る。
     */
    async verifySession(token: string, origin: string | undefined): Promise<PlayerSession> {
      const session = await read(token, origin);
      await requireLive(context, session);
      return session;
    },

    /** トークンを確かめるための公開鍵。 */
    playerJwk: () => publicJwk,
  };
}

/**
 * 登録したサイトで、いまもつながっている人か。
 * 連携を外した、停止か退会をした、すべての端末でログアウトした、のどれかなら、期限を待たずに断る。
 */
export async function requireLive(
  context: CoreContext,
  {
    playerId,
    gameId,
    origin,
    isTest: wasTest,
    since,
  }: Pick<PlayerSession, 'playerId' | 'gameId' | 'origin' | 'isTest' | 'since'>,
): Promise<void> {
  const { isTest } = await requireOrigin(context, gameId, origin);
  // 設定を変えたときに、試すだけの場所から本物の持ち物に触れないようにする。
  // 逆の組は、開発者が自分のゲームを公開したサイトで試しているとき。
  if (isTest && !wasTest) {
    throw new ServiceError('unauthorized', {
      ja: 'もう一度ログインしてください',
      en: 'Please sign in again',
    });
  }
  const [active] = await context.db
    .select({ tokensValidFrom: players.tokensValidFrom })
    .from(players)
    .innerJoin(users, eq(users.id, players.userId))
    .where(
      and(
        ...[eq(players.id, playerId), isNull(players.disconnectedAt)],
        ...[eq(users.status, 'active'), isNull(users.deletedAt)],
      ),
    );
  if (!active || (active.tokensValidFrom && since < active.tokensValidFrom)) {
    throw new ServiceError('unauthorized', {
      ja: 'ゲームとの連携が切れています',
      en: 'The connection to the game has been removed',
    });
  }
}

export async function requireActiveGame(db: Database | Transaction, gameId: string): Promise<void> {
  const game = await db.query.games.findFirst({ where: eq(games.id, gameId) });
  if (!game) throw notFound('ゲーム');
  if (game.status !== 'active') {
    throw new ServiceError('game_suspended', {
      ja: 'このゲームは公開を停止しています',
      en: 'This game is no longer available',
    });
  }
}

/** 本人がつないだゲームのプレイヤー。つないでいなければ、同意の画面を出してもらう。 */
export async function requirePlayer(
  db: Database | Transaction,
  { userId, gameId, isTest }: { userId: string; gameId: string; isTest: boolean },
): Promise<{ id: string }> {
  const player = await db.query.players.findFirst({
    columns: { id: true },
    where: and(
      eq(players.gameId, gameId),
      eq(players.userId, userId),
      eq(players.isTest, isTest),
      isNull(players.disconnectedAt),
    ),
  });
  if (!player)
    throw new ServiceError('consent_required', {
      ja: 'ゲームとつなぐ同意が要ります',
      en: 'You need to agree to connect to the game',
    });
  return player;
}

import { createPublicKey, generateKeyPair, type KeyObject } from 'node:crypto';
import { promisify } from 'node:util';
import { and, eq, isNull } from 'drizzle-orm';
import { calculateJwkThumbprint, errors, exportJWK, jwtVerify, SignJWT, type JWK } from 'jose';
import type { SessionView } from '@game-api/contracts';
import { schema, type Database, type Transaction } from '@game-api/db';
import type { CoreContext } from './context.ts';
import { ServiceError, notFound } from './errors.ts';
import { requireOrigin } from './origins.ts';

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
}

export function playerService(context: CoreContext) {
  const { db, issuer, signingKey, sessionDays } = context;
  const publicKey = createPublicKey(signingKey);
  const publicJwk: Promise<JWK> = exportJWK(publicKey).then(async (jwk) => ({
    ...jwk,
    alg: ALGORITHM,
    use: 'sig',
    kid: await calculateJwkThumbprint(jwk),
  }));

  async function issue({ playerId, gameId, origin }: PlayerSession): Promise<SessionView> {
    const now = Date.now();
    const expiresAt = new Date(now + sessionDays * DAY_MS);
    const renewAfter = new Date(now + (sessionDays * DAY_MS) / 2);
    const { kid } = await publicJwk;
    const token = await new SignJWT({ origin })
      .setProtectedHeader({ alg: ALGORITHM, ...(kid === undefined ? {} : { kid }) })
      .setIssuer(issuer)
      .setAudience(gameId)
      .setSubject(playerId)
      .setIssuedAt()
      .setExpirationTime(expiresAt)
      .sign(signingKey);
    return {
      ...{ token, playerId, gameId },
      expiresAt: expiresAt.toISOString(),
      renewAfter: renewAfter.toISOString(),
    };
  }

  async function decode(token: string): Promise<PlayerSession> {
    try {
      const { payload } = await jwtVerify(token, publicKey, {
        issuer,
        algorithms: [ALGORITHM],
        requiredClaims: ['sub', 'aud', 'exp', 'origin'],
      });
      const { sub, aud, origin } = payload;
      if (typeof sub !== 'string' || typeof aud !== 'string' || typeof origin !== 'string') {
        throw new errors.JWTInvalid('unexpected claims');
      }
      return { playerId: sub, gameId: aud, origin };
    } catch (error) {
      if (error instanceof errors.JOSEError) {
        throw new ServiceError('unauthorized', 'トークンが正しくないか、期限が切れています');
      }
      throw error;
    }
  }

  async function requireConnected(playerId: string): Promise<void> {
    const [active] = await db
      .select({ id: players.id })
      .from(players)
      .innerJoin(users, eq(users.id, players.userId))
      .where(
        and(
          ...[eq(players.id, playerId), isNull(players.disconnectedAt)],
          ...[eq(users.status, 'active'), isNull(users.deletedAt)],
        ),
      );
    if (!active) throw new ServiceError('unauthorized', 'ゲームとの連携が切れています');
  }

  return {
    /**
     * ログインして本人と確かめた人が、あるゲームで遊ぶためのトークンを作る。
     * トークンでできるのは、そのゲームの持ち物と注文を見ることと、持ち物を使うことだけ。
     * 買うことはできないので、ゲームの側に渡してよい。
     */
    async createSession(userId: string, gameId: string, origin: string): Promise<SessionView> {
      await requireActiveGame(db, gameId);
      await requireOrigin(context, gameId, origin);
      const { id: playerId } = await requirePlayer(db, userId, gameId);
      return issue({ playerId, gameId, origin });
    },

    /** 遊び続けている人のトークンを、ログインし直さずに延ばす。 */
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
      const session = await decode(token);
      if (session.origin !== origin) {
        throw new ServiceError('origin_not_allowed', '別のサイトで作られたトークンです');
      }
      await requireOrigin(context, session.gameId, session.origin);
      await requireConnected(session.playerId);
      return session;
    },

    /** 開発者のサーバーが、トークンを自分で確かめるための公開鍵。 */
    async jwks(): Promise<{ keys: JWK[] }> {
      return { keys: [await publicJwk] };
    },
  };
}

export async function requireActiveGame(db: Database | Transaction, gameId: string): Promise<void> {
  const game = await db.query.games.findFirst({ where: eq(games.id, gameId) });
  if (!game) throw notFound('ゲーム');
  if (game.status !== 'active') {
    throw new ServiceError('game_suspended', 'このゲームは公開を停止しています');
  }
}

/** 本人がつないだゲームのプレイヤー。つないでいなければ、同意の画面を出してもらう。 */
export async function requirePlayer(
  db: Database | Transaction,
  userId: string,
  gameId: string,
): Promise<{ id: string }> {
  const player = await db.query.players.findFirst({
    columns: { id: true },
    where: and(
      eq(players.gameId, gameId),
      eq(players.userId, userId),
      isNull(players.disconnectedAt),
    ),
  });
  if (!player) throw new ServiceError('consent_required', 'ゲームとつなぐ同意が要ります');
  return player;
}

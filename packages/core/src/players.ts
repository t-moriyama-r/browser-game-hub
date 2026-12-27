import { createPublicKey, generateKeyPair, type KeyObject } from 'node:crypto';
import { promisify } from 'node:util';
import { and, eq } from 'drizzle-orm';
import { calculateJwkThumbprint, errors, exportJWK, jwtVerify, SignJWT, type JWK } from 'jose';
import type { SessionView } from '@hub/contracts';
import { schema, type Database, type Transaction } from '@hub/db';
import type { CoreContext } from './context.ts';
import { HubError, notFound, one } from './errors.ts';

const { games, players } = schema;
const ALGORITHM = 'EdDSA';
const SESSION_SECONDS = 60 * 60;

export async function generateSigningKey(): Promise<KeyObject> {
  return (await promisify(generateKeyPair)('ed25519')).privateKey;
}

export function playerService({ db, issuer, signingKey }: CoreContext) {
  const publicKey = createPublicKey(signingKey);
  const publicJwk: Promise<JWK> = exportJWK(publicKey).then(async (jwk) => ({
    ...jwk,
    alg: ALGORITHM,
    use: 'sig',
    kid: await calculateJwkThumbprint(jwk),
  }));

  return {
    /**
     * ハブにログインしている人が、あるゲームで遊ぶためのトークンを作る。
     * トークンに入るのは、そのゲームだけで使うプレイヤー番号で、ハブの利用者番号は入れない。
     */
    async createSession(userId: string, gameId: string): Promise<SessionView> {
      await requireActiveGame(db, gameId);
      const player = await ensurePlayer(db, userId, gameId);
      const expiresAt = new Date(Date.now() + SESSION_SECONDS * 1000);
      const { kid } = await publicJwk;
      const token = await new SignJWT()
        .setProtectedHeader({ alg: ALGORITHM, ...(kid === undefined ? {} : { kid }) })
        .setIssuer(issuer)
        .setAudience(gameId)
        .setSubject(player.id)
        .setIssuedAt()
        .setExpirationTime(expiresAt)
        .sign(signingKey);
      return { token, playerId: player.id, gameId, expiresAt: expiresAt.toISOString() };
    },

    async verifySession(token: string): Promise<{ playerId: string; gameId: string }> {
      try {
        const { payload } = await jwtVerify(token, publicKey, {
          issuer,
          algorithms: [ALGORITHM],
          requiredClaims: ['sub', 'aud', 'exp'],
        });
        if (typeof payload.sub !== 'string' || typeof payload.aud !== 'string') {
          throw new errors.JWTInvalid('unexpected claims');
        }
        return { playerId: payload.sub, gameId: payload.aud };
      } catch (error) {
        if (error instanceof errors.JOSEError) {
          throw new HubError('unauthorized', 'トークンが正しくないか、期限が切れています');
        }
        throw error;
      }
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
    throw new HubError('game_suspended', 'このゲームは公開を停止しています');
  }
}

export async function ensurePlayer(
  db: Database | Transaction,
  hubUserId: string,
  gameId: string,
): Promise<{ id: string }> {
  await db.insert(players).values({ gameId, hubUserId }).onConflictDoNothing();
  return one(
    await db
      .select({ id: players.id })
      .from(players)
      .where(and(eq(players.gameId, gameId), eq(players.hubUserId, hubUserId))),
  );
}

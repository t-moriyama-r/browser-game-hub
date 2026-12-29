import { createPublicKey, generateKeyPair, type KeyObject } from 'node:crypto';
import { promisify } from 'node:util';
import { and, eq, sql } from 'drizzle-orm';
import {
  calculateJwkThumbprint,
  errors,
  exportJWK,
  importJWK,
  jwtVerify,
  SignJWT,
  type JWK,
} from 'jose';
import {
  holderMessage,
  type CreateProofInput,
  type DeviceKey,
  type ErrorCode,
  type ItemDataClaims,
  type OwnedItem,
  type ProofClaims,
  type ProofRefusal,
  type ProofView,
  type RenewProofInput,
} from '@game-api/contracts';
import { schema } from '@game-api/db';
import { isAwaited } from './checkouts.ts';
import type { CoreContext } from './context.ts';
import { ServiceError, one } from './errors.ts';
import { itemDataVersion } from './item-data.ts';
import type { ItemKeyStore } from './item-keys.ts';
import { databaseMarks, siteMark } from './marks.ts';
import { requireActiveGame, requireLive, type PlayerSession } from './players.ts';
import { ownsGame } from './sellers.ts';

const { orders, players } = schema;
const ALGORITHM = 'ES256';
const DAY_MS = 24 * 60 * 60 * 1000;
/** 再確認できないまま使える、いちばん長い日数。古い鍵は、入れ替えてからこれだけ残す。 */
const LIFE_DAYS = 365;
/**
 * 印を付けてから書き終わるまでに、かかってよい時間。
 * 持ち物を読んだ少し前の印は、読んだときにまだ見えなかったかもしれないので、読み直す。
 */
const WRITING_MS = 10 * 60 * 1000;

export async function generateProofKey(): Promise<KeyObject> {
  return (await promisify(generateKeyPair)('ec', { namedCurve: 'P-256' })).privateKey;
}

/** 断られた端末が、証明を消すか、止めるだけにするかを添える。どちらでもない失敗では、端末は何も変えない。 */
const refusals: Partial<Record<ErrorCode, ProofRefusal>> = {
  unauthorized: 'erase',
  game_suspended: 'suspend',
  origin_not_allowed: 'suspend',
};

const invalid = () =>
  new ServiceError('unauthorized', {
    ja: '購入の証明が正しくないか、期限が切れています',
    en: 'The proof of purchase is not valid or has expired',
  });

const stopped = () =>
  new ServiceError('game_suspended', {
    ja: 'このゲームかサイトでは、いま使えません',
    en: 'This game or site is not available right now',
  });

/**
 * 購入の証明。買った人の端末に渡し、遊ぶときは端末の中だけで確かめてもらう。
 * 買ってよいかや上限は、いつもデータベースで決めるので、証明が古くても、余分に売れることはない。
 */
export function proofService(
  context: CoreContext,
  {
    receiveItems,
    boxFor,
  }: Pick<ItemKeyStore, 'boxFor'> & {
    receiveItems: (playerId: string) => Promise<OwnedItem[]>;
  },
) {
  const { db, issuer, formerOrigins, proofKey, otherProofKeys, proofDays } = context;
  const marks = context.marks ?? databaseMarks(db);
  const publicKeys = [createPublicKey(proofKey), ...otherProofKeys];
  const publicJwks: Promise<JWK[]> = Promise.all(
    publicKeys.map(async (key) => {
      const jwk = await exportJWK(key);
      return { ...jwk, alg: ALGORITHM, use: 'sig', kid: await calculateJwkThumbprint(jwk) };
    }),
  );

  type State = Omit<ProofClaims, 'v' | 'iss' | 'renew' | 'iat' | 'exp'>;
  async function sign({ aud, sub, ...state }: State): Promise<string> {
    const now = Date.now();
    const [jwk] = await publicJwks;
    return new SignJWT({ v: 1, ...state, renew: now + (state.pending ? 0 : proofDays * DAY_MS) })
      .setProtectedHeader({ alg: ALGORITHM, kid: jwk?.kid ?? '', typ: 'purchase-proof+jwt' })
      .setIssuer(issuer)
      .setAudience(aud)
      .setSubject(sub)
      .setIssuedAt(Math.floor(now / 1000))
      .setExpirationTime(new Date(now + LIFE_DAYS * DAY_MS))
      .sign(proofKey);
  }

  /** 品の鍵を渡してよいか。テスト購入はお金がかからないので、ゲームの開発者本人にだけ渡す。 */
  async function mayOpen({ playerId, gameId, isTest }: PlayerSession): Promise<boolean> {
    if (!isTest) return true;
    const [player] = await db
      .select({ userId: players.userId })
      .from(players)
      .where(eq(players.id, playerId));
    return player !== undefined && ownsGame(db, player.userId, gameId);
  }

  /** いまの持ち物を読んで、証明と、品の鍵の箱を作る。ここまでに買った分は、ゲームに届いたことにする。 */
  async function issue(
    session: PlayerSession & { jkt: string },
    boxKey: DeviceKey,
  ): Promise<ProofView> {
    const { playerId, gameId, origin, isTest, since, jkt } = session;
    await requireActiveGame(db, gameId);
    // 待っている注文、時刻、持ち物の順に見る。間で変わったものは、次の再確認で読み直す。
    const pending = await db.$count(orders, and(eq(orders.playerId, playerId), isAwaited()));
    const { rows } = await db.execute<{ now: Date }>(
      sql`select (extract(epoch from clock_timestamp()) * 1000)::float8 as now`,
    );
    const asOf = Math.floor(Number(one(rows).now));
    const items = await receiveItems(playerId);
    const data = (await itemDataVersion(db, gameId)) || undefined;
    const proof = await sign({
      ...{ aud: gameId, sub: playerId, origin, test: isTest, items },
      ...{ since: since.getTime(), asOf, pending: pending > 0, data, cnf: { jkt } },
    });
    const names = (await mayOpen(session)) ? items.map(({ id }) => id) : [];
    return { proof, box: await boxFor(boxKey, { gameId, playerId, names }) };
  }

  async function decode(proof: string): Promise<ProofClaims> {
    const keys = await publicJwks;
    try {
      const { payload } = await jwtVerify(
        proof,
        ({ kid }) => {
          const key = publicKeys[keys.findIndex((jwk) => jwk.kid === kid)];
          if (!key) throw new errors.JWKSNoMatchingKey();
          return key;
        },
        {
          // 住所を替える前に出したものも、期限までは使える。
          issuer: [issuer, ...formerOrigins],
          ...{ algorithms: [ALGORITHM], typ: 'purchase-proof+jwt' },
        },
      );
      // 自分で署名したものなので、中の形は確かめない。
      return payload as unknown as ProofClaims;
    } catch (error) {
      if (error instanceof errors.JOSEError) throw invalid();
      throw error;
    }
  }

  /** 端末の鍵を持っている人か。証明だけを写しても、延ばせない。 */
  async function requireHolder(
    jkt: string,
    tokenOrProof: string,
    { key, boxKey, signature }: CreateProofInput,
  ): Promise<void> {
    if ((await calculateJwkThumbprint(key)) !== jkt) throw invalid();
    // 曲線の上にない点は、ここで断られる。
    const holder = await importJWK(key, ALGORITHM).catch(() => null);
    const signed =
      holder !== null &&
      (await crypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        holder,
        Buffer.from(signature, 'base64url'),
        holderMessage(tokenOrProof, boxKey),
      ));
    if (!signed) throw invalid();
    if (!(await importJWK(boxKey, 'ECDH-ES').catch(() => null))) throw invalid();
  }

  async function renew(
    input: RenewProofInput,
    origin: string | undefined,
    beforeDatabase: () => Promise<void>,
  ): Promise<ProofView> {
    const claims = await decode(input.proof);
    // 保存はサイトごとに分かれているので、よそから写したときしか起きない。
    if (claims.origin !== origin) throw invalid();
    await requireHolder(claims.cnf.jkt, input.proof, input);
    const { aud, sub, test, items, since, asOf, pending, data, cnf } = claims;
    if (!context.marks) await beforeDatabase();
    const found = await marks.latest([sub, aud, siteMark(aud, origin)]);
    if (found.some((mark) => mark.stopped)) throw stopped();
    // 待っている注文は、支払われたときにしか印が付かない。先に取り消されたかどうかは、読まないと分からない。
    if (!pending && found.every(({ at }) => at.getTime() < asOf - WRITING_MS)) {
      const proof = await sign({
        ...{ aud, sub, origin, test, items, since, asOf, pending, data, cnf },
      });
      return { proof };
    }
    if (context.marks) await beforeDatabase();
    const session: PlayerSession = {
      ...{ playerId: sub, gameId: aud, origin, isTest: test },
      ...{ since: new Date(since), jkt: cnf.jkt },
    };
    await requireLive(context, session);
    return issue({ ...session, jkt: cnf.jkt }, input.boxKey);
  }

  return {
    /** 購入画面でログインしたあとに、ゲームが受け取る。鍵を付けて作ったトークンと、その鍵の署名が要る。 */
    async createProof(
      session: PlayerSession,
      token: string,
      input: CreateProofInput,
    ): Promise<ProofView> {
      const { jkt } = session;
      if (jkt === null) {
        throw new ServiceError('unauthorized', {
          ja: 'もう一度ログインしてください',
          en: 'Please sign in again',
        });
      }
      // トークンだけを盗んでも、受け取れない。
      await requireHolder(jkt, token, input);
      return issue({ ...session, jkt }, input.boxKey);
    },

    /**
     * 端末にある証明を、再確認して新しくする。
     * 持ち物が変わっていなければ、署名を確かめるだけで、日付を新しくして返す。
     * beforeDatabase は、データベースに聞く前に呼ぶ。眠っていれば、ここで例外を投げて、出直してもらう。
     */
    async renewProof(
      input: RenewProofInput,
      origin: string | undefined,
      beforeDatabase: () => Promise<void> = () => Promise.resolve(),
    ): Promise<ProofView> {
      try {
        return await renew(input, origin, beforeDatabase);
      } catch (error) {
        const refusal = error instanceof ServiceError ? refusals[error.code] : undefined;
        if (!(error instanceof ServiceError) || !refusal) throw error;
        throw new ServiceError(error.code, error.words, { proof: refusal });
      }
    },

    /** 性能のファイル。証明と取り違えないように、種類の名前を分ける。 */
    async signItemData(this: void, { aud, ...content }: ItemDataClaims) {
      const [jwk] = await publicJwks;
      const key = jwk?.kid ?? '';
      const file = await new SignJWT(content)
        .setProtectedHeader({ alg: ALGORITHM, kid: key, typ: 'item-data+jwt' })
        .setAudience(aud)
        .sign(proofKey);
      return { key, file };
    },

    proofJwks: () => publicJwks,
  };
}

import { createHmac } from 'node:crypto';
import { and, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import { schema, takeLimit, type Database, type Limit } from '@game-api/db';
import {
  cookieFor,
  digest,
  newToken,
  passkeyChecks,
  readCookie,
  Refused,
  refuse,
  reply,
} from './passkeys.ts';

const { auditLogs, operatorPasskeys, operators, operatorTokens } = schema;

export interface Operator {
  operatorId: string;
  name: string;
}

export interface OperatorAuthOptions {
  db: Database;
  serviceOrigin: string;
  serviceName: string;
  /**
   * 接続元と、それを隠して数えるための鍵。住所の数は限られるので、鍵なしのハッシュでは元に戻せる。
   * 前にプロキシを置くときは、そのプロキシが書いた値だけを返すこと。
   */
  visitor?: { clientIp: (request: Request) => string | null; secret: string };
}

const MINUTE = 60_000;
const INVITE_LIFE = 60 * MINUTE;
const CHALLENGE_LIFE = 5 * MINUTE;
const SESSION_LIFE = 12 * 60 * MINUTE;
const TRIES_PER_IP: Limit = { max: 30, seconds: 10 * 60 };

const SESSION = 'operator';
const CHALLENGE = 'operator_try';

/**
 * 運営のログイン。会員のログインとは別で、パスキーだけを受ける。
 * 人を増やせるのは、サーバーの中で招待を作れる人だけ。画面からは増やせない。
 */
export function createOperatorAuth(options: OperatorAuthOptions) {
  const { db, serviceOrigin, serviceName, visitor } = options;
  const checks = passkeyChecks(serviceOrigin);
  const cookie = cookieFor('/ops', serviceOrigin);

  async function issue(
    kind: 'invite' | 'challenge' | 'session',
    life: number,
    values: { operatorId?: string; challenge?: string },
  ): Promise<string> {
    const token = newToken();
    await db.delete(operatorTokens).where(lt(operatorTokens.expiresAt, new Date()));
    await db.insert(operatorTokens).values({
      ...{ hash: digest(token), kind, ...values },
      expiresAt: new Date(Date.now() + life),
    });
    return token;
  }

  const matches = (kind: 'invite' | 'challenge' | 'session', token: string) =>
    and(
      ...[eq(operatorTokens.hash, digest(token)), eq(operatorTokens.kind, kind)],
      gt(operatorTokens.expiresAt, new Date()),
    );

  /** 取り出すと同時に消す。同じものが2回届いても、使えるのは先に届いた1回だけ。 */
  async function takeChallenge(request: Request) {
    const token = readCookie(request, CHALLENGE);
    const [row] = token
      ? await db.delete(operatorTokens).where(matches('challenge', token)).returning()
      : [];
    if (!row?.challenge) throw new Refused('時間が切れました。もう一度お試しください');
    return { operatorId: row.operatorId, challenge: row.challenge };
  }

  async function findInvite(token: unknown) {
    const [invite] = await db
      .select({ operatorId: operators.id, name: operators.name })
      .from(operatorTokens)
      .innerJoin(operators, eq(operators.id, operatorTokens.operatorId))
      .where(and(matches('invite', String(token)), isNull(operators.disabledAt)));
    if (!invite) throw new Refused('この招待は使えません。もう一度作ってもらってください');
    return invite;
  }

  async function signIn(operatorId: string): Promise<Response> {
    const token = await issue('session', SESSION_LIFE, { operatorId });
    await db
      .insert(auditLogs)
      .values({ actor: `operator:${operatorId}`, action: 'operator.signed_in' });
    return reply({}, [cookie(SESSION, token, SESSION_LIFE), cookie(CHALLENGE, '', 0)]);
  }

  const steps: Record<string, (request: Request, input: Input) => Promise<Response>> = {
    'register/options': async (_, { invite }) => {
      const { operatorId, name } = await findInvite(invite);
      const known = await db.query.operatorPasskeys.findMany({
        where: eq(operatorPasskeys.operatorId, operatorId),
      });
      const options = await checks.registration(
        { id: operatorId, name, site: `${serviceName} 運営` },
        known,
      );
      const { challenge } = options;
      const token = await issue('challenge', CHALLENGE_LIFE, { operatorId, challenge });
      return reply({ options }, [cookie(CHALLENGE, token, CHALLENGE_LIFE)]);
    },

    register: async (request, { invite, response }) => {
      const { operatorId } = await findInvite(invite);
      const attempt = await takeChallenge(request);
      if (attempt.operatorId !== operatorId) throw new Refused('招待が違います');
      const passkey = await checks.register(attempt.challenge, response);
      await db.transaction(async (tx) => {
        // 招待は1回だけ。同時に2人が使っても、片方は断る。
        const used = await tx
          .delete(operatorTokens)
          .where(matches('invite', String(invite)))
          .returning();
        if (used.length === 0) throw new Refused('この招待は、すでに使われています');
        await tx.insert(operatorPasskeys).values({ ...passkey, operatorId });
      });
      return signIn(operatorId);
    },

    'login/options': async () => {
      const options = await checks.question();
      const { challenge } = options;
      const token = await issue('challenge', CHALLENGE_LIFE, { challenge });
      return reply({ options }, [cookie(CHALLENGE, token, CHALLENGE_LIFE)]);
    },

    login: async (request, { response }) => {
      const { challenge } = await takeChallenge(request);
      const answer = response as { id?: unknown } | undefined;
      const [passkey] = await db
        .select({ key: operatorPasskeys })
        .from(operatorPasskeys)
        .innerJoin(operators, eq(operators.id, operatorPasskeys.operatorId))
        .where(and(eq(operatorPasskeys.id, String(answer?.id)), isNull(operators.disabledAt)));
      if (!answer || !passkey) throw new Refused('このパスキーは登録されていません');
      const { id, operatorId } = passkey.key;
      const counter = await checks.answer(challenge, answer, passkey.key);
      await db.update(operatorPasskeys).set({ counter }).where(eq(operatorPasskeys.id, id));
      return signIn(operatorId);
    },

    logout: async (request) => {
      const token = readCookie(request, SESSION);
      if (token) await db.delete(operatorTokens).where(matches('session', token));
      return reply({}, [cookie(SESSION, '', 0)]);
    },
  };

  return {
    /** 招待を作る。返した合言葉は、1時間のうちに1回だけ使える。同じ人の2台目にも使う。 */
    async invite(who: { name: string } | { operatorId: string }): Promise<string> {
      if ('operatorId' in who) return issue('invite', INVITE_LIFE, who);
      const [operator] = await db.insert(operators).values(who).returning();
      if (!operator) throw new Error('operator was not created');
      return issue('invite', INVITE_LIFE, { operatorId: operator.id });
    },

    /** いま運営に入っている人。who は、名前か番号。 */
    find: (who: string) =>
      db
        .select({ operatorId: operators.id, name: operators.name, createdAt: operators.createdAt })
        .from(operators)
        .where(
          and(
            isNull(operators.disabledAt),
            or(eq(operators.name, who), sql`${operators.id}::text = ${who.toLowerCase()}`),
          ),
        )
        .orderBy(operators.createdAt),

    /** 運営から外す。ログイン中の端末は次の操作から断られ、パスキーと使っていない招待も消える。 */
    async remove(operatorId: string, by: string): Promise<void> {
      await db.transaction(async (tx) => {
        const [removed] = await tx
          .update(operators)
          .set({ disabledAt: new Date() })
          .where(and(eq(operators.id, operatorId), isNull(operators.disabledAt)))
          .returning();
        if (!removed) throw new Error('運営の人が見つかりません');
        await tx.delete(operatorTokens).where(eq(operatorTokens.operatorId, operatorId));
        await tx.delete(operatorPasskeys).where(eq(operatorPasskeys.operatorId, operatorId));
        await tx.insert(auditLogs).values({
          ...{ actor: 'system', action: 'operator.removed', subjectId: operatorId },
          detail: { name: removed.name, by },
        });
      });
    },

    async authenticate(request: Request): Promise<Operator | null> {
      const token = readCookie(request, SESSION);
      if (!token) return null;
      const [operator] = await db
        .select({ operatorId: operators.id, name: operators.name })
        .from(operatorTokens)
        .innerJoin(operators, eq(operators.id, operatorTokens.operatorId))
        .where(and(matches('session', token), isNull(operators.disabledAt)));
      return operator ?? null;
    },

    /** /ops/auth の下への依頼。 */
    async handle(request: Request): Promise<Response> {
      const { pathname } = new URL(request.url);
      const step = steps[pathname.replace('/ops/auth/', '')];
      if (!step || request.method !== 'POST') return refuse('この URL はありません', 404);
      // ほかのサイトから、本人の端末を使って操作させない。
      if (request.headers.get('origin') !== serviceOrigin) return refuse('呼べない場所です', 403);
      const ip = visitor?.clientIp(request);
      if (visitor && ip) {
        const mark = createHmac('sha256', visitor.secret).update(`operator:${ip}`);
        if (!(await takeLimit(db, `operator:${mark.digest('base64url')}`, TRIES_PER_IP)))
          return refuse('回数が多すぎます。時間をおいて、もう一度お試しください', 429);
      }
      try {
        return await step(request, ((await request.json().catch(() => null)) ?? {}) as Input);
      } catch (error) {
        if (error instanceof Refused) return refuse(error.message, 403);
        throw error;
      }
    },
  };
}

export type OperatorAuth = ReturnType<typeof createOperatorAuth>;

interface Input {
  invite?: unknown;
  response?: unknown;
}

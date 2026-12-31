/** 初めて使う SSO を、確かめたメールアドレスの会員につなぐ。つなぐまでの控えは、このブラウザだけが使える。 */
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { and, eq, gt } from 'drizzle-orm';
import type { SignInProvider } from '@game-api/contracts';
import { schema, type Database } from '@game-api/db';

const { userAccounts, users, verifications } = schema;

export interface Arrival {
  provider: SignInProvider;
  /** 相手のサービスが付けた、利用者の番号。 */
  accountId: string;
}

/** ログインの部品と同じ名前にして、画面の文を分け合う。 */
export type LinkRefusal =
  | 'LINK_EXPIRED'
  | 'OTP_EXPIRED'
  | 'TOO_MANY_ATTEMPTS'
  | 'INVALID_OTP'
  | 'ACCOUNT_NOT_USABLE'
  | 'ALREADY_LINKED';

interface Kept extends Arrival {
  code?: { email: string; hash: string; expiresAt: number; misses: number };
}

const KEEP_MS = 10 * 60_000;
/** `__Host-` が付くと、隣のサブドメインからは置けない。置けると、他人の控えで会員につながせられる。http の手元では付けられない。 */
const cookieName = (isSecure: boolean) => (isSecure ? '__Host-linking' : 'linking');

class RefusedLink extends Error {
  readonly reason: LinkRefusal;
  constructor(reason: LinkRefusal) {
    super(reason);
    this.reason = reason;
  }
}

export function createLinking({
  db,
  digest,
  codeMs,
  attempts,
}: {
  db: Database;
  digest: (purpose: string, value: string) => string;
  codeMs: number;
  attempts: number;
}) {
  const keyOf = (token: string) => `linking:${digest('linking', token)}`;
  const isKept = (token: string) =>
    and(eq(verifications.identifier, keyOf(token)), gt(verifications.expiresAt, new Date()));
  const hashOf = (token: string, email: string, code: string) =>
    digest('link-code', `${token}:${email}:${code}`);
  const cookie = (value: string, seconds: number, isSecure: boolean) =>
    [
      `${cookieName(isSecure)}=${value}`,
      ...['Path=/', `Max-Age=${seconds}`, 'HttpOnly', 'SameSite=Lax'],
      ...(isSecure ? ['Secure'] : []),
    ].join('; ');

  return {
    tokenIn: (cookies: [name: string, value: string][], isSecure: boolean) =>
      new Map(cookies).get(cookieName(isSecure)) ?? '',
    cleared: (isSecure: boolean) => cookie('', 0, isSecure),

    /** 戻ってきた人の控えを作り、続きに使う Cookie を返す。 */
    async keep({ provider, accountId }: Arrival, isSecure: boolean): Promise<string> {
      const token = randomBytes(32).toString('base64url');
      await db.insert(verifications).values({
        identifier: keyOf(token),
        value: JSON.stringify({ provider, accountId } satisfies Kept),
        expiresAt: new Date(Date.now() + KEEP_MS),
      });
      return cookie(token, KEEP_MS / 1000, isSecure);
    },

    /** どのサービスの続きか。控えがなければ null。 */
    async providerOf(token: string): Promise<SignInProvider | null> {
      const [row] = await db
        .select({ value: verifications.value })
        .from(verifications)
        .where(isKept(token));
      return row ? (JSON.parse(row.value) as Kept).provider : null;
    },

    /** 新しい番号を作る。前の番号は使えなくなる。控えがなければ null。 */
    makeCode: (token: string, email: string): Promise<string | null> =>
      db.transaction(async (tx) => {
        const [row] = await tx.select().from(verifications).where(isKept(token)).for('update');
        if (!row) return null;
        const code = String(randomInt(1_000_000)).padStart(6, '0');
        const { provider, accountId } = JSON.parse(row.value) as Kept;
        const kept: Kept = {
          ...{ provider, accountId },
          code: {
            ...{ email, hash: hashOf(token, email, code), misses: 0 },
            expiresAt: Date.now() + codeMs,
          },
        };
        await tx
          .update(verifications)
          .set({ value: JSON.stringify(kept) })
          .where(eq(verifications.id, row.id));
        return code;
      }),

    /** 途中でやめたときと、別の方法を選んだとき。 */
    async drop(token: string): Promise<void> {
      await db.delete(verifications).where(eq(verifications.identifier, keyOf(token)));
    },

    /** 番号が合えば、そのアドレスの会員につなぐ。いなければ会員にする。 */
    async link(
      token: string,
      given: string,
    ): Promise<{ userId: string; isNew: boolean } | { refused: LinkRefusal }> {
      const work = db.transaction(async (tx) => {
        const [row] = await tx.select().from(verifications).where(isKept(token)).for('update');
        if (!row) return { refused: 'LINK_EXPIRED' as const };
        const kept = JSON.parse(row.value) as Kept;
        const { code } = kept;
        if (!code || code.expiresAt <= Date.now()) return { refused: 'OTP_EXPIRED' as const };
        if (code.misses >= attempts) return { refused: 'TOO_MANY_ATTEMPTS' as const };
        const [expected, actual] = [code.hash, hashOf(token, code.email, given)].map((one) =>
          Buffer.from(one),
        );
        if (!expected || !actual || !timingSafeEqual(expected, actual)) {
          const value = JSON.stringify({ ...kept, code: { ...code, misses: code.misses + 1 } });
          await tx.update(verifications).set({ value }).where(eq(verifications.id, row.id));
          return { refused: 'INVALID_OTP' as const };
        }
        const { email } = code;
        const [made] = await tx
          .insert(users)
          .values({ email, emailVerified: true })
          .onConflictDoNothing()
          .returning({ id: users.id });
        const [user] = await tx.select().from(users).where(eq(users.email, email)).for('update');
        // 止めた会員につなぐと、止め終わったあとに、つないだほうから入れてしまう。
        if (user?.status !== 'active') {
          await tx.delete(verifications).where(eq(verifications.id, row.id));
          return { refused: 'ACCOUNT_NOT_USABLE' as const };
        }
        const { provider, accountId } = kept;
        const [linked] = await tx
          .insert(userAccounts)
          .values({ userId: user.id, provider, accountId })
          .onConflictDoNothing()
          .returning({ id: userAccounts.id });
        if (!linked) {
          const [owner] = await tx
            .select({ userId: userAccounts.userId })
            .from(userAccounts)
            .where(and(eq(userAccounts.provider, provider), eq(userAccounts.accountId, accountId)));
          // ここで作った会員も残さないように、全部を取り消す。
          if (owner?.userId !== user.id) throw new RefusedLink('ALREADY_LINKED');
        }
        await tx.delete(verifications).where(eq(verifications.id, row.id));
        return { userId: user.id, isNew: Boolean(made) };
      });
      return work.catch((error: unknown) => {
        if (error instanceof RefusedLink) return { refused: error.reason };
        throw error;
      });
    },
  };
}

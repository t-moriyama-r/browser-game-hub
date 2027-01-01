/** 確認コードを入れてもらうまでの控え。頼んだブラウザごとに持つので、ほかの人が同じアドレスで頼んでも、間違えても、変わらない。 */
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, gt } from 'drizzle-orm';
import type { RecheckKind, SignInProvider } from '@game-api/contracts';
import { schema, type Database, type Transaction } from '@game-api/db';

const { userAccounts, users, userSessions, verifications } = schema;

/** login はログイン、linking は初めて使う SSO を会員につなぐ途中。互いの番号は使えない。 */
export type PendingKind = 'login' | 'linking';

export interface Arrival {
  provider: SignInProvider;
  /** 相手のサービスが付けた、利用者の番号。 */
  accountId: string;
}

export type CodeRefusal =
  | 'LINK_EXPIRED'
  | 'OTP_EXPIRED'
  | 'TOO_MANY_ATTEMPTS'
  | 'INVALID_OTP'
  | 'ACCOUNT_NOT_USABLE'
  | 'ALREADY_LINKED'
  | 'TOO_MANY_LINKS';

interface Kept {
  /** つなぐ SSO。ログインの番号にはない。 */
  arrival?: Arrival;
  /** つながなかったときに取り消す、LINE の権限の行。 */
  revocation?: string;
  code?: { email: string; hash: string; expiresAt: number; misses: number };
}

const KEEP_MS = 10 * 60_000;
/** SSO から戻ったあと、番号を頼めるのはここまで。送り直しで、いつまでも延ばせないようにする。 */
const LINKING_MS = 25 * 60_000;
/** SSO から戻ってから、つなげることがなくなるまで。 */
export const LINKABLE_MS = LINKING_MS + KEEP_MS;
/** `__Host-` が付くと、隣のサブドメインからは置けない。置けると、他人の控えで会員につながせられる。http の手元では付けられない。 */
const cookieName = (kind: PendingKind, isSecure: boolean) => (isSecure ? `__Host-${kind}` : kind);

class RefusedCode extends Error {
  readonly reason: CodeRefusal;
  constructor(reason: CodeRefusal) {
    super(reason);
    this.reason = reason;
  }
}

export function createPending({
  db,
  digest,
  codeMs,
  attempts,
  onLinked,
}: {
  db: Database;
  digest: (purpose: string, value: string) => string;
  codeMs: number;
  attempts: number;
  /** SSO が会員につながったとき。つなぐのと同じ処理の中で呼ぶ。isNew は、前からつながっていたのではないとき。つなぐのを断るなら false。 */
  onLinked: (
    tx: Transaction,
    link: Arrival & { userId: string; email: string; isNew: boolean },
  ) => Promise<boolean>;
}) {
  const keyOf = (kind: PendingKind | RecheckKind, token: string) =>
    `${kind}:${digest(kind, token)}`;
  const isKept = (kind: PendingKind | RecheckKind, token: string) =>
    and(eq(verifications.identifier, keyOf(kind, token)), gt(verifications.expiresAt, new Date()));
  const hashOf = (kind: PendingKind | RecheckKind, token: string, email: string, code: string) =>
    digest(`${kind}-code`, `${token}:${email}:${code}`);
  const cookie = (kind: PendingKind, value: string, seconds: number, isSecure: boolean) =>
    [
      `${cookieName(kind, isSecure)}=${value}`,
      ...['Path=/', `Max-Age=${seconds}`, 'HttpOnly', 'SameSite=Lax'],
      ...(isSecure ? ['Secure'] : []),
    ].join('; ');

  const newCode = (kind: PendingKind | RecheckKind, token: string, email: string) => {
    const value = String(randomInt(1_000_000)).padStart(6, '0');
    const hash = hashOf(kind, token, email, value);
    return { value, code: { email, hash, misses: 0, expiresAt: Date.now() + codeMs } };
  };

  /** 控えを押さえて、番号が合うかを見る。間違えた回数も、ここで数える。 */
  async function check(
    tx: Transaction,
    kind: PendingKind | RecheckKind,
    token: string,
    given: string,
  ) {
    const [row] = await tx
      .select()
      .from(verifications)
      .where(isKept(kind, token))
      .orderBy(desc(verifications.createdAt))
      .for('update');
    if (!row) {
      return { refused: kind === 'linking' ? ('LINK_EXPIRED' as const) : ('OTP_EXPIRED' as const) };
    }
    const kept = JSON.parse(row.value) as Kept;
    const { code, arrival, revocation } = kept;
    if (!code || code.expiresAt <= Date.now()) return { refused: 'OTP_EXPIRED' as const };
    if (code.misses >= attempts) return { refused: 'TOO_MANY_ATTEMPTS' as const };
    const [expected, actual] = [code.hash, hashOf(kind, token, code.email, given)].map((one) =>
      Buffer.from(one),
    );
    if (!expected || !actual || !timingSafeEqual(expected, actual)) {
      const value = JSON.stringify({ ...kept, code: { ...code, misses: code.misses + 1 } });
      await tx.update(verifications).set({ value }).where(eq(verifications.id, row.id));
      return { refused: 'INVALID_OTP' as const };
    }
    return { id: row.id, email: code.email, arrival, revocation };
  }

  return {
    /** ログインしている人の、操作の前の番号を作る。session は、いまのログインの番号。前の番号は使えなくなる。退会していたら null。 */
    makeRecheck: (
      kind: RecheckKind,
      { session, userId, email }: { session: string; userId: string; email: string },
    ): Promise<string | null> =>
      db.transaction(async (tx) => {
        const isSame = and(eq(users.id, userId), eq(users.email, email));
        const [member] = await tx.select({ id: users.id }).from(users).where(isSame).for('share');
        if (!member) return null;
        const identifier = keyOf(kind, session);
        const { value, code } = newCode(kind, session, email);
        await tx.delete(verifications).where(eq(verifications.identifier, identifier));
        await tx.insert(verifications).values({
          ...{ identifier, value: JSON.stringify({ code } satisfies Kept) },
          expiresAt: new Date(code.expiresAt),
        });
        return value;
      }),

    /** 番号が合い、送った先がいまのアドレスと同じなら、控えを消して null を返す。操作と同じ処理の中で呼ぶ。 */
    async recheck(
      tx: Transaction,
      kind: RecheckKind,
      { session, email, given }: { session: string; email: string | null; given: string },
    ): Promise<CodeRefusal | null> {
      // 会員の行を待つ間に、「すべての端末でログアウト」が済んでいることがある。
      const isIn = await tx.$count(userSessions, eq(userSessions.id, session));
      if (isIn === 0) return 'OTP_EXPIRED';
      const found = await check(tx, kind, session, given);
      if ('refused' in found) return found.refused;
      if (found.email !== email) return 'OTP_EXPIRED';
      await tx.delete(verifications).where(eq(verifications.identifier, keyOf(kind, session)));
      return null;
    },

    tokenIn: (kind: PendingKind, cookies: [name: string, value: string][], isSecure: boolean) =>
      new Map(cookies).get(cookieName(kind, isSecure)) ?? '',
    cleared: (kind: PendingKind, isSecure: boolean) => cookie(kind, '', 0, isSecure),

    /** 控えを作り、続きに使う合言葉と Cookie を返す。 */
    async keep(
      kind: PendingKind,
      isSecure: boolean,
      kept: Pick<Kept, 'arrival' | 'revocation'> = {},
      tx: Database | Transaction = db,
    ) {
      const token = randomBytes(32).toString('base64url');
      await tx.insert(verifications).values({
        identifier: keyOf(kind, token),
        value: JSON.stringify(kept satisfies Kept),
        expiresAt: new Date(Date.now() + KEEP_MS),
      });
      return { token, cookie: cookie(kind, token, KEEP_MS / 1000, isSecure) };
    },

    /** どのサービスの続きか。控えがなければ null。 */
    async providerOf(token: string): Promise<SignInProvider | null> {
      const [row] = await db
        .select({ value: verifications.value })
        .from(verifications)
        .where(isKept('linking', token));
      return row ? ((JSON.parse(row.value) as Kept).arrival?.provider ?? null) : null;
    },

    /** 新しい番号を作る。同じブラウザの前の番号は使えなくなる。控えも、そこから数え直す。控えがなければ null。 */
    makeCode: (kind: PendingKind, token: string, email: string, isSecure: boolean) =>
      db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(verifications)
          .where(isKept(kind, token))
          .for('update');
        if (!row) return null;
        const isOver = Date.now() > row.createdAt.getTime() + LINKING_MS;
        if (kind === 'linking' && isOver) return null;
        const { value: code, code: kept } = newCode(kind, token, email);
        const before = JSON.parse(row.value) as Kept;
        await tx
          .update(verifications)
          .set({
            value: JSON.stringify({ ...before, code: kept } satisfies Kept),
            expiresAt: new Date(Date.now() + KEEP_MS),
          })
          .where(eq(verifications.id, row.id));
        return { code, cookie: cookie(kind, token, KEEP_MS / 1000, isSecure) };
      }),

    /** 途中でやめたときと、別の方法を選んだとき。取り消す LINE の権限があれば、その行の番号を返す。 */
    async drop(kind: PendingKind, token: string): Promise<string | null> {
      const [row] = await db
        .delete(verifications)
        .where(eq(verifications.identifier, keyOf(kind, token)))
        .returning({ value: verifications.value });
      return row ? ((JSON.parse(row.value) as Kept).revocation ?? null) : null;
    },

    /** 番号が合えば、そのアドレスの会員を返す。いなければ会員にする。SSO の続きなら、その会員につなぐ。 */
    async finish(
      kind: PendingKind,
      token: string,
      given: string,
    ): Promise<
      | {
          userId: string;
          email: string;
          isNew: boolean;
          /** 番号を確かめたときの、「すべての端末でログアウト」の時刻。 */
          forgottenAt: Date | null;
          arrival?: Arrival;
        }
      | { refused: CodeRefusal; revocation?: string }
    > {
      const work = db.transaction(async (tx) => {
        const found = await check(tx, kind, token, given);
        if ('refused' in found) return { refused: found.refused };
        const { id, email, arrival, revocation } = found;
        const [made] = await tx
          .insert(users)
          .values({ email, emailVerified: true })
          .onConflictDoNothing()
          .returning({ id: users.id });
        const [user] = await tx.select().from(users).where(eq(users.email, email)).for('update');
        // 止めた会員につなぐと、止め終わったあとに、つないだほうから入れてしまう。
        if (user?.status !== 'active') {
          await tx.delete(verifications).where(eq(verifications.id, id));
          return {
            refused: 'ACCOUNT_NOT_USABLE' as const,
            ...(revocation ? { revocation } : {}),
          };
        }
        if (arrival) {
          const [linked] = await tx
            .insert(userAccounts)
            .values({ userId: user.id, ...arrival })
            .onConflictDoNothing()
            .returning({ id: userAccounts.id });
          if (!linked) {
            const { provider, accountId } = arrival;
            const [owner] = await tx
              .select({ userId: userAccounts.userId })
              .from(userAccounts)
              .where(
                and(eq(userAccounts.provider, provider), eq(userAccounts.accountId, accountId)),
              );
            // ここで作った会員も残さないように、全部を取り消す。
            if (owner?.userId !== user.id) throw new RefusedCode('ALREADY_LINKED');
          }
          const link = { ...arrival, userId: user.id, email, isNew: Boolean(linked) };
          if (!(await onLinked(tx, link))) throw new RefusedCode('TOO_MANY_LINKS');
        }
        await tx.delete(verifications).where(eq(verifications.id, id));
        return {
          ...{ userId: user.id, email, isNew: Boolean(made) },
          forgottenAt: user.devicesForgottenAt,
          ...(arrival ? { arrival } : {}),
        };
      });
      return work.catch((error: unknown) => {
        if (error instanceof RefusedCode) return { refused: error.reason };
        throw error;
      });
    },
  };
}

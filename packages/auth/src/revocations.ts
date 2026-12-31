/** LINE で許可してもらった権限の取り消し。退会や連携の解除のあと、本人に代わって LINE に頼む。 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { and, eq, gt, lte, sql } from 'drizzle-orm';
import { schema, type Database, type Transaction } from '@game-api/db';

const { lineRevocations, userAccounts } = schema;
const CIPHER = 'aes-256-gcm';
const [NONCE, TAG] = [12, 16];
/** LINE のトークンの期限と同じ。過ぎたら、取り消しにも使えない。 */
const KEEP_MS = 30 * 24 * 60 * 60_000;
const TIMEOUT_MS = 5_000;
/** 1回の見回りで、続けて何件失敗したら止めるか。 */
const GIVE_UP_AFTER = 3;
/** 1回の見回りで頼む数。 */
const PER_ROUND = 200;

const LINE = {
  // https://developers.line.biz/ja/reference/messaging-api/#issue-stateless-channel-access-token
  token: 'https://api.line.me/oauth2/v3/token',
  // https://developers.line.biz/ja/reference/line-login/#deauthorize
  deauthorize: 'https://api.line.me/user/v1/deauthorize',
};

export type LineRevoker = ReturnType<typeof createLineRevoker>;

export function createLineRevoker({
  db,
  line,
  secret,
  onError,
}: {
  db: Database;
  /** LINE の鍵。なければ、列に入れず、頼みもしない。 */
  line: { clientId: string; clientSecret: string } | undefined;
  /** 列に置くトークンと番号を、読めない形にする鍵。 */
  secret: string;
  onError: (error: unknown) => void;
}) {
  const key = createHash('sha256').update(`line-revocation:${secret}`).digest();
  const holderOf = (accountId: string) =>
    createHmac('sha256', key).update(accountId).digest('base64url');
  /** 同じ LINE の人の、つなぐ処理と控える処理を、1つずつ進める。 */
  const hold = (tx: Transaction | Database, holder: string) =>
    tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${holder}, 0))`);
  const seal = (text: string) => {
    const nonce = randomBytes(NONCE);
    const cipher = createCipheriv(CIPHER, key, nonce, { authTagLength: TAG });
    const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString('base64url');
  };
  const open = (sealed: string) => {
    const bytes = Buffer.from(sealed, 'base64url');
    const cipher = createDecipheriv(CIPHER, key, bytes.subarray(0, NONCE), { authTagLength: TAG });
    cipher.setAuthTag(bytes.subarray(NONCE, NONCE + TAG));
    return Buffer.concat([cipher.update(bytes.subarray(NONCE + TAG)), cipher.final()]).toString();
  };

  const post = (url: string, init: { headers?: Record<string, string>; body: BodyInit }) =>
    fetch(url, {
      ...{ method: 'POST', redirect: 'error', ...init },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

  /** 15分だけ使える、チャネルの鍵。 */
  async function channelToken(): Promise<string> {
    if (!line) throw new Error('LINE の鍵がありません');
    const asked = await post(LINE.token, {
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        ...{ client_id: line.clientId, client_secret: line.clientSecret },
      }),
    });
    if (!asked.ok) throw new Error(`LINE の鍵を作れません (${asked.status})`);
    return ((await asked.json()) as { access_token?: string }).access_token ?? '';
  }

  /** 1件を頼む。済んだら行を消して true。その1件だけがだめなら false。LINE が止まっていれば、例外を投げる。 */
  async function ask(row: { id: string; sealed: string }, channel: string): Promise<boolean> {
    const { id } = row;
    const forget = () => db.delete(lineRevocations).where(eq(lineRevocations.id, id));
    let userAccessToken: string;
    try {
      userAccessToken = open(row.sealed);
    } catch {
      // 鍵を替えると、前の行は二度と読めない。残しても、することがない。
      onError(
        new Error('LINE の権限の取り消しを、1件あきらめました。AUTH_SECRET が替わっています'),
      );
      await forget();
      return false;
    }
    const answer = await post(LINE.deauthorize, {
      headers: { authorization: `Bearer ${channel}`, 'content-type': 'application/json' },
      body: JSON.stringify({ userAccessToken }),
    });
    // 400 は、もう取り消されているか、トークンが切れている。どちらも、することは残っていない。
    if (answer.ok || answer.status === 400) {
      await forget();
      return true;
    }
    const error = new Error(`LINE の権限を取り消せません (${answer.status})`);
    if (answer.status >= 500 || answer.status === 429 || answer.status === 401) throw error;
    onError(error);
    return false;
  }

  return {
    /**
     * 取り消すトークンを列に入れる。会員を消すときは、同じ処理の中で呼ぶ。だれのものかは書かない。
     * linking は、会員につなぐ途中の人。つながったら捨てられるように、番号を元に戻せない形で添え、ms の間は待つ。
     * 取り消しは、トークン1つではなく、その人の許可の全部に効く。だから、いちばん新しい1行だけを残し、
     * もう会員につながっていれば、何も残さない。
     */
    async queue(
      tx: Transaction | Database,
      token: string,
      linking?: { accountId: string; ms: number },
    ): Promise<string | null> {
      if (!line) return null;
      const now = Date.now();
      const holder = linking ? holderOf(linking.accountId) : null;
      if (linking && holder) {
        await hold(tx, holder);
        const { accountId } = linking;
        const mine = and(eq(userAccounts.provider, 'line'), eq(userAccounts.accountId, accountId));
        if ((await tx.$count(userAccounts, mine)) > 0) return null;
        await tx.delete(lineRevocations).where(eq(lineRevocations.holder, holder));
      }
      const [row] = await tx
        .insert(lineRevocations)
        .values({
          ...{ sealed: seal(token), expiresAt: new Date(now + KEEP_MS) },
          dueAt: new Date(now + (linking?.ms ?? 0)),
          holder,
        })
        .returning({ id: lineRevocations.id });
      return row?.id ?? null;
    },

    /** 会員につながった LINE の、つなぐ途中の分を捨てる。取り消すと、その会員が次に入るとき、もう一度許可を求められる。 */
    async discard(tx: Transaction, accountId: string): Promise<void> {
      const holder = holderOf(accountId);
      await hold(tx, holder);
      await tx.delete(lineRevocations).where(eq(lineRevocations.holder, holder));
    },

    /** 列に入れた1件を、待つ時間が残っていても、すぐに頼む。済まなければ false を返し、行を残して、あとの見回りに任せる。 */
    async run(id: string): Promise<boolean> {
      try {
        const now = new Date();
        const isThis = eq(lineRevocations.id, id);
        const [row] = await db
          .update(lineRevocations)
          .set({ dueAt: now, triedAt: now })
          .where(isThis)
          .returning();
        if (!row) return true;
        const channel = await channelToken();
        // 鍵を待つ間に、会員につながっていることがある。
        return (await db.$count(lineRevocations, isThis)) === 0 || (await ask(row, channel));
      } catch (error) {
        onError(error);
        return false;
      }
    },

    /** 残っている分を、前に頼んだのが古い順に、もう一度頼む。期限の過ぎたトークンは消す。LINE が止まっていれば、例外を投げて、次の回にする。 */
    async retry({
      signal,
      onStep,
    }: { signal?: AbortSignal; onStep?: () => void } = {}): Promise<void> {
      const now = new Date();
      await db.delete(lineRevocations).where(lte(lineRevocations.expiresAt, now));
      const rows = await db
        .select()
        .from(lineRevocations)
        .where(and(gt(lineRevocations.expiresAt, now), lte(lineRevocations.dueAt, now)))
        .orderBy(lineRevocations.triedAt)
        .limit(PER_ROUND);
      if (rows.length === 0 || signal?.aborted) return;
      const channel = await channelToken();
      let failures = 0;
      for (const row of rows) {
        if (signal?.aborted) return;
        const isThis = eq(lineRevocations.id, row.id);
        const triedAt = new Date();
        const { rowCount } = await db.update(lineRevocations).set({ triedAt }).where(isThis);
        // この回の間に、会員につながった。
        if (rowCount === 0) continue;
        try {
          await ask(row, channel);
          failures = 0;
        } catch (error) {
          // 続けて失敗したら、LINE が止まっているとみなす。
          failures += 1;
          if (failures >= GIVE_UP_AFTER) throw error;
          onError(error);
        }
        onStep?.();
      }
    },
  };
}

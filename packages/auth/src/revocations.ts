/** LINE で許可してもらった権限の取り消し。退会や連携の解除のあと、本人に代わって LINE に頼む。 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { eq, gt, lte } from 'drizzle-orm';
import { schema, type Database, type Transaction } from '@game-api/db';

const { lineRevocations } = schema;
const CIPHER = 'aes-256-gcm';
const [NONCE, TAG] = [12, 16];
/** LINE のトークンの期限と同じ。過ぎたら、取り消しにも使えない。 */
const KEEP_MS = 30 * 24 * 60 * 60_000;
const TIMEOUT_MS = 5_000;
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
  /** 列に置くトークンを、読めない形にする鍵。 */
  secret: string;
  onError: (error: unknown) => void;
}) {
  const key = createHash('sha256').update(`line-revocation:${secret}`).digest();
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

  async function deauthorize(userAccessToken: string): Promise<void> {
    if (!line) throw new Error('LINE の鍵がありません');
    const asked = await post(LINE.token, {
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        ...{ client_id: line.clientId, client_secret: line.clientSecret },
      }),
    });
    if (!asked.ok) throw new Error(`LINE の鍵を作れません (${asked.status})`);
    const { access_token: token } = (await asked.json()) as { access_token?: string };
    const answer = await post(LINE.deauthorize, {
      headers: { authorization: `Bearer ${token ?? ''}`, 'content-type': 'application/json' },
      body: JSON.stringify({ userAccessToken }),
    });
    // 400 は、もう取り消されているか、トークンが切れている。どちらも、することは残っていない。
    if (!answer.ok && answer.status !== 400)
      throw new Error(`LINE の権限を取り消せません (${answer.status})`);
  }

  /** 1件を頼む。LINE が応えなければ false を返し、行を残して、あとの見回りに任せる。 */
  async function run(id: string): Promise<boolean> {
    try {
      const [row] = await db.select().from(lineRevocations).where(eq(lineRevocations.id, id));
      if (!row) return true;
      await deauthorize(open(row.sealed));
      await db.delete(lineRevocations).where(eq(lineRevocations.id, id));
      return true;
    } catch (error) {
      onError(error);
      return false;
    }
  }

  return {
    /** 取り消すトークンを列に入れる。会員を消すのと同じ処理の中で呼ぶ。だれのものかは書かない。 */
    async queue(tx: Transaction | Database, token: string): Promise<string | null> {
      if (!line) return null;
      const [row] = await tx
        .insert(lineRevocations)
        .values({ sealed: seal(token), expiresAt: new Date(Date.now() + KEEP_MS) })
        .returning({ id: lineRevocations.id });
      return row?.id ?? null;
    },

    run,

    /** 残っている分を、もう一度頼む。期限の過ぎたトークンは消す。 */
    async retry({ signal }: { signal?: AbortSignal } = {}): Promise<void> {
      const now = new Date();
      await db.delete(lineRevocations).where(lte(lineRevocations.expiresAt, now));
      const rows = await db
        .select({ id: lineRevocations.id })
        .from(lineRevocations)
        .where(gt(lineRevocations.expiresAt, now))
        .orderBy(lineRevocations.createdAt)
        .limit(PER_ROUND);
      for (const { id } of rows) {
        // 1件がだめなら、LINE が止まっている。続けて頼まず、次の回にする。
        if (signal?.aborted || !(await run(id))) return;
      }
    },
  };
}

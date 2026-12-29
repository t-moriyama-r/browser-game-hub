import { and, eq, gt, lt } from 'drizzle-orm';
import { schema, takeLimit, type Database, type Limit, type Transaction } from '@game-api/db';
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

const { developerPasskeys, developers, developerTokens, payoutAccounts } = schema;

export interface DeveloperPasskeyOptions {
  db: Database;
  serviceOrigin: string;
  serviceName: string;
  /**
   * 登録を1つの取引にまとめ、記録と、本人への知らせを一緒に残す。同じ人の分は、1つずつ進める。
   * save が断れば、何も残さない。
   */
  addPasskey: (developerId: string, save: (tx: Transaction) => Promise<void>) => Promise<void>;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/**
 * 合言葉が使える長さ。confirmed は、確かめてから、口座の入力欄を開くまでの分。
 * setup は、口座の欄を開いたブラウザが1つだけだったかを後から数えるので、長く残す。
 */
const LIFE = { challenge: 5 * MINUTE, confirmed: 10 * MINUTE, setup: 30 * DAY };
/** 口座が入ってから、ログインだけで1つ目のパスキーを足せる長さ。 */
const FIRST_PASSKEY = DAY;
type Kind = keyof typeof LIFE;
const COOKIES: Record<Kind, string> = {
  challenge: 'developer_try',
  confirmed: 'developer_confirmed',
  setup: 'developer_setup',
};
const TRIES: Limit = { max: 30, seconds: 10 * 60 };
const MAX_PASSKEYS = 10;

/** 取引の中では、取引の接続で読む。別の接続を待つと、同時に来たときに互いに待ち合う。 */
type Reader = Pick<Database, '$count' | 'query'>;

/**
 * 開発者のパスキー。ログインはメールの番号でできるので、振込先を替えるときは、これで本人ともう一度確かめる。
 * 足せるのは、初めての口座を入れたと分かるブラウザか、登録ずみのパスキーで確かめた直後だけ。ログインしただけでは足せない。
 */
export function createDeveloperPasskeys(options: DeveloperPasskeyOptions) {
  const { db, serviceOrigin, serviceName, addPasskey } = options;
  const checks = passkeyChecks(serviceOrigin);
  const cookie = cookieFor('/app/developer', serviceOrigin);

  async function issue(
    kind: Kind,
    developerId: string,
    { challenge, to = db }: { challenge?: string; to?: Pick<Database, 'insert' | 'delete'> } = {},
  ): Promise<string> {
    const token = newToken();
    await to.delete(developerTokens).where(lt(developerTokens.expiresAt, new Date()));
    await to.insert(developerTokens).values({
      ...{ hash: digest(token), kind, developerId, challenge: challenge ?? null },
      expiresAt: new Date(Date.now() + LIFE[kind]),
    });
    return cookie(COOKIES[kind], token, LIFE[kind]);
  }

  const matches = (request: Request, kind: Kind, developerId: string) =>
    and(
      ...[eq(developerTokens.kind, kind), eq(developerTokens.developerId, developerId)],
      eq(developerTokens.hash, digest(readCookie(request, COOKIES[kind]) ?? '')),
      gt(developerTokens.expiresAt, new Date()),
    );
  const has = async (from: Reader, request: Request, kind: Kind, developerId: string) =>
    (await from.$count(developerTokens, matches(request, kind, developerId))) > 0;

  /** 取り出すと同時に消す。同じものが2回届いても、使えるのは先に届いた1回だけ。 */
  async function takeChallenge(request: Request, developerId: string): Promise<string> {
    const [row] = await db
      .delete(developerTokens)
      .where(matches(request, 'challenge', developerId))
      .returning();
    if (!row?.challenge) throw new Refused('時間が切れました。もう一度お試しください');
    return row.challenge;
  }

  const listOf = (from: Reader, developerId: string) =>
    from.query.developerPasskeys.findMany({
      where: eq(developerPasskeys.developerId, developerId),
    });

  async function canAdd(
    request: Request,
    developerId: string,
    from: Reader = db,
  ): Promise<boolean> {
    if (await has(from, request, 'confirmed', developerId)) return true;
    if (!(await has(from, request, 'setup', developerId))) return false;
    // もう1つ目がある人の分は、遅れて渡った合言葉でも足せないようにする。
    if ((await listOf(from, developerId)).length > 0) return false;
    // 口座が入る前に、ほかのブラウザも口座の欄を開いていれば、どちらが本人か分からない。
    const [opened, banks] = await Promise.all([
      from.$count(
        developerTokens,
        and(eq(developerTokens.developerId, developerId), eq(developerTokens.kind, 'setup')),
      ),
      from.$count(
        payoutAccounts,
        and(
          eq(payoutAccounts.developerId, developerId),
          gt(payoutAccounts.bankSince, new Date(Date.now() - FIRST_PASSKEY)),
        ),
      ),
    ]);
    return opened === 1 && banks > 0;
  }

  async function requireAdding(
    request: Request,
    developerId: string,
    from: Reader = db,
  ): Promise<void> {
    if (!(await canAdd(request, developerId, from)))
      throw new Refused('先に、登録ずみのパスキーで確かめてください');
    if ((await listOf(from, developerId)).length >= MAX_PASSKEYS)
      throw new Refused(`パスキーは${MAX_PASSKEYS}個まで登録できます`);
  }

  const steps: Record<
    string,
    (request: Request, developerId: string, response: unknown) => Promise<Response>
  > = {
    'register/options': async (request, developerId) => {
      await requireAdding(request, developerId);
      const [developer] = await db.select().from(developers).where(eq(developers.id, developerId));
      const asked = await checks.registration(
        { id: developerId, name: developer?.name ?? developerId, site: `${serviceName} 振込先` },
        await listOf(db, developerId),
      );
      return reply({ options: asked }, [await issue('challenge', developerId, asked)]);
    },

    register: async (request, developerId, response) => {
      await requireAdding(request, developerId);
      const passkey = await checks.register(await takeChallenge(request, developerId), response);
      await addPasskey(developerId, async (tx) => {
        // 確かめている間に、ほかの登録や、運営の決定が先に済んでいるかもしれない。
        await requireAdding(request, developerId, tx);
        await tx.delete(developerTokens).where(matches(request, 'setup', developerId));
        const added = await tx
          .insert(developerPasskeys)
          .values({ ...passkey, developerId })
          .onConflictDoNothing()
          .returning();
        if (added.length === 0) throw new Refused('このパスキーは、もう登録されています');
      });
      return reply({}, [cookie(COOKIES.setup, '', 0), cookie(COOKIES.challenge, '', 0)]);
    },

    'confirm/options': async (_, developerId) => {
      const known = await listOf(db, developerId);
      if (known.length === 0) throw new Refused('パスキーが登録されていません');
      const asked = await checks.question(known);
      return reply({ options: asked }, [await issue('challenge', developerId, asked)]);
    },

    confirm: async (request, developerId, response) => {
      const challenge = await takeChallenge(request, developerId);
      const { id } = (response ?? {}) as { id?: unknown };
      const passkey = (await listOf(db, developerId)).find((known) => known.id === id);
      if (!passkey) throw new Refused('このパスキーは登録されていません');
      const counter = await checks.answer(challenge, response, passkey);
      const confirmed = await db.transaction(async (tx) => {
        const kept = await tx
          .update(developerPasskeys)
          .set({ counter })
          .where(eq(developerPasskeys.id, passkey.id))
          .returning();
        // 確かめている間に、運営がパスキーを消していれば、確かめたことにしない。
        if (kept.length === 0) throw new Refused('このパスキーは登録されていません');
        return issue('confirmed', developerId, { to: tx });
      });
      return reply({}, [confirmed, cookie(COOKIES.challenge, '', 0)]);
    },
  };

  return {
    /** いま、このブラウザからパスキーを足せるか。 */
    canAdd,
    /** このブラウザで、いまパスキーを確かめたところか。 */
    isConfirmed: (request: Request, developerId: string) =>
      has(db, request, 'confirmed', developerId),
    /** 初めての口座の欄を開いたブラウザに渡す Cookie。もう渡してあれば、期限だけを延ばす。 */
    async startSetup(request: Request, developerId: string): Promise<string> {
      const token = readCookie(request, COOKIES.setup) ?? '';
      const [kept] = await db
        .update(developerTokens)
        .set({ expiresAt: new Date(Date.now() + LIFE.setup) })
        .where(matches(request, 'setup', developerId))
        .returning();
      return kept ? cookie(COOKIES.setup, token, LIFE.setup) : issue('setup', developerId);
    },

    /** ログインした開発者からの依頼。step は register/options、register、confirm/options、confirm のどれか。 */
    async handle(request: Request, developerId: string, step: string): Promise<Response> {
      const run = steps[step];
      if (!run) return refuse('この URL はありません', 404);
      if (!(await takeLimit(db, `developer_passkey:${developerId}`, TRIES)))
        return refuse('回数が多すぎます。時間をおいて、もう一度お試しください', 429);
      const input = (await request.json().catch(() => null)) as { response?: unknown } | null;
      try {
        return await run(request, developerId, input?.response);
      } catch (error) {
        if (error instanceof Refused) return refuse(error.message, 403);
        throw error;
      }
    },
  };
}

export type DeveloperPasskeys = ReturnType<typeof createDeveloperPasskeys>;

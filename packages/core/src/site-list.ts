import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import type { SiteThreat } from '@game-api/checks';
import { schema, type Database, type OperatorAlert, type Transaction } from '@game-api/db';
import type { CoreContext, StepOptions } from './context.ts';
import { sendAsked } from './errands.ts';
import { ServiceError } from './errors.ts';
import { stopSales } from './sellers.ts';

const { gameOrigins, games, operatorAlerts } = schema;

const HOUR = 60 * 60_000;
/** 1回の問い合わせを待つ長さ。 */
const PATIENCE = 5_000;
/** 1つのページを照らすのに試す回数。 */
const TRIES = 2;
/** 続けてこれだけ照らせなければ、相手が止まっているとみて、残りは次の回に任せる。 */
const GIVE_UP = 3;

const THREATS: Record<SiteThreat, string> = {
  phishing: '詐欺の疑い',
  malware: '悪いプログラムの疑い',
  unwanted: '望まないプログラムの疑い',
};

export interface Listed {
  url: string;
  threat: SiteThreat;
}
type Looked = { listed: Listed | null; isComplete: boolean };

/** ページを一覧と照らす。1つでも載っていれば listed に入れる。isComplete は、すべてを照らせたか。 */
export async function lookUp(
  { siteList }: Pick<CoreContext, 'siteList'>,
  urls: string[],
): Promise<Looked> {
  if (!siteList) return { listed: null, isComplete: true };
  const find = async (url: string): Promise<SiteThreat | null | undefined> => {
    for (let left = TRIES; left > 0; left -= 1) {
      try {
        return await siteList.find(url, AbortSignal.timeout(PATIENCE));
      } catch {
        // もう一度だけ試す。
      }
    }
    return undefined;
  };
  const found = await Promise.all(
    // 手元で試すページ(http)は、外の一覧には載らない。
    [...new Set(urls)]
      .filter((url) => url.startsWith('https:'))
      .map(async (url) => ({ url, threat: await find(url) })),
  );
  const listed = found.flatMap(({ url, threat }) => (threat ? [{ url, threat }] : []));
  return { listed: listed[0] ?? null, isComplete: found.every((row) => row.threat !== undefined) };
}

/** ゲームが登録しているすべてのページ。 */
async function pagesOf(db: Database | Transaction, gameId: string): Promise<string[]> {
  const [game] = await db
    .select({ listingUrl: games.listingUrl })
    .from(games)
    .where(eq(games.id, gameId));
  const sites = await db
    .select({ url: gameOrigins.url })
    .from(gameOrigins)
    .where(eq(gameOrigins.gameId, gameId));
  return [...sites.map(({ url }) => url), ...(game?.listingUrl ? [game.listingUrl] : [])];
}

/** 一覧に載ったページがあるゲームの販売を止める。もう登録から外れているか、もう止まっていれば、何もしない。 */
export async function stopListed(
  tx: Transaction,
  gameId: string,
  { url, threat }: Listed,
): Promise<OperatorAlert | null> {
  // サイトの登録を変える処理と、順番に動かす。
  await tx.select().from(games).where(eq(games.id, gameId)).for('no key update');
  if (!(await pagesOf(tx, gameId)).includes(url)) return null;
  const reason = `登録されたページが、危険なサイトの一覧に載っています（${THREATS[threat]}）: ${url}`;
  const stopped = await stopSales(tx, gameId, { by: 'unsafe_site', reason, actor: 'system' });
  return stopped ? { kind: 'sales_stopped', gameId, reason } : null;
}

/** 販売を再開してよいか。まだ載っているか、照らせなければ断る。 */
export async function requireUnlisted(context: CoreContext, gameId: string): Promise<void> {
  const { listed, isComplete } = await lookUp(context, await pagesOf(context.db, gameId));
  if (listed) {
    throw new ServiceError('conflict', {
      ja: `${listed.url} が、危険なサイトの一覧に載っています（${THREATS[listed.threat]}）。一覧から外れるか、開発者がこのページの登録を外すと、再開できます`,
      en: `${listed.url} is on the list of unsafe sites. Sales can resume once it is off the list or the developer removes it`,
    });
  }
  if (!isComplete) {
    throw new ServiceError('conflict', {
      ja: '危険なサイトの一覧と照合できませんでした。しばらくしてから、もう一度お試しください',
      en: 'Could not check the list of unsafe sites. Please try again later',
    });
  }
}

export function siteListService(
  context: CoreContext,
  {
    postAlert,
    alsoTell,
  }: {
    postAlert: (alert: OperatorAlert, tx: Transaction) => Promise<void>;
    alsoTell: (alert: OperatorAlert) => Promise<void>;
  },
) {
  const { db } = context;

  /** 照らせない間の知らせは、1日に1回だけにする。 */
  async function tellUnchecked(count: number): Promise<void> {
    const alert = { kind: 'sites_unchecked' as const, count };
    const isNew = await db.transaction(async (tx) => {
      const told = await tx.$count(
        operatorAlerts,
        and(
          sql`${operatorAlerts.alert}->>'kind' = ${alert.kind}`,
          gte(operatorAlerts.createdAt, new Date(Date.now() - 23 * HOUR)),
        ),
      );
      if (told > 0) return false;
      await postAlert(alert, tx);
      return true;
    });
    if (isNew) await alsoTell(alert);
  }

  return {
    /**
     * 売っているゲームのページを、危険なサイトの一覧と照らす。載っていれば販売を止め、運営と開発者に知らせる。
     * restMs より前に照らしたものだけを見る。照らせなかったときは、販売を止めずに運営へ知らせ、次の回にまた試す。
     */
    async checkSites({
      restMs = 23 * HOUR,
      signal,
      onStep,
    }: StepOptions & { restMs?: number } = {}): Promise<void> {
      if (!context.siteList) return;
      const verified = db
        .select({ gameId: gameOrigins.gameId })
        .from(gameOrigins)
        .where(isNotNull(gameOrigins.verifiedAt));
      const rows = await db
        .select({ id: games.id, checkedAt: games.sitesCheckedAt })
        .from(games)
        .where(
          and(
            ...[eq(games.status, 'active'), isNull(games.salesStoppedAt)],
            inArray(games.id, verified),
            or(
              isNull(games.sitesCheckedAt),
              lte(games.sitesCheckedAt, new Date(Date.now() - restMs)),
            ),
          ),
        )
        .orderBy(asc(games.sitesCheckedAt), asc(games.id));
      let [left, missed] = [rows.length, 0];
      for (const { id, checkedAt } of rows) {
        if (signal?.aborted) return;
        if (missed === GIVE_UP) break;
        onStep?.();
        const { listed, isComplete } = await lookUp(context, await pagesOf(db, id));
        if (listed) {
          const alert = await db.transaction(async (tx) => {
            const made = await stopListed(tx, id, listed);
            if (made) await postAlert(made, tx);
            return made;
          });
          if (alert) await alsoTell(alert);
          await sendAsked();
        }
        missed = isComplete ? 0 : missed + 1;
        if (!isComplete) continue;
        left -= 1;
        // 照らしている間に登録が変わっていれば、新しいページはまだ見ていないので、印を付けない。
        await db
          .update(games)
          .set({ sitesCheckedAt: new Date() })
          .where(
            and(
              eq(games.id, id),
              checkedAt ? eq(games.sitesCheckedAt, checkedAt) : isNull(games.sitesCheckedAt),
            ),
          );
      }
      if (left > 0) await tellUnchecked(left);
    },
  };
}

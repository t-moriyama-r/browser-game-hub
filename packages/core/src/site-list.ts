import { isDeepStrictEqual } from 'node:util';
import { and, eq, gte, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import type { SiteThreat } from '@game-api/checks';
import {
  schema,
  type Database,
  type ListedSite,
  type OperatorAlert,
  type Transaction,
} from '@game-api/db';
import { record } from './audit.ts';
import type { CoreContext, StepOptions } from './context.ts';
import { sendAsked } from './errands.ts';
import { ServiceError, notFound } from './errors.ts';
import { stopSales, tellSales } from './sellers.ts';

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

/** ゲームに残っている、前に照らした結果。 */
export type LastLook = Pick<typeof games.$inferSelect, 'sitesCheckedAt' | 'listedSite'>;

/** urls は、照らしたページ。listed は、載っていたもの。isComplete は、すべてを照らせたか。 */
export interface Looked {
  urls: string[];
  listed: ListedSite[];
  isComplete: boolean;
}

export const listedReason = ({ url, threat }: ListedSite): string =>
  `登録されたページが、危険なサイトの一覧に載っています（${THREATS[threat]}）: ${url}`;

/** ページを一覧と照らす。 */
export async function lookUp(
  { siteList }: Pick<CoreContext, 'siteList'>,
  urls: string[],
): Promise<Looked> {
  if (!siteList) return { urls, listed: [], isComplete: true };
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
    [...new Set(urls)].map(async (url) => {
      // 大文字で書いた住所も、同じページとして照らす。
      const { href, protocol } = new URL(url);
      // 手元で試すページ(http)は、外の一覧には載らない。
      return { url, threat: protocol === 'https:' ? await find(href) : null };
    }),
  );
  const listed = found.flatMap(({ url, threat }) => (threat ? [{ url, threat }] : []));
  return { urls, listed, isComplete: found.every((row) => row.threat !== undefined) };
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

/** 照らす前に読んだ結果が、そのまま残っているか。 */
const isUntouched = (now: LastLook, before: LastLook): boolean =>
  now.sitesCheckedAt?.getTime() === before.sitesCheckedAt?.getTime() &&
  isDeepStrictEqual(now.listedSite, before.listedSite);

/**
 * 照らした結果をゲームに残す。載っていれば印を付け、販売も止める。販売がもう止まっていても、印は付ける。
 * 載っていなければ印を消す。照らせなかったページや、照らしている間に登録されたページがあるか、
 * その間にほかの処理が結果を残していれば、印を消さず、次の回にすぐ照らす。
 * 印を付けたときに1回だけ、開発者に知らせ、運営への知らせを返す。
 */
export async function markListed(
  tx: Transaction,
  gameId: string,
  { urls, listed, isComplete }: Looked,
  before: LastLook,
): Promise<OperatorAlert | null> {
  // サイトの登録を変える処理と、順番に動かす。
  const [game] = await tx.select().from(games).where(eq(games.id, gameId)).for('no key update');
  if (!game) return null;
  const pages = await pagesOf(tx, gameId);
  const found = listed.find(({ url }) => pages.includes(url));
  const isDone =
    isComplete && isUntouched(game, before) && pages.every((url) => urls.includes(url));
  await tx
    .update(games)
    .set({
      listedSite: found ?? (isDone ? null : game.listedSite),
      sitesCheckedAt: isDone ? new Date() : null,
    })
    .where(eq(games.id, gameId));
  if (!found) return null;
  const reason = listedReason(found);
  if (await stopSales(tx, gameId, { by: 'unsafe_site', reason, actor: 'system' }))
    return { kind: 'sales_stopped', gameId, reason };
  if (game.listedSite) return null;
  await record(tx, {
    ...{ actor: 'system', action: 'game.site_listed', developerId: game.developerId, gameId },
    detail: { reason },
  });
  await tellSales(tx, gameId, (gameName) => ({ kind: 'site_listed', gameName, url: found.url }));
  return { kind: 'site_listed', gameId, reason };
}

/** 販売を再開してよいか。まだ載っているか、照らせなければ断る。照らしたページと、照らす前の結果を返す。 */
export async function requireUnlisted(
  context: CoreContext,
  gameId: string,
): Promise<{ pages: string[]; last: LastLook }> {
  const [last] = await context.db
    .select({ sitesCheckedAt: games.sitesCheckedAt, listedSite: games.listedSite })
    .from(games)
    .where(eq(games.id, gameId));
  if (!last) throw notFound('ゲーム');
  const pages = await pagesOf(context.db, gameId);
  const {
    listed: [first],
    isComplete,
  } = await lookUp(context, pages);
  if (first) {
    throw new ServiceError('conflict', {
      ja: `${first.url} が、危険なサイトの一覧に載っています（${THREATS[first.threat]}）。一覧から外れるか、開発者がこのページの登録を外すと、再開できます`,
      en: `${first.url} is on the list of unsafe sites. Sales can resume once it is off the list or the developer removes it`,
    });
  }
  if (!isComplete) {
    throw new ServiceError('conflict', {
      ja: '危険なサイトの一覧と照合できませんでした。しばらくしてから、もう一度お試しください',
      en: 'Could not check the list of unsafe sites. Please try again later',
    });
  }
  return { pages, last };
}

/** 照らしている間に、登録が替わったか、ほかの処理が照らし終えていれば断る。ゲームの行を押さえてから呼ぶ。 */
export async function requireSameSites(
  tx: Transaction,
  gameId: string,
  looked: Awaited<ReturnType<typeof requireUnlisted>>,
): Promise<void> {
  const [game] = await tx.select().from(games).where(eq(games.id, gameId)).for('no key update');
  const pages = await pagesOf(tx, gameId);
  const isSame = game && isUntouched(game, looked.last);
  if (isSame && pages.every((url) => looked.pages.includes(url))) return;
  throw new ServiceError('conflict', {
    ja: '確認している間に、登録されたサイトか、照合の結果が変わりました。もう一度お試しください',
    en: 'The registered sites or their check results changed. Please try again',
  });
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

  /** 照らせない間の知らせは、1日に1回だけにする。前に知らせたかは、メールの控えで分かる。 */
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
     * ゲームのページを、危険なサイトの一覧と照らす。販売や公開が止まっているゲームも見る。
     * 載っていれば販売を止め、買った人を案内しないようにして、運営と開発者に知らせる。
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
        .select({
          id: games.id,
          last: { sitesCheckedAt: games.sitesCheckedAt, listedSite: games.listedSite },
          isSelling: sql<boolean>`${games.status} = 'active' and ${games.salesStoppedAt} is null`,
        })
        .from(games)
        .where(
          and(
            inArray(games.id, verified),
            or(
              isNull(games.sitesCheckedAt),
              lte(games.sitesCheckedAt, new Date(Date.now() - restMs)),
            ),
          ),
        )
        // いつも照らせないページがあっても、後ろのゲームが見られないままにならないよう、毎回並びを変える。
        .orderBy(sql`random()`);
      // 販売が止まっているゲームは、照らせなくても、運営にすることがないので数えない。
      let [left, missed] = [rows.filter(({ isSelling }) => isSelling).length, 0];
      for (const { id, last, isSelling } of rows) {
        if (signal?.aborted) return;
        if (missed === GIVE_UP) break;
        onStep?.();
        const looked = await lookUp(context, await pagesOf(db, id));
        const alert = await db.transaction(async (tx) => {
          const made = await markListed(tx, id, looked, last);
          if (made) await postAlert(made, tx);
          return made;
        });
        if (alert) await alsoTell(alert);
        await sendAsked();
        missed = looked.isComplete ? 0 : missed + 1;
        if (looked.isComplete && isSelling) left -= 1;
      }
      if (left > 0) await tellUnchecked(left);
    },
  };
}

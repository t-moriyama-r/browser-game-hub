import { and, eq, gt, inArray, lt, lte, sql } from 'drizzle-orm';
import type { Database, Transaction } from './index.ts';
import { codeMails, rateLimits, verifications } from './schema.ts';

export interface Limit {
  max: number;
  seconds: number;
}

/**
 * 回数を cost だけ使う。上限を超えていたら false。
 * 複数のサーバーで動いても同じ数え方になるように、データベースの1文で数える。
 */
export async function takeLimit(
  db: Database | Transaction,
  key: string,
  { max, seconds }: Limit,
  cost = 1,
): Promise<boolean> {
  const now = new Date();
  const resetAt = new Date(now.getTime() + seconds * 1000);
  const expired = sql`${rateLimits.resetAt} <= ${now.toISOString()}::timestamptz`;
  const [row] = await db
    .insert(rateLimits)
    .values({ key, count: cost, resetAt })
    .onConflictDoUpdate({
      target: rateLimits.key,
      set: {
        count: sql`case when ${expired} then ${cost}::int else ${rateLimits.count} + ${cost}::int end`,
        resetAt: sql`case when ${expired} then ${resetAt.toISOString()}::timestamptz else ${rateLimits.resetAt} end`,
      },
    })
    .returning({ count: rateLimits.count });
  return row !== undefined && row.count <= max;
}

/** 期限が過ぎた確認コードの控えを消す。入れたアドレスが入っているので、残さない。使っている途中の行は、待たずに次の回に回す。 */
export async function deleteExpiredCodes(db: Database): Promise<void> {
  const expired = db
    .select({ id: verifications.id })
    .from(verifications)
    .where(lte(verifications.expiresAt, new Date()))
    .for('update', { skipLocked: true });
  await db.delete(verifications).where(inArray(verifications.id, expired));
}

/** 期限が過ぎた数え上げを消す。残っていても数え方は変わらないので、ときどき呼べばよい。 */
export async function deleteExpiredLimits(db: Database): Promise<void> {
  // 数えている途中の行を待つと、いくつかの行を続けて数える処理と待ち合う。
  const expired = db
    .select({ key: rateLimits.key })
    .from(rateLimits)
    .where(lte(rateLimits.resetAt, new Date()))
    .for('update', { skipLocked: true });
  await db.delete(rateLimits).where(inArray(rateLimits.key, expired));
  await db.delete(codeMails).where(lte(codeMails.hour, countedSince()));
}

const HOUR_MS = 60 * 60_000;
/** この時刻より後に始まった1時間の行を足す。24時間前にかかる1時間も入れるので、少し多めに数える。 */
const countedSince = () => new Date(Date.now() - 25 * HOUR_MS);

export interface MailShare {
  perHour: number;
  perDay: number;
}

/** 確認コードのメールを、あと1通送れるか。数えはしない。 */
export async function hasMailRoom(db: Database, { perHour, perDay }: MailShare): Promise<boolean> {
  const rows = await db.select().from(codeMails).where(gt(codeMails.hour, countedSince()));
  const now = thisHour().getTime();
  const inHour = rows.find(({ hour }) => hour.getTime() === now)?.count ?? 0;
  return inHour < perHour && rows.reduce((sum, { count }) => sum + count, 0) < perDay;
}

/** 1通分を数える。送れなければ null。いまの1時間の行を押さえてから足すので、同時に頼まれても超えない。 */
export async function takeMail(
  db: Database,
  { perHour, perDay }: MailShare,
): Promise<{ inHour: number; inDay: number } | null> {
  const hour = thisHour();
  await db.insert(codeMails).values({ hour, count: 0 }).onConflictDoNothing();
  const others = sql`(
    select coalesce(sum(o.count), 0)::int from ${codeMails} o
    where o.hour > ${countedSince().toISOString()}::timestamptz and o.hour <> ${hour.toISOString()}::timestamptz
  )`;
  const [row] = await db
    .update(codeMails)
    .set({ count: sql`${codeMails.count} + 1` })
    .where(
      and(
        eq(codeMails.hour, hour),
        lt(codeMails.count, perHour),
        sql`${codeMails.count} + ${others} < ${perDay}`,
      ),
    )
    .returning({ inHour: codeMails.count, others: sql<number>`${others}` });
  return row ? { inHour: row.inHour, inDay: row.inHour + row.others } : null;
}

const thisHour = () => new Date(Math.floor(Date.now() / HOUR_MS) * HOUR_MS);

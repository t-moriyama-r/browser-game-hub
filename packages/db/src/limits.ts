import { lte, sql, inArray } from 'drizzle-orm';
import type { Database, Transaction } from './index.ts';
import { rateLimits, verifications } from './schema.ts';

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
}

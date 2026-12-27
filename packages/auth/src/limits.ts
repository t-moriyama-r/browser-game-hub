import { sql } from 'drizzle-orm';
import { schema, type Database } from '@game-api/db';

const { authLimits } = schema;

export interface Limit {
  max: number;
  seconds: number;
}

/**
 * 回数を1つ使う。上限を超えていたら false。
 * 複数のサーバーで動いても同じ数え方になるように、データベースの1文で数える。
 */
export async function takeLimit(
  db: Database,
  key: string,
  { max, seconds }: Limit,
): Promise<boolean> {
  const now = new Date();
  const resetAt = new Date(now.getTime() + seconds * 1000);
  const expired = sql`${authLimits.resetAt} <= ${now.toISOString()}::timestamptz`;
  const [row] = await db
    .insert(authLimits)
    .values({ key, count: 1, resetAt })
    .onConflictDoUpdate({
      target: authLimits.key,
      set: {
        count: sql`case when ${expired} then 1 else ${authLimits.count} + 1 end`,
        resetAt: sql`case when ${expired} then ${resetAt.toISOString()}::timestamptz else ${authLimits.resetAt} end`,
      },
    })
    .returning({ count: authLimits.count });
  return row !== undefined && row.count <= max;
}

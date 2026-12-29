import { asc, inArray, lt, max, not } from 'drizzle-orm';
import { schema, type Database } from '@game-api/db';
import type { StepOptions } from './context.ts';

const { entitlementChanges } = schema;

/**
 * 持ち物が変わった印を置く、データベースの外の差し替え口。
 * 確かめ直しのほとんどは、ここを見るだけで済み、データベースを起こさない。
 */
export interface ChangeMarks {
  /** それぞれの、変わった時刻を残す。前に残した時刻のほうが新しければ、そのままにする。 */
  put(changes: ReadonlyMap<string, Date>): Promise<void>;
  /** この中で、最後に変わった時刻。どれにも印がなければ null。 */
  latest(subjects: string[]): Promise<Date | null>;
}

const AT_ONCE = 500;
/** 証明の期限より長く残す。 */
const KEEP_MS = 400 * 24 * 60 * 60 * 1000;

/** 外に置き場所がないとき。もとの印を、そのまま見る。 */
export const databaseMarks = (db: Database): Pick<ChangeMarks, 'latest'> => ({
  async latest(subjects) {
    const [row] = await db
      .select({ at: max(entitlementChanges.at) })
      .from(entitlementChanges)
      .where(inArray(entitlementChanges.subject, subjects));
    return row?.at ?? null;
  },
});

/** まだ写していない印を外に写し、古いものを片付ける。途中で止まっても、次に写す。 */
export async function copyMarks(
  db: Database,
  marks: ChangeMarks | null,
  { signal, onStep }: StepOptions = {},
): Promise<void> {
  await db
    .delete(entitlementChanges)
    .where(lt(entitlementChanges.at, new Date(Date.now() - KEEP_MS)));
  while (marks && !signal?.aborted) {
    const rows = await db
      .select()
      .from(entitlementChanges)
      .where(not(entitlementChanges.copied))
      .orderBy(asc(entitlementChanges.id))
      .limit(AT_ONCE);
    if (rows.length === 0) return;
    const changes = new Map<string, Date>();
    for (const { subject, at } of rows) {
      const known = changes.get(subject);
      if (!known || known < at) changes.set(subject, at);
    }
    await marks.put(changes);
    await db
      .update(entitlementChanges)
      .set({ copied: true })
      .where(
        inArray(
          entitlementChanges.id,
          rows.map(({ id }) => id),
        ),
      );
    onStep?.();
  }
}

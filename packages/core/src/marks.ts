import { asc, desc, inArray, lt, not } from 'drizzle-orm';
import { schema, type Database } from '@game-api/db';
import type { StepOptions } from './context.ts';

const { entitlementChanges } = schema;

/**
 * 持ち物が変わった印を置く、データベースの外の差し替え口。
 * 確かめ直しのほとんどは、ここを見るだけで済み、データベースを起こさない。
 */
export interface ChangeMarks {
  /** それぞれの、最後の印を残す。前に残した印のほうが新しければ、そのままにする。 */
  put(marks: Mark[]): Promise<void>;
  /** この中で、印のあるもの。1つのものに1件だけ、最後の印を返す。 */
  latest(subjects: string[]): Promise<Mark[]>;
}

export interface Mark {
  /** 遊ぶ人の番号、ゲームの番号、siteMark のどれか。 */
  subject: string;
  at: Date;
  /** ゲームの公開か、サイトの登録が止まっている。 */
  stopped: boolean;
}

/** 1つのゲームを開ける、1つのサイト。 */
export const siteMark = (gameId: string, origin: string) => `${gameId} ${origin}`;

const AT_ONCE = 500;
/** 証明の期限より長く残す。先に消すと、止めたものの証明が延びてしまう。 */
const KEEP_MS = 400 * 24 * 60 * 60 * 1000;

/** 外に置き場所がないとき。もとの印を、そのまま見る。 */
export const databaseMarks = (db: Database): Pick<ChangeMarks, 'latest'> => ({
  latest: (subjects) =>
    db
      .selectDistinctOn([entitlementChanges.subject], {
        ...{ subject: entitlementChanges.subject, at: entitlementChanges.at },
        stopped: entitlementChanges.stopped,
      })
      .from(entitlementChanges)
      .where(inArray(entitlementChanges.subject, subjects))
      .orderBy(entitlementChanges.subject, desc(entitlementChanges.id)),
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
    const last = new Map(
      rows.map(({ subject, at, stopped }) => [subject, { subject, at, stopped }]),
    );
    await marks.put([...last.values()]);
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

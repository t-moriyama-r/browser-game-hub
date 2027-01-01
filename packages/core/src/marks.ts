import { asc, desc, eq, inArray, lt, not, sql } from 'drizzle-orm';
import { schema, type Database, type Transaction } from '@game-api/db';
import type { StepOptions } from './context.ts';
import { askFor } from './errands.ts';
import { notFound } from './errors.ts';

const { entitlementChanges, games } = schema;

/**
 * 持ち物が変わった印を置く、データベースの外の差し替え口。
 * 再確認のほとんどは、ここを見るだけで済み、データベースを起こさない。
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
  /** ゲームの印なら、攻撃力などの性能の番号。 */
  data?: number;
}

/** 1つのゲームを開ける、1つのサイト。 */
export const siteMark = (gameId: string, origin: string) => `${gameId} ${origin}`;

/** このゲームで買ったすべての人に、次の再確認で、証明と品の鍵を受け取り直してもらう。 */
export async function markGame(tx: Transaction, gameId: string): Promise<void> {
  // 同時に止めたり再開したりする操作と、順番に印を付ける。
  const [game] = await tx
    .select({ status: games.status, data: games.itemDataVersion })
    .from(games)
    .where(eq(games.id, gameId))
    .for('no key update');
  if (!game) throw notFound('ゲーム');
  const stopped = game.status !== 'active';
  await tx
    .insert(entitlementChanges)
    .values({ subject: gameId, at: sql`clock_timestamp()`, stopped, data: game.data });
  askFor('marks');
}

const AT_ONCE = 500;
/** 証明の期限より長く残す。先に消すと、止めたものの証明が延びてしまう。 */
const KEEP_MS = 400 * 24 * 60 * 60 * 1000;

const markOf = (row: typeof entitlementChanges.$inferSelect): Mark => {
  const { subject, at, stopped, data } = row;
  return { subject, at, stopped, ...(data !== null && { data }) };
};

/** 外に置き場所がないとき。もとの印を、そのまま見る。 */
export const databaseMarks = (db: Database): Pick<ChangeMarks, 'latest'> => ({
  latest: async (subjects) => {
    const rows = await db
      .selectDistinctOn([entitlementChanges.subject])
      .from(entitlementChanges)
      .where(inArray(entitlementChanges.subject, subjects))
      .orderBy(entitlementChanges.subject, desc(entitlementChanges.id));
    return rows.map(markOf);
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
    const last = new Map(rows.map((row) => [row.subject, markOf(row)]));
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

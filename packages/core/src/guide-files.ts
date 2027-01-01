import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, isNull, notInArray, or, sql } from 'drizzle-orm';
import { schema } from '@game-api/db';
import type { CoreContext, StepOptions } from './context.ts';
import { askFor } from './errands.ts';
import { RETIRED, type guideService } from './guides.ts';

const { guideAddresses, guideChanges } = schema;
type Address = typeof guideAddresses.$inferSelect;

/**
 * AI に渡す説明と、お試しの商品の一覧を置く、データベースの外の差し替え口。
 * 開かれても、データベースを起こさない。ここにない名前で開かれたときは、サーバーが答える。
 */
export interface GuideFiles {
  /** 同じ名前のものがあれば、置き換える。 */
  put(name: string, text: string): Promise<void>;
  /** なくても、つまずかない。 */
  remove(name: string): Promise<void>;
}

/** 置く名前。開く住所の /ai/ から後ろと同じにする。 */
const nameOf = ({ kind, token }: Address) =>
  kind === 'guide' ? `${token}.txt` : `t/${token}.json`;

/** 何も置いていないことの目印。 */
const NOTHING = 'nothing';
/** 作った日時だけが違うものは、置き直さない。 */
const SAME_TIME = new Date(0);
const GUIDE_LOCK = 7_307;
const GAMES_AT_ONCE = 100;

/** names の仕事が済んだら、説明を書き直すように頼む。どのゲームの分かは、データベースのトリガーが残している。 */
export const thenGuides = <T extends object>(entries: T, names: (keyof T & string)[]): T => ({
  ...entries,
  ...Object.fromEntries(
    names.map((name) => [
      name,
      async (...given: unknown[]) => {
        try {
          return await (entries[name] as (...g: unknown[]) => unknown)(...given);
        } finally {
          askFor('guides');
        }
      },
    ]),
  ),
});

/** 変わった分の説明を、外の置き場所に書き直す。 */
export function guideFileService(
  { db, guideFiles }: CoreContext,
  {
    guideOf,
    readTrial,
  }: Pick<ReturnType<typeof guideService>, 'readTrial'> & {
    guideOf: (token: string) => Promise<((madeAt: Date) => string) | null>;
  },
) {
  async function contentOf({ kind, token, retiredAt }: Address) {
    if (kind === 'guide') return retiredAt ? () => RETIRED : guideOf(token);
    const trial = retiredAt ? null : await readTrial(token);
    return trial && (() => JSON.stringify(trial));
  }

  async function writeGame(
    gameId: string,
    { files, revision }: NonNullable<CoreContext['guideFiles']>,
  ): Promise<void> {
    await db.transaction(async (tx) => {
      // 同じゲームの分を2つで同時に書くと、先に読んだ古いものが、あとから置かれることがある。
      await tx.execute(sql`select pg_advisory_xact_lock(${GUIDE_LOCK}, hashtext(${gameId}))`);
      // 読む前に見えていた頼みだけを消す。読んでいる間に足された分は、もう一度書く。
      const asked = await tx.query.guideChanges.findMany({
        where: eq(guideChanges.gameId, gameId),
      });
      const addresses = await tx
        .select()
        .from(guideAddresses)
        .where(
          and(eq(guideAddresses.gameId, gameId), inArray(guideAddresses.kind, ['guide', 'trial'])),
        );
      // 説明を作る途中で、足りない合い鍵を別の取引が作ることがある。行を書き換えるのは、全部を作り終えてからにする。
      const made = await Promise.all(addresses.map(contentOf));
      for (const [i, address] of addresses.entries()) {
        const content = made[i] ?? null;
        const written = content
          ? createHash('sha256').update(content(SAME_TIME)).digest('base64url')
          : NOTHING;
        if (written !== address.written) {
          if (content) await files.put(nameOf(address), content(new Date()));
          else await files.remove(nameOf(address));
        }
        await tx
          .update(guideAddresses)
          .set({ written, revision })
          .where(eq(guideAddresses.token, address.token));
      }
      if (asked.length > 0) {
        await tx.delete(guideChanges).where(
          inArray(
            guideChanges.id,
            asked.map(({ id }) => id),
          ),
        );
      }
    });
  }

  return {
    /** 頼まれた分と、前のプログラムが書いた分を、すべて書き直す。1つがつまずいても、残りは書く。 */
    async writeGuides({ signal, onStep }: StepOptions = {}): Promise<void> {
      if (!guideFiles) {
        // 置き場所がなければ、開かれるたびにサーバーが作る。頼みをためない。
        await db.delete(guideChanges);
        return;
      }
      const errors: unknown[] = [];
      const failed: string[] = [];
      while (!signal?.aborted) {
        const games = await nextGames(failed);
        if (games.length === 0) break;
        for (const gameId of games) {
          if (signal?.aborted) break;
          try {
            await writeGame(gameId, guideFiles);
          } catch (error) {
            errors.push(error);
            failed.push(gameId);
          }
          onStep?.();
        }
      }
      if (errors.length > 0) throw new AggregateError(errors, '書き直せない説明があります');
    },
  };

  async function nextGames(failed: string[]): Promise<string[]> {
    const except = <T extends typeof guideChanges.gameId | typeof guideAddresses.gameId>(id: T) =>
      failed.length > 0 ? notInArray(id, failed) : undefined;
    const changed = await db
      .selectDistinct({ gameId: guideChanges.gameId })
      .from(guideChanges)
      .where(except(guideChanges.gameId))
      .limit(GAMES_AT_ONCE);
    if (changed.length > 0) return changed.map(({ gameId }) => gameId);
    const old = await db
      .select({ gameId: guideAddresses.gameId })
      .from(guideAddresses)
      .where(
        and(
          ...[eq(guideAddresses.kind, 'guide'), isNull(guideAddresses.retiredAt)],
          or(
            isNull(guideAddresses.revision),
            sql`${guideAddresses.revision} <> ${guideFiles?.revision ?? ''}`,
          ),
          except(guideAddresses.gameId),
        ),
      )
      .orderBy(asc(guideAddresses.gameId))
      .limit(GAMES_AT_ONCE);
    return old.map(({ gameId }) => gameId);
  }
}

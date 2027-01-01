import { createHmac } from 'node:crypto';
import { and, asc, eq, gt, inArray, isNull, ne, notInArray, or, sql } from 'drizzle-orm';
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

/** 使えなくしたものを、片付け終えた目印。 */
const ENDED = 'ended';
const GUIDE_LOCK = 7_307;
const GAMES_AT_ONCE = 100;
const AGAIN_MS = 60_000;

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
  context: CoreContext,
  { readGuide, readTrial }: Pick<ReturnType<typeof guideService>, 'readGuide' | 'readTrial'>,
) {
  const { db, guideFiles } = context;
  /** 説明の中身は、プログラムのほかに、サービスの設定でも変わる。どれが変わっても、全部を書き直す。 */
  const revision = createHmac('sha256', context.itemSecret)
    .update(
      JSON.stringify([
        ...[guideFiles?.revision, context.issuer, context.providers[0].minimumAmount],
      ]),
    )
    .digest('base64url');

  async function contentOf({ kind, token, retiredAt }: Address): Promise<string | null> {
    if (kind === 'guide') return retiredAt ? RETIRED : readGuide(token);
    const trial = retiredAt ? null : await readTrial(token);
    return trial && JSON.stringify(trial);
  }

  /** ほかの仕事が書いている間なら、何もせずに false を返す。 */
  const writeGame = (gameId: string, files: GuideFiles): Promise<boolean> =>
    db.transaction(async (tx) => {
      // 同じゲームの分を2つで同時に書くと、先に読んだ古いものが、あとから置かれることがある。
      // 先に書いているほうは、頼みがなくなるまで続けるので、待たずに任せる。
      const { rows } = await tx.execute<{ locked: boolean }>(
        sql`select pg_try_advisory_xact_lock(${GUIDE_LOCK}, hashtext(${gameId})) as locked`,
      );
      if (!rows[0]?.locked) return false;
      // 読む前に見えていた頼みだけを消す。読んでいる間に足された分は、もう一度書く。
      const asked = await tx.query.guideChanges.findMany({
        where: eq(guideChanges.gameId, gameId),
      });
      const addresses = await tx
        .select()
        .from(guideAddresses)
        .where(
          and(
            ...[
              eq(guideAddresses.gameId, gameId),
              inArray(guideAddresses.kind, ['guide', 'trial']),
            ],
            or(isNull(guideAddresses.revision), ne(guideAddresses.revision, ENDED)),
          ),
        );
      // 置き終えるまで、行を書き換えない。足りない合い鍵を別の取引が作ることも、作り直しを待たせることもある。
      // 前と同じでも置く。つまずいたあとでは、何が置いてあるかが分からない。
      for (const address of addresses) {
        const content = await contentOf(address);
        if (content === null) await files.remove(nameOf(address));
        else await files.put(nameOf(address), content);
      }
      const tokens = (ended: boolean) =>
        addresses.filter(({ retiredAt }) => (retiredAt !== null) === ended).map((a) => a.token);
      for (const [ended, mark] of [
        [false, revision],
        [true, ENDED],
      ] as const) {
        await tx
          .update(guideAddresses)
          .set({ revision: mark })
          .where(inArray(guideAddresses.token, tokens(ended)));
      }
      await tx.delete(guideChanges).where(
        inArray(
          guideChanges.id,
          asked.map(({ id }) => id),
        ),
      );
      return true;
    });

  /** 1つずつ動かす。取引と、中身を読む分とで、接続を2本から使う。重なると、使い切って止まる。 */
  let turn: Promise<unknown> = Promise.resolve();

  return {
    /** 頼まれた分と、前のプログラムが書いた分を、すべて書き直す。1つがつまずいても、残りは書く。 */
    writeGuides(step: StepOptions = {}): Promise<void> {
      const mine = turn.then(() => writeAll(step));
      turn = mine.catch(() => undefined);
      return mine;
    },
  };

  async function writeAll({ signal, onStep }: StepOptions): Promise<void> {
    if (!guideFiles) {
      // 置き場所がなければ、開かれるたびにサーバーが作る。頼みをためない。
      await db.delete(guideChanges);
      return;
    }
    const { files } = guideFiles;
    const errors: unknown[] = [];
    /** この仕事では、もう書かないゲーム。 */
    const left: string[] = [];
    const write = async (games: string[]) => {
      for (const gameId of games) {
        if (signal?.aborted) return;
        if (left.includes(gameId)) continue;
        try {
          if (!(await writeGame(gameId, files))) {
            left.push(gameId);
            // 書いている相手が途中で落ちていても、あとで必ず見直す。
            askFor('guides', new Date(Date.now() + AGAIN_MS));
          }
        } catch (error) {
          errors.push(error);
          left.push(gameId);
          // 取引が切れると、置いたものがほかの仕事の新しいものと入れ替わっていることがある。
          await db
            .insert(guideChanges)
            .values({ gameId })
            .catch((lost: unknown) => errors.push(lost));
        }
        onStep?.();
      }
    };
    const writeChanged = async () => {
      for (;;) {
        const games = signal?.aborted ? [] : await changedGames(left);
        if (games.length === 0) return;
        await write(games);
      }
    };
    await writeChanged();
    // 新旧のプログラムが一緒に動く間に、互いに書き直し続けないように、1回の仕事では1度だけ見る。
    for (let after: string | null = null; !signal?.aborted;) {
      const games = await oldGames(after);
      if (games.length === 0) break;
      await write(games);
      after = games.at(-1) ?? null;
    }
    await writeChanged();
    if (errors.length > 0) throw new AggregateError(errors, '書き直せない説明があります');
  }

  async function changedGames(left: string[]): Promise<string[]> {
    const rows = await db
      .selectDistinct({ gameId: guideChanges.gameId })
      .from(guideChanges)
      .where(left.length > 0 ? notInArray(guideChanges.gameId, left) : undefined)
      .limit(GAMES_AT_ONCE);
    return rows.map(({ gameId }) => gameId);
  }

  /** ほかの版が書いたものが残るゲームを、番号の順に見ていく。 */
  async function oldGames(after: string | null): Promise<string[]> {
    const rows = await db
      .select({ gameId: guideAddresses.gameId })
      .from(guideAddresses)
      .where(
        and(
          ...[eq(guideAddresses.kind, 'guide'), isNull(guideAddresses.retiredAt)],
          or(isNull(guideAddresses.revision), ne(guideAddresses.revision, revision)),
          after === null ? undefined : gt(guideAddresses.gameId, after),
        ),
      )
      .orderBy(asc(guideAddresses.gameId))
      .limit(GAMES_AT_ONCE);
    return rows.map(({ gameId }) => gameId);
  }
}

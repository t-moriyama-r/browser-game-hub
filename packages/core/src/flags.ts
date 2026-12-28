import { and, asc, eq, isNull } from 'drizzle-orm';
import type { FlagAnswer, FlagInput, TodoView } from '@game-api/contracts';
import { schema, type Database, type OperatorAlert, type Transaction } from '@game-api/db';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import type { CoreContext } from './context.ts';
import { notFound } from './errors.ts';
import { requireFlagLimit } from './limits.ts';
import { stopSales } from './sellers.ts';

const { gameFlags, games, products } = schema;

/** 1つのゲームについて、画面に出す通報の数。残りは人数だけを出す。 */
const MAX_NOTES = 5;

/**
 * 危ない品やページの通報。買う前の人からも受ける。
 * 通報だけでは何も止めない。人数でも止めないので、大勢で押して人のゲームを止めることはできない。
 */
export function flagService(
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
  return {
    /** 同じ人の、同じゲームへの通報は1件にまとめ、あとから書いたほうを残す。 */
    async flagGame(
      userId: string,
      gameId: string,
      { reason, comment, product }: FlagInput,
    ): Promise<void> {
      await requireFlagLimit(context, userId);
      const alert: OperatorAlert = { kind: 'game_flagged', gameId, reason };
      const isFirst = await db.transaction(async (tx) => {
        // 同時に届いた通報が、どちらも「最初の1件」にならないようにする。
        const [game] = await tx
          .select()
          .from(games)
          .where(eq(games.id, gameId))
          .for('no key update');
        if (!game) throw notFound('ゲーム');
        const open = await tx.$count(gameFlags, openOf(gameId));
        const item = product
          ? await tx.query.products.findFirst({
              where: and(eq(products.gameId, gameId), eq(products.key, product)),
            })
          : null;
        const content = { reason, comment, productId: item?.id ?? null };
        await tx
          .insert(gameFlags)
          .values({ gameId, userId, ...content })
          .onConflictDoUpdate({
            target: [gameFlags.gameId, gameFlags.userId],
            targetWhere: isNull(gameFlags.settledAt),
            set: content,
          });
        // 片付けるまでの間は、1通だけ知らせる。
        if (open > 0) return false;
        await postAlert(alert, tx);
        return true;
      });
      if (isFirst) await alsoTell(alert);
    },

    /** 通報への運営の答え。stop は販売を止める、fine は問題なし。どちらも、いま届いている分を片付ける。 */
    async settleFlags(gameId: string, answer: FlagAnswer, by: OperatorAction): Promise<void> {
      await db.transaction(async (tx) => {
        const actor = operatorActor(by);
        if (answer === 'stop') {
          await stopSales(tx, gameId, { by: 'operator', reason: by.reason, actor });
        }
        const settled = await tx
          .update(gameFlags)
          .set({ settledAt: new Date() })
          .where(openOf(gameId))
          .returning();
        if (settled.length === 0) throw notFound('通報');
        const game = await tx.query.games.findFirst({ where: eq(games.id, gameId) });
        await record(tx, {
          ...{ actor, action: 'game.flags_settled', gameId, developerId: game?.developerId },
          detail: { reason: by.reason, answer, count: settled.length },
        });
      });
    },
  };
}

const openOf = (gameId: string) => and(eq(gameFlags.gameId, gameId), isNull(gameFlags.settledAt));

/** 片付いていない通報を、ゲームごとにまとめる。 */
export async function listFlags(
  db: Database,
  siteUrlOf: (gameId: string) => Promise<string | null>,
): Promise<TodoView[]> {
  const rows = await db
    .select({ flag: gameFlags, game: games, productKey: products.key })
    .from(gameFlags)
    .innerJoin(games, eq(games.id, gameFlags.gameId))
    .leftJoin(products, eq(products.id, gameFlags.productId))
    .where(isNull(gameFlags.settledAt))
    .orderBy(asc(gameFlags.createdAt), asc(gameFlags.id));
  const groups = [...Map.groupBy(rows, ({ game }) => game.id).values()];
  return Promise.all(
    groups.flatMap(([first, ...rest]) => {
      if (!first) return [];
      const { game, flag } = first;
      return (async () => ({
        ...{ kind: 'flag' as const, id: game.id, gameName: game.name },
        people: rest.length + 1,
        selling: game.salesStoppedAt === null,
        siteUrl: await siteUrlOf(game.id),
        notes: [first, ...rest]
          .slice(-MAX_NOTES)
          .reverse()
          .map(({ flag: { reason, comment }, productKey }) => ({
            ...{ reason, comment, product: productKey },
          })),
        at: flag.createdAt.toISOString(),
      }))();
    }),
  );
}

import { and, asc, eq, isNull, lte, max } from 'drizzle-orm';
import type { FlagAnswer, FlagInput, TodoView } from '@game-api/contracts';
import { schema, type Database, type OperatorAlert, type Transaction } from '@game-api/db';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import type { CoreContext } from './context.ts';
import { ServiceError, notFound } from './errors.ts';
import { requireFlagLimit } from './limits.ts';
import { stopSales } from './sellers.ts';

const { gameFlags, games, products } = schema;

/** 1つのゲームの、わけごとに画面に送る通報の数。人数は、いつも全部を数える。 */
const MAX_NOTES = 20;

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
      { ip }: { ip?: string | null } = {},
    ): Promise<void> {
      await requireFlagLimit(context, { userId, ip });
      const alert: OperatorAlert = { kind: 'game_flagged', gameId, reason };
      const isFirst = await db.transaction(async (tx) => {
        await lockGame(tx, gameId);
        const same = await tx.$count(gameFlags, and(openOf(gameId), eq(gameFlags.reason, reason)));
        const item = product
          ? await tx.query.products.findFirst({
              where: and(eq(products.gameId, gameId), eq(products.key, product)),
            })
          : null;
        // サーバーの時計がずれていても、前に届いた分より必ず新しくする。運営が見た分と取り違えないように。
        const [last] = await tx
          .select({ at: max(gameFlags.updatedAt) })
          .from(gameFlags)
          .where(eq(gameFlags.gameId, gameId));
        const updatedAt = new Date(Math.max(Date.now(), (last?.at?.getTime() ?? 0) + 1));
        const content = { reason, comment, productId: item?.id ?? null, updatedAt };
        await tx
          .insert(gameFlags)
          .values({ gameId, userId, ...content })
          .onConflictDoUpdate({
            target: [gameFlags.gameId, gameFlags.userId],
            targetWhere: isNull(gameFlags.settledAt),
            set: content,
          });
        // 片付けるまでの間は、わけごとに1通だけ知らせる。軽いわけの通報で、重いわけの知らせを止められないようにする。
        if (same > 0) return false;
        await postAlert(alert, tx);
        return true;
      });
      if (isFirst) await alsoTell(alert);
    },

    /**
     * 通報への運営の答え。stop は販売を止める、fine は問題なし。
     * 片付けるのは、画面で見せた until までの分だけ。見たあとに届いた分と、書き直された分は残す。
     */
    async settleFlags(
      gameId: string,
      { answer, until }: { answer: FlagAnswer; until: Date },
      by: OperatorAction,
    ): Promise<void> {
      const left = await db.transaction(async (tx) => {
        await lockGame(tx, gameId);
        const actor = operatorActor(by);
        if (answer === 'stop') {
          await stopSales(tx, gameId, { by: 'operator', reason: by.reason, actor });
        }
        const settled = await tx
          .update(gameFlags)
          .set({ settledAt: new Date() })
          .where(and(openOf(gameId), lte(gameFlags.updatedAt, until)))
          .returning();
        // 見たあとに書き直されていても、販売は止める。
        if (settled.length === 0 && answer === 'fine') {
          throw new ServiceError('conflict', {
            ja: '表示している間に通報の内容が変わりました。画面を開き直してください',
            en: 'The reports changed while you were looking. Please reopen the screen',
          });
        }
        const game = await tx.query.games.findFirst({ where: eq(games.id, gameId) });
        await record(tx, {
          ...{ actor, action: 'game.flags_settled', gameId, developerId: game?.developerId },
          detail: { reason: by.reason, answer, count: settled.length },
        });
        // 残った分は、片付いた分に隠れて知らせていないことがある。
        const rest = await tx
          .selectDistinct({ reason: gameFlags.reason })
          .from(gameFlags)
          .where(openOf(gameId));
        const alerts = rest.map(({ reason }) => ({
          kind: 'game_flagged' as const,
          gameId,
          reason,
        }));
        for (const alert of alerts) await postAlert(alert, tx);
        return alerts;
      });
      for (const alert of left) await alsoTell(alert);
    },
  };
}

/** 同じゲームの通報と片付けを、1つずつ順番にする。 */
async function lockGame(tx: Transaction, gameId: string): Promise<void> {
  const [game] = await tx
    .select({ id: games.id })
    .from(games)
    .where(eq(games.id, gameId))
    .for('no key update');
  if (!game) throw notFound('ゲーム');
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
    .orderBy(asc(gameFlags.updatedAt), asc(gameFlags.id));
  const groups = [...Map.groupBy(rows, ({ game }) => game.id).values()];
  return Promise.all(
    groups.flatMap(([first, ...rest]) => {
      if (!first) return [];
      const all = [first, ...rest];
      const { game } = first;
      const last = all.at(-1) ?? first;
      const counts = Map.groupBy(all, ({ flag }) => flag.reason);
      return (async () => ({
        ...{ kind: 'flag' as const, id: game.id, gameName: game.name },
        people: all.length,
        reasons: [...counts].map(([reason, own]) => ({ reason, people: own.length })),
        selling: game.salesStoppedAt === null,
        siteUrl: await siteUrlOf(game.id),
        // 1つのわけの通報が多くても、ほかのわけの一言が隠れないようにする。
        notes: [...counts.values()]
          .flatMap((own) => own.slice(-MAX_NOTES))
          .sort((a, b) => b.flag.updatedAt.getTime() - a.flag.updatedAt.getTime())
          .map(({ flag: { reason, comment, userId }, productKey }) => ({
            ...{ reason, comment, product: productKey, memberId: userId },
          })),
        seenUntil: last.flag.updatedAt.toISOString(),
        at: new Date(Math.min(...all.map(({ flag }) => flag.createdAt.getTime()))).toISOString(),
      }))();
    }),
  );
}

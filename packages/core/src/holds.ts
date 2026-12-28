import { and, asc, eq, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import type { HoldAnswer, HoldReason, TodoView } from '@game-api/contracts';
import { schema, type Database, type OperatorAlert, type Transaction } from '@game-api/db';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import type { CoreContext, HoldRule } from './context.ts';
import { ServiceError, notFound } from './errors.ts';
import type { Order } from './fulfillment.ts';
import { askRefund, claimByOperator } from './refunds.ts';

const { games, orders, players } = schema;

/** 保留にする処理を、同時に動かさないようにする番号。 */
const HOLD_LOCK = 7_301_003;
/** ふだんは、直近のこの日数に売れた分だけを見直す。 */
const LOOK_BACK_DAYS = 2;
/** 1回に返金を頼む件数。多すぎると、返事が返る前に切れる。 */
const MAX_REFUNDS = 200;
/** 1つの文で書き換える注文の数。 */
const BATCH = 1_000;

/** 保留にしたまま、まだ決めていない注文。返金を頼んだあとは、その結果を待つ。 */
const isOpen = and(
  ...[eq(orders.status, 'paid'), isNull(orders.refundRequestedAt)],
  ...[isNotNull(orders.payoutHold), isNull(orders.payoutReleasedAt)],
);

/** 販売を止めたゲームの注文。止めたあとで「振り込んでよい」と決めた分は除く。 */
const isStopped = sql`(${games.salesStoppedAt} is not null
  and (${orders.payoutReleasedAt} is null or ${orders.payoutReleasedAt} < ${games.salesStoppedAt}))`;

/** 振り込まずに待つ注文か。返金した注文は、元の売上と打ち消し合うので待たない。 */
export const isHeld = sql`(${orders.status} = 'paid' and (${isStopped}
  or (${orders.payoutHold} is not null and ${orders.payoutReleasedAt} is null)))`;

/**
 * 確かめが要る売上を、振り込まずに待たせる。
 * 短い間に集中して売れた分の値は設定から受け取り、このリポジトリには置かない。
 */
export function holdService(
  context: CoreContext,
  {
    postAlert,
    alsoTell,
  }: {
    postAlert: (alert: OperatorAlert, tx: Transaction) => Promise<void>;
    alsoTell: (alert: OperatorAlert) => Promise<void>;
  },
) {
  const { db, payoutHolds } = context;

  return {
    /**
     * 条件に当たった売上を保留にする。10分おきに動かす。何度動かしても、同じ売上は1回だけ保留になる。
     * 精算の前には、all を付けて、まだ振り込んでいない分をすべて見直す。
     */
    async holdSales({ all = false }: { all?: boolean } = {}): Promise<number> {
      const { held, alerts } = await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(${HOLD_LOCK})`);
        const known = new Set(
          (
            await tx
              .selectDistinct({ gameId: players.gameId })
              .from(orders)
              .innerJoin(players, eq(players.id, orders.playerId))
              .where(isOpen)
          ).map(({ gameId }) => gameId),
        );
        const now = new Date();
        const bursts: string[][] = [];
        for (const rule of payoutHolds) bursts.push(await holdBursts(tx, rule, { all, now }));
        const burst = bursts.flat();
        // 止めたゲームは、止めたときにもう知らせてある。
        const stopped = await holdStopped(tx, now);
        const alerts = [...new Set(burst)]
          .filter((gameId) => !known.has(gameId))
          .map((gameId) => ({ kind: 'sales_held' as const, gameId }));
        for (const alert of alerts) await postAlert(alert, tx);
        return { held: burst.length + stopped, alerts };
      });
      for (const alert of alerts) await alsoTell(alert);
      return held;
    },

    /**
     * 保留にした売上を、振り込むか返金するか決める。決めるのは、画面で見せた until までの分だけ。
     * 返金は古い順に200件ずつ頼む。戻らない決済の手数料は、サービスが持つ。
     */
    async settleHolds(
      gameId: string,
      { answer, until }: { answer: HoldAnswer; until: Date },
      by: OperatorAction,
    ): Promise<void> {
      const game = await db.query.games.findFirst({ where: eq(games.id, gameId) });
      if (!game) throw notFound('ゲーム');
      const { developerId } = game;
      const mine = and(
        isOpen,
        lte(orders.payoutHeldAt, until),
        inArray(orders.playerId, ofGame(db, gameId)),
      );
      const changed = () =>
        new ServiceError('conflict', '見ている間に変わりました。画面を開き直してください');
      if (answer === 'release') {
        await db.transaction(async (tx) => {
          const released = await tx
            .update(orders)
            .set({ payoutReleasedAt: new Date() })
            .where(mine)
            .returning();
          if (released.length === 0) throw changed();
          await record(tx, {
            ...{ actor: operatorActor(by), action: 'game.payout_released', gameId, developerId },
            detail: { count: released.length, amount: totalOf(released), reason: by.reason },
          });
        });
        return;
      }
      const chosen = await db
        .select({ id: orders.id })
        .from(orders)
        .where(mine)
        .orderBy(asc(orders.paidAt), asc(orders.id))
        .limit(MAX_REFUNDS);
      if (chosen.length === 0) throw changed();
      const asked: Order[] = [];
      const failures: unknown[] = [];
      for (const { id } of chosen) {
        const order = await db.transaction(async (tx) => {
          const [found] = await tx
            .select()
            .from(orders)
            .where(and(eq(orders.id, id), isOpen))
            .for('update');
          return found && (await claimByOperator(tx, found, by, 'operator')) ? found : null;
        });
        if (!order) continue;
        // 1件を頼めなくても、残りは続ける。頼めなかった分は、保留のまま残る。
        try {
          await askRefund(context, order);
          asked.push(order);
        } catch (error) {
          failures.push(error);
        }
      }
      await record(db, {
        ...{ actor: operatorActor(by), action: 'game.held_sales_refunded', gameId, developerId },
        detail: {
          ...{ count: asked.length, amount: totalOf(asked) },
          ...{ failed: failures.length || null, reason: by.reason },
        },
      });
      if (failures.length > 0) {
        throw new ServiceError(
          'conflict',
          `${asked.length}件は返金を頼みましたが、${failures.length}件は頼めませんでした。画面を開き直して、もう一度決めてください`,
          undefined,
          failures,
        );
      }
    },
  };
}

const totalOf = (rows: { amount: number }[]) => rows.reduce((sum, { amount }) => sum + amount, 0);

const ofGame = (db: Database | Transaction, gameId: string) =>
  db.select({ id: players.id }).from(players).where(eq(players.gameId, gameId));

/** もう振込に入れた売上は、止められない。 */
const isUnpaid = sql`not exists (
  select 1 from ledger_transactions t
  join ledger_entries e on e.transaction_id = t.id
  join payout_items i on i.entry_id = e.id
  where t.order_id = o.id and t.kind = 'sale')`;

/**
 * 短い間に、決めた件数か額に届くまで売れた分を、届くまでの分も含めて保留にする。
 * 返金や申し立てになった分も、売れ方としては数える。
 */
async function holdBursts(
  tx: Transaction,
  { per, minutes, sales, amount }: HoldRule,
  { all, now }: { all: boolean; now: Date },
) {
  const reason: HoldReason = per === 'game' ? 'many_sales' : 'one_member';
  const width = sql`make_interval(mins => ${minutes}::int)`;
  // 待たせる注文を先に選び、番号で書く。1つの文にまとめると、行の数が読めずに総当たりになることがある。
  const { rows } = await tx.execute<{ id: string }>(sql`
    with sold as (
      select o.id, o.paid_at, o.amount, p.game_id,
        case when ${per}::text = 'member' then o.user_id end as buyer,
        o.status = 'paid' and o.payout_released_at is null
          and (o.payout_hold is null or o.payout_hold = 'stopped') as can_hold
      from orders o
      join players p on p.id = o.player_id
      where not o.is_test and o.paid_at is not null
        and (${all}::boolean
          or o.paid_at >= ${now}::timestamptz - make_interval(days => ${LOOK_BACK_DAYS}) - ${width})
    ), counted as (
      select *,
        count(*) over w >= ${sales}::int or sum(amount) over w >= ${amount}::int as is_over
      from sold
      window w as (partition by game_id, buyer order by paid_at
        range between ${width} preceding and current row)
    ), near as (
      select id, can_hold,
        bool_or(is_over) over (partition by game_id, buyer order by paid_at
          range between current row and ${width} following) as is_part
      from counted
    )
    select id from near where is_part and can_hold`);
  const held: string[][] = [];
  for (let i = 0; i < rows.length; i += BATCH) {
    const ids = rows.slice(i, i + BATCH).map(({ id }) => id);
    const { rows: written } = await tx.execute<{ gameId: string }>(sql`
      update orders o
      set payout_hold = ${reason}, payout_held_at = ${now}
      from players p
      where p.id = o.player_id and o.id = any(${sql.param(ids)}::uuid[])
        and o.status = 'paid' and o.payout_released_at is null
        and ${isUnpaid}
      returning p.game_id as "gameId"`);
    held.push(written.map(({ gameId }) => gameId));
  }
  return held.flat();
}

/** 販売を止めたゲームの、まだ振り込んでいない売上。前に「振り込んでよい」と決めた分も、止めたあとは決め直す。 */
async function holdStopped(tx: Transaction, now: Date) {
  const { rowCount } = await tx.execute(sql`
    update orders o
    set payout_hold = 'stopped', payout_held_at = ${now}, payout_released_at = null
    from players p, games g
    where p.id = o.player_id and g.id = p.game_id and g.sales_stopped_at is not null
      and o.status = 'paid' and not o.is_test
      and (o.payout_hold is null or o.payout_released_at < g.sales_stopped_at)
      and ${isUnpaid}`);
  return rowCount ?? 0;
}

/** 販売を再開したので、止めたために待たせていた分を解く。集中して売れた分は、別に決める。 */
export async function resumeHeld(tx: Transaction, gameId: string): Promise<void> {
  await tx
    .update(orders)
    .set({ payoutHold: null, payoutHeldAt: null })
    .where(
      and(
        ...[eq(orders.payoutHold, 'stopped'), isNull(orders.payoutReleasedAt)],
        inArray(orders.playerId, ofGame(tx, gameId)),
      ),
    );
}

/** この開発者に、まだ決めていない保留があるか。 */
export async function hasOpenHolds(tx: Transaction, developerId: string): Promise<boolean> {
  const [open] = await tx
    .select({ id: orders.id })
    .from(orders)
    .innerJoin(players, eq(players.id, orders.playerId))
    .innerJoin(games, eq(games.id, players.gameId))
    .where(and(eq(games.developerId, developerId), isOpen))
    .limit(1);
  return open !== undefined;
}

/** 決めていない保留を、ゲームごとにまとめる。 */
export async function listHolds(db: Database): Promise<TodoView[]> {
  const count = sql`count(*)`.mapWith(Number);
  const rows = await db
    .select({
      ...{ id: games.id, gameName: games.name, reason: orders.payoutHold, count },
      amount: sql`sum(${orders.amount})`.mapWith(Number),
      since: sql`min(${orders.payoutHeldAt})`.mapWith(orders.payoutHeldAt),
      until: sql`max(${orders.payoutHeldAt})`.mapWith(orders.payoutHeldAt),
    })
    .from(orders)
    .innerJoin(players, eq(players.id, orders.playerId))
    .innerJoin(games, eq(games.id, players.gameId))
    .where(isOpen)
    .groupBy(games.id, orders.payoutHold)
    .orderBy(asc(orders.payoutHold));
  const buyers = new Map(
    (
      await db
        .select({
          gameId: players.gameId,
          people: sql`count(distinct ${orders.userId})`.mapWith(Number),
        })
        .from(orders)
        .innerJoin(players, eq(players.id, orders.playerId))
        .where(isOpen)
        .groupBy(players.gameId)
    ).map(({ gameId, people }) => [gameId, people]),
  );
  return [...Map.groupBy(rows, ({ id }) => id).entries()].flatMap(([id, own]) => {
    const [first] = own;
    if (!first) return [];
    return {
      ...{ kind: 'hold' as const, id, gameName: first.gameName },
      reasons: own.flatMap(({ reason, count }) => (reason ? [{ reason, count }] : [])),
      ...{ people: buyers.get(id) ?? 0, amount: totalOf(own) },
      seenUntil: new Date(Math.max(...own.map(({ until }) => until?.getTime() ?? 0))).toISOString(),
      at: new Date(Math.min(...own.map(({ since }) => since?.getTime() ?? 0))).toISOString(),
    };
  });
}

import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  notExists,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { schema, type OperatorAlert, type Transaction } from '@game-api/db';
import type { PaymentProvider } from '@game-api/payments';
import { lockProduct, UNREACHABLE } from './check-records.ts';
import { checkAfterPurchase } from './check-queue.ts';
import type { CoreContext, StepOptions } from './context.ts';
import { askFor } from './errands.ts';
import { one } from './errors.ts';
import { openedElsewhere } from './game-pages.ts';
import { postOrder } from './mails.ts';
import { findSales, judgeSale } from './sale-evidence.ts';
import { grantItems, revokeItems, type Order } from './fulfillment.ts';

const { cardHolds, gamePages, itemReports, orders, players, productChecks, productVersions } =
  schema;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** 品を渡してから締めるまで、いちばん長く待つ時間。 */
const CLOSE_MS = DAY;
/** 枠の期限の、これだけ前までに締める。 */
const SPARE_MS = DAY;
/** 決済会社が枠の期限を教えないときは、いちばん短いカードに合わせる。 */
const SHORTEST_HOLD_MS = 7 * DAY;
/** 締めてから、決済会社に頼み終わるまでを待つ時間。過ぎたら、途中で止まったとみて頼み直す。 */
const CARRY_OUT_MS = 2 * MINUTE;
/** 締めてからこれだけたっても、引き落とした知らせが届かないか、枠を放せなければ、運営に知らせる。 */
const LATE_MS = 30 * MINUTE;
/** 1回に片付ける枠の数。 */
const MAX_HOLDS = 200;

/** 引き落とす前に品を取り消すわけ。unusable は品が使えなかった、warned は不正利用の警告か申し立て、left は退会、by_operator は運営の判断。 */
export type DropReason = 'unusable' | 'warned' | 'left' | 'by_operator';

/**
 * 枠を押さえた注文に、品を渡す。お金はまだ動いていないので、台帳には書かない。
 * 枠は開いたままなので、引き落とすなら closeHold、やめるなら dropHeld を続けて呼ぶ。注文の行は、呼び出し側がロックしておくこと。
 */
export async function deliverHeld(
  tx: Transaction,
  context: CoreContext,
  order: Order,
  { provider, paymentId, holdUntil }: Hold,
): Promise<string> {
  const heldAt = new Date();
  const now = heldAt.getTime();
  const until = holdUntil ?? new Date(now + SHORTEST_HOLD_MS);
  const closeBy = Math.max(now, Math.min(now + CLOSE_MS, until.getTime() - SPARE_MS));
  // 1つの注文だけの枠なので、決済会社に渡した注文の番号を、そのまま枠の番号にする。
  const holdId = order.id;
  await tx.insert(cardHolds).values({
    ...{ id: holdId, provider, paymentId },
    ...{ heldAt, holdUntil: until, closeBy: new Date(closeBy) },
  });
  await deliverInto(tx, context, order, { id: holdId, provider, paymentId });
  return holdId;
}

/** 開いている枠に注文を入れて、品を渡す。1つの枠に何件入れてもよい。枠の残りは、呼び出し側が確かめておくこと。 */
export async function deliverInto(
  tx: Transaction,
  context: CoreContext,
  order: Order,
  { id: holdId, provider, paymentId }: Pick<typeof cardHolds.$inferSelect, 'id'> & Payment,
): Promise<void> {
  const held = one(
    await tx
      .update(orders)
      .set({
        ...{ status: 'checking', holdId, heldAt: new Date() },
        ...{ provider, paymentId, paymentCheckedAt: null },
      })
      .where(eq(orders.id, order.id))
      .returning(),
  );
  await grantItems(tx, context, order);
  await checkAfterPurchase(tx, context, held);
}
interface Payment {
  provider: string;
  paymentId: string;
}
interface Hold extends Payment {
  /** 決済会社での枠の期限。分からなければ null。 */
  holdUntil: Date | null;
}

/**
 * 枠を締め、引き落とす額を書く。使える品が残っていなければ 0 で、枠を放す。
 * 一度締めた枠の額は変えないので、もう締めてあれば何もしない。決済会社に頼むのは、締めたことが残ってから。
 */
export async function closeHold(tx: Transaction, holdId: string): Promise<void> {
  const [hold] = await tx
    .select()
    .from(cardHolds)
    .where(and(eq(cardHolds.id, holdId), eq(cardHolds.status, 'open')))
    .for('update');
  if (!hold) return;
  const [row] = await tx
    .select({ amount: sql`coalesce(sum(${orders.amount}), 0)`.mapWith(Number) })
    .from(orders)
    .where(and(eq(orders.holdId, holdId), eq(orders.status, 'checking')));
  await tx
    .update(cardHolds)
    .set({
      ...{ status: 'closing', amount: row?.amount ?? 0, currency: 'JPY' },
      closedAt: new Date(),
    })
    .where(eq(cardHolds.id, holdId));
}

/**
 * 引き落とす前の購入を取り消し、渡した品を戻す。お金は動いていない。ほかに品がなければ、枠も締めて放す。
 * もう締めた枠の購入なら false。引き落とされるので、ふつうの返金にする。注文の行は、呼び出し側がロックしておくこと。
 */
export async function dropHeld(
  tx: Transaction,
  order: Pick<Order, 'id' | 'status' | 'holdId'>,
  reason: DropReason,
): Promise<boolean> {
  if (order.status !== 'checking' || !order.holdId) return false;
  const { holdId } = order;
  const [open] = await tx
    .select({ id: cardHolds.id })
    .from(cardHolds)
    .where(and(eq(cardHolds.id, holdId), eq(cardHolds.status, 'open')))
    .for('update');
  if (!open) return false;
  await takeBack(tx, eq(orders.id, order.id), reason);
  const left = and(eq(orders.holdId, holdId), eq(orders.status, 'checking'));
  if ((await tx.$count(orders, left)) === 0) await closeHold(tx, holdId);
  askFor('checkouts');
  return true;
}

/** この購入の枠は、まだ締めていないか。締めていなければ、お金を動かさずに取り消せる。 */
export async function isHoldOpen(
  tx: Transaction,
  { status, holdId }: Pick<Order, 'status' | 'holdId'>,
): Promise<boolean> {
  if (status !== 'checking' || !holdId) return false;
  const open = and(eq(cardHolds.id, holdId), eq(cardHolds.status, 'open'));
  return (await tx.$count(cardHolds, open)) > 0;
}

/** この会員の、まだ締めていない枠の購入を、すべて取り消す。 */
export async function dropAll(tx: Transaction, userId: string, reason: DropReason): Promise<void> {
  const held = await tx
    .select()
    .from(orders)
    .where(
      and(
        ...[eq(orders.userId, userId), eq(orders.status, 'checking')],
        // 締めた枠の分は取り消せない。押さえると、ほかの処理を待たせるだけになる。
        exists(
          tx
            .select({ id: cardHolds.id })
            .from(cardHolds)
            .where(and(eq(cardHolds.id, orders.holdId), eq(cardHolds.status, 'open'))),
        ),
      ),
    )
    .orderBy(asc(orders.id))
    .for('update');
  for (const order of held) await dropHeld(tx, order, reason);
}

/** 確認中の購入を取り消す。もう片付いた分には触らない。 */
async function takeBack(
  tx: Transaction,
  which: SQL,
  refusedReason: DropReason | 'expired',
): Promise<void> {
  const canceled = await tx
    .update(orders)
    .set({
      ...{ status: 'canceled', refusedReason, checkoutExpiresAt: null },
      refundRequestedAt: null,
    })
    .where(and(which, eq(orders.status, 'checking')))
    .returning();
  for (const { id, newCustomer } of canceled) {
    await revokeItems(tx, id);
    // 運営の答えを待つ「使えない」は、代金をいただかないので、もう答えなくてよい。
    await tx
      .update(itemReports)
      .set({ status: 'refunded', settledAt: new Date() })
      .where(and(eq(itemReports.orderId, id), eq(itemReports.status, 'person')));
    // 退会した人には、退会の知らせだけを送る。警告が届いたカードは、本人が使ったものではないかもしれない。
    if (refusedReason !== 'left' && refusedReason !== 'warned') await postOrder(tx, 'voided', id);
    if (newCustomer) askFor('saved_cards');
  }
}

/**
 * 締めた枠を、決済会社に引き落としてもらうか、放す。台帳は、引き落とした知らせが届いてから書く。
 * まだ締めていなければ、何もしない。何度頼んでも同じ結果になる。頼めなければ例外を投げ、次の回にやり直す。
 */
export async function carryOut(
  { db }: Pick<CoreContext, 'db'>,
  provider: PaymentProvider,
  holdId: string,
): Promise<'captured' | 'released' | 'expired' | 'open'> {
  const hold = await db.query.cardHolds.findFirst({ where: eq(cardHolds.id, holdId) });
  if (!hold) throw new Error(`card hold ${holdId} is missing`);
  if (hold.status !== 'closing') return hold.status;
  const end = (tx: Transaction, status: 'released' | 'expired') =>
    tx
      .update(cardHolds)
      .set({ status })
      .where(and(eq(cardHolds.id, holdId), eq(cardHolds.status, 'closing')))
      .returning({ id: cardHolds.id });
  if (hold.amount === 0) {
    // もう引き落とされていれば、引き落とした知らせが届いたときに、返金に回す。
    if (!(await provider.cancelAuthorization(hold.paymentId))) return 'captured';
    await db.transaction((tx) => end(tx, 'released'));
    return 'released';
  }
  // 締めた枠には、必ず額がある。
  if (await provider.capture(hold.paymentId, hold.amount ?? 0)) return 'captured';
  await db.transaction(async (tx) => {
    // ほかの処理と同じに、注文、枠の順に押さえる。
    const mine = tx.select({ id: orders.id }).from(orders).where(eq(orders.holdId, holdId));
    await mine.orderBy(asc(orders.id)).for('update');
    const ended = await end(tx, 'expired');
    if (ended.length > 0) await takeBack(tx, eq(orders.holdId, holdId), 'expired');
  });
  return 'expired';
}

/** 引き落とした知らせが届いた。締める前や、放すと決めたあとに引き落とされていても、届いた額を残す。 */
export const markCaptured = (tx: Transaction, holdId: string, amount: number) =>
  tx
    .update(cardHolds)
    .set({
      ...{ status: 'captured', amount, currency: 'JPY' },
      closedAt: sql`coalesce(${cardHolds.closedAt}, now())`,
    })
    .where(eq(cardHolds.id, holdId));

export function cardHoldService(
  context: CoreContext,
  {
    postAlert,
    alsoTell,
  }: {
    postAlert: (alert: OperatorAlert, tx: Transaction) => Promise<void>;
    alsoTell: (alert: OperatorAlert) => Promise<void>;
  },
) {
  const { db, providers } = context;
  /**
   * 売れてから一度も、ゲームのページを開けていない。遊べないので、代金をいただかない。
   * このところどのゲームも開けていなければ、こちらの故障かもしれないので、当てはまらない。
   * 運営が「こちらから開けないだけで、動いている」と決めた品にも、当てはまらない。
   */
  const unreachable = (now: Date) => {
    // 毎日の見回りは、どのゲームも1日に1回見る。見る順番で少しずれる分も待つ。
    const since = new Date(now.getTime() - DAY - 2 * HOUR);
    const isApproved = and(
      eq(productVersions.id, orders.productVersionId),
      sql`${productChecks.overruled} ? ${UNREACHABLE}`,
    );
    const approved = db
      .select({ id: productChecks.productId })
      .from(productChecks)
      .innerJoin(productVersions, eq(productVersions.productId, productChecks.productId))
      .where(isApproved);
    return db
      .select({ id: gamePages.gameId })
      .from(gamePages)
      .innerJoin(players, eq(players.gameId, gamePages.gameId))
      .where(
        and(
          ...[eq(players.id, orders.playerId), isNotNull(gamePages.failedAt)],
          or(isNull(gamePages.lookedAt), lt(gamePages.lookedAt, orders.heldAt)),
          exists(openedElsewhere(db, since)),
          notExists(approved),
        ),
      );
  };
  /** 「使えない」の答えを、まだ待っている注文。 */
  const asked = db
    .select({ id: itemReports.orderId })
    .from(itemReports)
    .where(
      and(eq(itemReports.orderId, orders.id), inArray(itemReports.status, ['checking', 'person'])),
    );

  /** 期限が来た枠を締める。「使えない」の答えを待っている品は、枠の期限の1日前まで待ち、決まらなければ取り消す。 */
  async function closeDue(now: Date): Promise<unknown[]> {
    const isLast = lte(cardHolds.holdUntil, new Date(now.getTime() + SPARE_MS));
    /** 締める直前に「使えない」が届いていれば、まだ待てる枠は開けておく。 */
    const closeOne = async (tx: Transaction, id: string) => {
      const mine = and(eq(orders.holdId, id), eq(orders.status, 'checking'));
      // 決めてから書くまでの間に、販売を止められないように、先に商品を押さえる。
      const sold = await tx
        .selectDistinct({ id: productVersions.productId })
        .from(orders)
        .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
        .where(mine)
        .orderBy(asc(productVersions.productId));
      for (const product of sold) await lockProduct(tx, product.id);
      const rows = await tx.select().from(orders).where(mine).orderBy(asc(orders.id)).for('update');
      const unsure = await tx
        .select()
        .from(orders)
        .where(and(mine, exists(asked)));
      const atLast = and(eq(cardHolds.id, id), isLast);
      if (unsure.length > 0 && (await tx.$count(cardHolds, atLast)) === 0) return;
      const lost = await tx
        .select()
        .from(orders)
        .where(and(mine, exists(unreachable(now))));
      // 使えないと分かって止まったままの品は、待っても直らなかったので、代金をいただかない。
      const sales = await findSales(tx, mine, MAX_HOLDS);
      const broken = sales.filter((sale) => judgeSale(sale, sale, { isLast: true }) === 'broken');
      const isBroken = ({ id }: { id: string }) => broken.some(({ orderId }) => orderId === id);
      const unusable = new Set([...unsure, ...lost, ...rows.filter(isBroken)].map(({ id }) => id));
      for (const order of rows) {
        if (unusable.has(order.id)) await dropHeld(tx, order, 'unusable');
      }
      await closeHold(tx, id);
    };
    const due = await db
      .select({ id: cardHolds.id })
      .from(cardHolds)
      .where(
        and(
          ...[eq(cardHolds.status, 'open'), lte(cardHolds.closeBy, now)],
          or(
            isLast,
            notExists(
              db
                .select({ id: orders.id })
                .from(orders)
                .where(
                  and(
                    eq(orders.holdId, cardHolds.id),
                    eq(orders.status, 'checking'),
                    exists(asked),
                  ),
                ),
            ),
          ),
        ),
      )
      .orderBy(asc(cardHolds.closeBy));
    const errors: unknown[] = [];
    for (const { id } of due) {
      try {
        await db.transaction((tx) => closeOne(tx, id));
      } catch (error) {
        errors.push(error);
      }
    }
    return errors;
  }

  /** 締めたのに終わらない枠を、1つにつき1回だけ知らせる。 */
  async function tellLate(now: Date): Promise<void> {
    const alerts = await db.transaction(async (tx) => {
      const late = await tx
        .update(cardHolds)
        .set({ toldAt: now })
        .where(
          and(
            ...[eq(cardHolds.status, 'closing'), isNull(cardHolds.toldAt)],
            lt(cardHolds.closedAt, new Date(now.getTime() - LATE_MS)),
          ),
        )
        .returning({ id: cardHolds.id });
      const alerts = late.map(({ id }) => ({ kind: 'payment_stuck' as const, orderId: id }));
      for (const alert of alerts) await postAlert(alert, tx);
      return alerts;
    });
    for (const alert of alerts) await alsoTell(alert);
  }

  return {
    /**
     * 枠のうち、期限が来た分を締め、締めたのに終わっていない分を、もう一度決済会社に頼む。数分おきに動かす。
     * 引き落とした知らせが届いていないだけの分にも頼むが、2回引き落とされることはない。
     */
    async settleCardHolds({ signal, onStep }: StepOptions = {}): Promise<void> {
      const now = new Date();
      const errors = await closeDue(now);
      const waiting = await db
        .select({ id: cardHolds.id, provider: cardHolds.provider })
        .from(cardHolds)
        .where(
          and(
            eq(cardHolds.status, 'closing'),
            or(
              eq(cardHolds.amount, 0),
              lt(cardHolds.closedAt, new Date(now.getTime() - CARRY_OUT_MS)),
              lte(cardHolds.closeBy, now),
            ),
          ),
        )
        .orderBy(sql`random()`)
        .limit(MAX_HOLDS);
      for (const { id, provider: name } of waiting) {
        if (signal?.aborted) break;
        try {
          const provider = providers.find((one) => one.name === name);
          if (!provider) throw new Error(`payment provider is not configured: ${name}`);
          await carryOut(context, provider, id);
        } catch (error) {
          errors.push(error);
        } finally {
          onStep?.();
        }
      }
      await tellLate(now);
      if (errors.length > 0) {
        throw new AggregateError(errors, '引き落としか取り消しを頼めなかった枠があります');
      }
    },
  };
}

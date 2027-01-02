import {
  and,
  asc,
  eq,
  exists,
  gt,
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
import { schema, type Database, type OperatorAlert, type Transaction } from '@game-api/db';
import type { PaymentProvider } from '@game-api/payments';
import { lockProduct, UNREACHABLE } from './check-records.ts';
import { checkAfterPurchase } from './check-queue.ts';
import { dayStart, monthStart } from './calendar.ts';
import type { CoreContext, HoldSizeRule, StepOptions } from './context.ts';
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
/** 期限がこれより短いカードは、期限の近くまで使えるようにする。 */
const SHORT_TERM_MS = 10 * DAY;
/** 残りがこの額(円)より少なければ、もう買える品がないとみて、枠を締める。 */
const SMALLEST = 10;
/** 締めてから、決済会社に頼み終わるまでを待つ時間。過ぎたら、途中で止まったとみて頼み直す。 */
const CARRY_OUT_MS = 2 * MINUTE;
/** 締めてからこれだけたっても、引き落とした知らせが届かないか、枠を放せなければ、運営に知らせる。 */
const LATE_MS = 30 * MINUTE;
/** 1回に片付ける枠の数。 */
const MAX_HOLDS = 200;

/** 引き落とす前に品を取り消すわけ。unusable は品が使えなかった、warned は不正利用の警告か申し立て、left は退会、by_operator は運営の判断。 */
export type DropReason = 'unusable' | 'warned' | 'left' | 'by_operator';

/** 「使えない」の答えを、まだ待っている注文。 */
const isAsked = (db: Database | Transaction) =>
  exists(
    db
      .select({ id: itemReports.orderId })
      .from(itemReports)
      .where(
        and(
          eq(itemReports.orderId, orders.id),
          inArray(itemReports.status, ['checking', 'person']),
        ),
      ),
  );

/** 残りでまだ買える枠。 */
export const isUsable = () =>
  and(eq(cardHolds.status, 'open'), gt(cardHolds.usableUntil, new Date()));

/**
 * 続けて買える枠を、いつまで使えるか。月の最後の日と、カードの枠の期限の数日前の、早いほうの正午にする。
 * 最後の日の正午を過ぎて開いた枠は、次の月の分になる。
 */
export function usableUntilOf({ spareDays }: HoldSizeRule, now: Date, holdUntil: Date): Date {
  const isShort = holdUntil.getTime() - now.getTime() <= SHORT_TERM_MS;
  const last = holdUntil.getTime() - (isShort ? spareDays.short : spareDays.long) * DAY;
  const noon = dayStart(new Date(last)).getTime() + DAY / 2;
  const byCard = noon <= last ? noon : noon - DAY;
  const [thisMonth = 0, nextMonth = 0] = [1, 2].map(
    (months) => monthStart(now, months).getTime() - DAY / 2,
  );
  const byMonth = now.getTime() < thisMonth ? thisMonth : nextMonth;
  return new Date(Math.max(now.getTime(), Math.min(byCard, byMonth)));
}

/** 続けて買える枠を、遅くともいつ締めるか。確かめ終わらない品は24時間待ち、月の最後の日は23時まで待つ。 */
function closeByOf(usableUntil: Date, holdUntil: Date): Date {
  const until = usableUntil.getTime();
  const endOfMonth = monthStart(usableUntil, 1).getTime() - HOUR;
  return new Date(
    Math.max(until, Math.min(until + CLOSE_MS, endOfMonth, holdUntil.getTime() - SPARE_MS)),
  );
}

/**
 * 枠を押さえた注文に、品を渡す。お金はまだ動いていないので、台帳には書かない。
 * 枠は開いたままなので、引き落とすなら closeHold、やめるなら dropHeld を続けて呼ぶ。注文の行は、呼び出し側がロックしておくこと。
 */
export async function deliverHeld(
  tx: Transaction,
  context: CoreContext,
  order: Order,
  { provider, paymentId, holdUntil, cardMarks = null }: Hold,
): Promise<string> {
  const heldAt = new Date();
  const now = heldAt.getTime();
  const until = holdUntil ?? new Date(now + SHORTEST_HOLD_MS);
  const closeBy = Math.max(now, Math.min(now + CLOSE_MS, until.getTime() - SPARE_MS));
  const { holdRule } = context;
  // 印のない枠は、どのブラウザでも使えない。払っている間にアドレスを変えると、印が消えている。
  const isShared = order.holdSize !== null && order.browserMark !== null;
  const usableUntil = isShared && holdRule ? usableUntilOf(holdRule, heldAt, until) : null;
  // 決済会社に渡した注文の番号を、そのまま枠の番号にする。あとから同じ枠で買う注文にも、この番号を付ける。
  const holdId = order.id;
  await tx.insert(cardHolds).values({
    ...{ id: holdId, provider, paymentId, size: order.holdSize ?? order.amount },
    ...{ heldAt, holdUntil: until, usableUntil },
    closeBy: usableUntil ? closeByOf(usableUntil, until) : new Date(closeBy),
    ...(usableUntil ? { browserMark: order.browserMark, cardMarks } : {}),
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

/**
 * 枠の注文に品を渡したあとの片付け。残りで買える品がなければ、もう使えなくする。
 * 中身を確かめるなら、品が使えると分かってから締める。
 */
export async function afterDelivery(
  tx: Transaction,
  { checks }: Pick<CoreContext, 'checks'>,
  { id, holdId }: { id: string; holdId: string },
): Promise<void> {
  const hold = await tx.query.cardHolds.findFirst({ where: eq(cardHolds.id, holdId) });
  if (checks) askFor('checks');
  if (!hold?.usableUntil) return checks ? undefined : closeHold(tx, holdId);
  if (!checks) await tx.update(orders).set({ provenAt: new Date() }).where(eq(orders.id, id));
  if (hold.size - (await usedOf(tx, holdId)) < SMALLEST) await endHold(tx, holdId);
}

/** 枠のうち、もう使った額。取り消した品の分は、また使える。 */
export async function usedOf(db: Database | Transaction, holdId: string): Promise<number> {
  const [row] = await db
    .select({ amount: sql`coalesce(sum(${orders.amount}), 0)`.mapWith(Number) })
    .from(orders)
    .where(and(eq(orders.holdId, holdId), eq(orders.status, 'checking')));
  return row?.amount ?? 0;
}

interface Payment {
  provider: string;
  paymentId: string;
}
interface Hold extends Payment {
  /** 決済会社での枠の期限。分からなければ null。 */
  holdUntil: Date | null;
  /** 押さえたカードの印。前の合言葉の分も入れる。 */
  cardMarks?: string[] | null;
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
  const amount = await usedOf(tx, holdId);
  await tx
    .update(cardHolds)
    .set({
      status: 'closing',
      amount,
      currency: 'JPY',
      closedAt: new Date(),
      browserMark: null,
      cardMarks: null,
    })
    .where(eq(cardHolds.id, holdId));
}

/** 使い終わった枠を、どの品も使えると分かっていれば締める。まだ買えるか、決まらない品があれば、何もしない。 */
export async function closeIfDone(tx: Transaction, holdId: string): Promise<boolean> {
  const [hold] = await tx
    .select()
    .from(cardHolds)
    .where(and(eq(cardHolds.id, holdId), eq(cardHolds.status, 'open')))
    .for('update');
  if (!hold || (hold.usableUntil && hold.usableUntil > new Date())) return false;
  const undecided = and(
    ...[eq(orders.holdId, holdId), eq(orders.status, 'checking')],
    or(isNull(orders.provenAt), isAsked(tx)),
  );
  if ((await tx.$count(orders, undecided)) > 0) {
    // 見回りは日に2回なので、待たせておくと、月の最後の日の分が次の月にずれる。
    if (hold.usableUntil) askFor('checkouts', hold.closeBy);
    return false;
  }
  await closeHold(tx, holdId);
  return true;
}

/** 続けて買える枠を、いま使い終わったことにする。確かめている途中の品があれば、決まってから締める。 */
export async function endHold(tx: Transaction, holdId: string): Promise<void> {
  const now = new Date();
  const closeBy = new Date(now.getTime() + CLOSE_MS);
  await tx
    .update(cardHolds)
    .set({
      ...{ usableUntil: now, browserMark: null, cardMarks: null },
      closeBy: sql`least(${cardHolds.closeBy}, ${closeBy.toISOString()}::timestamptz)`,
    })
    .where(and(eq(cardHolds.id, holdId), isUsable()));
  // すぐには頼まない。ほかの処理が同じ枠を頼んでいる途中かもしれない。
  if (await closeIfDone(tx, holdId)) askToCarryOut();
}

/** 締めた枠を、決済会社に頼みに行くように頼む。 */
const askToCarryOut = () => askFor('checkouts', new Date(Date.now() + CARRY_OUT_MS + MINUTE));

/** まだ締めていない枠を、番号の順に。枠の番号は、最初の注文の番号と同じ。 */
const openHolds = (tx: Transaction, which: SQL | undefined) =>
  tx
    .select({ id: cardHolds.id, browserMark: cardHolds.browserMark })
    .from(cardHolds)
    .innerJoin(orders, eq(orders.id, cardHolds.id))
    .where(and(eq(cardHolds.status, 'open'), which))
    .orderBy(asc(cardHolds.id));

/** この人がこのゲームで開いている枠を、使い終わったことにする。新しい枠を開くときに使う。 */
export async function endOthers(tx: Transaction, playerId: string): Promise<void> {
  for (const { id } of await openHolds(tx, and(eq(orders.playerId, playerId), isUsable())))
    await endHold(tx, id);
}

/** この会員の、kept のほかのブラウザで開いた枠を、使い終わったことにする。 */
export async function endElsewhere(
  tx: Transaction,
  userId: string,
  kept: string | null,
): Promise<void> {
  const holds = await openHolds(tx, and(eq(orders.userId, userId), isUsable()));
  for (const { id, browserMark } of holds)
    if (kept === null || browserMark !== kept) await endHold(tx, id);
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
  // 続けて買える枠は、品がなくなっても開けておく。買う人がほかの品を選び直せる。
  await closeIfDone(tx, holdId);
  askFor('checkouts');
  return true;
}

/** 枠の品をすべて取り消して、枠を放す。カードを本人が使ったのではないかもしれないときに使う。もう締めてあれば false。 */
export async function dropHold(
  tx: Transaction,
  members: Pick<Order, 'id' | 'status' | 'holdId'>[],
  holdId: string,
): Promise<boolean> {
  const [open] = await tx
    .select({ id: cardHolds.id })
    .from(cardHolds)
    .where(and(eq(cardHolds.id, holdId), eq(cardHolds.status, 'open')))
    .for('update');
  if (!open) return false;
  const ids = members.map(({ id }) => id);
  await takeBack(tx, inArray(orders.id, ids), 'warned');
  await closeHold(tx, holdId);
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

/** 退会する会員の枠を、すべて締める。使えると確かめた品の代金だけをいただき、ほかの品は取り消す。 */
export async function closeForLeaver(tx: Transaction, userId: string): Promise<void> {
  const held = await tx
    .select({ id: orders.id })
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
  const ids = held.map(({ id }) => id);
  for (const { id } of await openHolds(tx, eq(orders.userId, userId))) {
    const isUndecided = or(isNull(orders.provenAt), isAsked(tx));
    const mine = and(eq(orders.holdId, id), inArray(orders.id, ids), isUndecided);
    // ほかの処理が先に締めていれば、その額のまま引き落とす。
    const open = and(eq(cardHolds.id, id), eq(cardHolds.status, 'open'));
    const [hold] = await tx.select().from(cardHolds).where(open).for('update');
    if (!hold) continue;
    if (ids.length > 0) await takeBack(tx, mine, 'left');
    await closeHold(tx, id);
    askFor('checkouts');
    askToCarryOut();
  }
}

/** 確認中の購入を取り消す。もう片付いた分には触らない。 */
async function takeBack(
  tx: Transaction,
  which: SQL | undefined,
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
      ...{ status: 'captured', amount, currency: 'JPY', browserMark: null, cardMarks: null },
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
  /**
   * 期限が来た枠を締める。「使えない」の答えを待っている品は、枠の期限の1日前まで待ち、決まらなければ取り消す。
   * 続けて買える枠では待たない。1つの品のためにほかの品の引き落としを遅らせず、使えないと分かったら、その品の額だけを返す。
   */
  async function closeDue(now: Date): Promise<unknown[]> {
    const isLast = lte(cardHolds.holdUntil, new Date(now.getTime() + SPARE_MS));
    /** 締める直前に「使えない」が届いていれば、まだ待てる枠は開けておく。 */
    const closeOne = async (tx: Transaction, id: string, isShared: boolean) => {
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
      const unsure = isShared
        ? []
        : await tx
            .select()
            .from(orders)
            .where(and(mine, isAsked(tx)));
      /** 使えるとまだ確かめていない注文。 */
      const unproven = and(mine, isNull(orders.provenAt));
      const atLast = and(eq(cardHolds.id, id), isLast);
      if (unsure.length > 0 && (await tx.$count(cardHolds, atLast)) === 0) return;
      const lost = await tx
        .select()
        .from(orders)
        .where(and(unproven, exists(unreachable(now))));
      // 使えないと分かって止まったままの品は、待っても直らなかったので、代金をいただかない。
      const sales = await findSales(tx, unproven, MAX_HOLDS);
      const broken = sales.filter((sale) => judgeSale(sale, sale, { isLast: true }) === 'broken');
      const isBroken = ({ id }: { id: string }) => broken.some(({ orderId }) => orderId === id);
      const unusable = new Set([...unsure, ...lost, ...rows.filter(isBroken)].map(({ id }) => id));
      for (const order of rows) {
        if (unusable.has(order.id)) await dropHeld(tx, order, 'unusable');
      }
      await closeHold(tx, id);
    };
    const due = await db
      .select({ id: cardHolds.id, usableUntil: cardHolds.usableUntil })
      .from(cardHolds)
      .where(
        and(
          ...[eq(cardHolds.status, 'open'), lte(cardHolds.closeBy, now)],
          or(
            ...[isLast, isNotNull(cardHolds.usableUntil)],
            notExists(
              db
                .select({ id: orders.id })
                .from(orders)
                .where(
                  and(eq(orders.holdId, cardHolds.id), eq(orders.status, 'checking'), isAsked(db)),
                ),
            ),
          ),
        ),
      )
      .orderBy(asc(cardHolds.closeBy));
    const errors: unknown[] = [];
    for (const { id, usableUntil } of due) {
      try {
        await db.transaction((tx) => closeOne(tx, id, usableUntil !== null));
      } catch (error) {
        errors.push(error);
      }
    }
    return errors;
  }

  /** 使い終わった、続けて買える枠を締める。締めた枠の番号を返す。 */
  async function closeDone(now: Date): Promise<{ closed: string[]; errors: unknown[] }> {
    const ended = await db
      .select({ id: cardHolds.id })
      .from(cardHolds)
      .where(and(eq(cardHolds.status, 'open'), lte(cardHolds.usableUntil, now)))
      .orderBy(asc(cardHolds.usableUntil));
    const closed: string[] = [];
    const errors: unknown[] = [];
    for (const { id } of ended) {
      try {
        if (await db.transaction((tx) => closeIfDone(tx, id))) closed.push(id);
      } catch (error) {
        errors.push(error);
      }
    }
    return { closed, errors };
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
      const { closed, errors } = await closeDone(now);
      errors.push(...(await closeDue(now)));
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
              inArray(cardHolds.id, closed),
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

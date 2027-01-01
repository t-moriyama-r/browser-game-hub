import {
  and,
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
import type { CoreContext, StepOptions } from './context.ts';
import { takeBack, type Order } from './fulfillment.ts';

const { itemReports, orders } = schema;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** 決めてから、決済会社に頼み終わるまでを待つ時間。過ぎたら、途中で止まったとみて頼み直す。 */
const CARRY_OUT_MS = 2 * MINUTE;
/** 決めてからこれだけたっても、引き落とした知らせが届かないか、枠を放せなければ、運営に知らせる。 */
const LATE_MS = 30 * MINUTE;
/** 1回に片付ける注文の数。 */
const MAX_ORDERS = 200;

/** 枠を放すわけ。unusable は品が使えなかった、warned は不正利用の警告か申し立て、left は退会、by_operator は運営の判断。 */
export type ReleaseReason = 'unusable' | 'warned' | 'left' | 'by_operator';

/** まだ、引き落とすか放すかを決めていない。 */
export const isUndecided = ({ status, decision }: Pick<Order, 'status' | 'decision'>): boolean =>
  status === 'checking' && decision === null;

/**
 * 引き落とすか、枠を放すかを決める。一度書いた決定は変えないので、もう決めてあれば false。
 * 決済会社に頼むのは、決めたことが残ってから。注文の行は、呼び出し側がロックしておくこと。
 */
export async function decideHeld(
  tx: Transaction,
  order: Pick<Order, 'id'>,
  decision: { to: 'capture' } | { to: 'release'; reason: ReleaseReason },
): Promise<boolean> {
  const decided = await tx
    .update(orders)
    .set({
      ...{ decision: decision.to, decidedAt: new Date() },
      ...(decision.to === 'release' ? { refusedReason: decision.reason } : {}),
    })
    .where(and(eq(orders.id, order.id), eq(orders.status, 'checking'), isNull(orders.decision)))
    .returning({ id: orders.id });
  return decided.length > 0;
}

/** この会員の、まだ決めていない購入の枠を、すべて放すと決める。 */
export async function releaseAll(tx: Transaction, userId: string, reason: ReleaseReason) {
  await tx
    .update(orders)
    .set({ decision: 'release', decidedAt: new Date(), refusedReason: reason })
    .where(and(eq(orders.userId, userId), eq(orders.status, 'checking'), isNull(orders.decision)));
}

/**
 * 決めたとおりに、決済会社に頼む。引き落とせば true で、台帳は、引き落とした知らせが届いてから書く。
 * まだ決めていなければ、何もしない。何度頼んでも同じ結果になる。頼めなければ例外を投げ、次の回にやり直す。
 */
export async function carryOut(
  { db }: Pick<CoreContext, 'db'>,
  provider: PaymentProvider,
  orderId: string,
): Promise<'captured' | 'released' | 'expired' | 'undecided'> {
  const order = await db.query.orders.findFirst({ where: eq(orders.id, orderId) });
  if (!order?.paymentId) throw new Error(`order ${orderId} has no payment`);
  if (!order.decision) return 'undecided';
  const giveUp = (reason: NonNullable<Order['refusedReason']>) =>
    db.transaction((tx) => takeBack(tx, orderId, reason));
  if (order.decision === 'capture') {
    if (await provider.capture(order.paymentId)) return 'captured';
    await giveUp('expired');
    return 'expired';
  }
  // もう引き落とされていた。引き落とした知らせが届いたときに、返金に回す。
  if (!(await provider.cancelAuthorization(order.paymentId))) return 'captured';
  await giveUp(order.refusedReason ?? 'by_operator');
  return 'released';
}

export function heldOrderService(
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

  /** 期限が来ても決まっていない分を決める。「使えない」の答えを待っている分は、枠の期限の1日前まで待ち、決まらなければ放す。 */
  async function decideLate(now: Date): Promise<void> {
    const late = (...filters: (SQL | undefined)[]) =>
      and(
        ...[eq(orders.status, 'checking'), isNull(orders.decision), lte(orders.decideBy, now)],
        ...filters,
      );
    const asked = db
      .select({ id: itemReports.orderId })
      .from(itemReports)
      .where(
        and(
          eq(itemReports.orderId, orders.id),
          inArray(itemReports.status, ['checking', 'person']),
        ),
      );
    await db
      .update(orders)
      .set({ decision: 'release', decidedAt: now, refusedReason: 'unusable' })
      .where(late(exists(asked), lte(orders.holdUntil, new Date(now.getTime() + DAY))));
    await db
      .update(orders)
      .set({ decision: 'capture', decidedAt: now })
      .where(late(notExists(asked)));
  }

  /** 決めたのに終わらない注文を、1件につき1回だけ知らせる。 */
  async function tellLate(now: Date): Promise<void> {
    const alerts = await db.transaction(async (tx) => {
      const late = await tx
        .update(orders)
        .set({ paymentCheckedAt: now })
        .where(
          and(
            ...[eq(orders.status, 'checking'), isNotNull(orders.decision)],
            ...[isNull(orders.paymentCheckedAt)],
            lt(orders.decidedAt, new Date(now.getTime() - LATE_MS)),
          ),
        )
        .returning({ id: orders.id });
      const alerts = late.map(({ id }) => ({ kind: 'payment_stuck' as const, orderId: id }));
      for (const alert of alerts) await postAlert(alert, tx);
      return alerts;
    });
    for (const alert of alerts) await alsoTell(alert);
  }

  return {
    /**
     * 枠を押さえた購入のうち、期限が来た分を決め、決めたのに終わっていない分を、もう一度決済会社に頼む。数分おきに動かす。
     * 引き落とした知らせが届いていないだけの分にも頼むが、2回引き落とされることはない。
     */
    async settleHeldOrders({ signal, onStep }: StepOptions = {}): Promise<void> {
      const now = new Date();
      await decideLate(now);
      const waiting = await db
        .select({ id: orders.id, provider: orders.provider })
        .from(orders)
        .where(
          and(
            ...[eq(orders.status, 'checking'), isNotNull(orders.decision)],
            or(
              eq(orders.decision, 'release'),
              lt(orders.decidedAt, new Date(now.getTime() - CARRY_OUT_MS)),
              lte(orders.decideBy, now),
            ),
          ),
        )
        .orderBy(sql`random()`)
        .limit(MAX_ORDERS);
      const errors: unknown[] = [];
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
        throw new AggregateError(errors, '引き落としか取り消しを頼めなかった購入があります');
      }
    },
  };
}

import { and, eq, gt, inArray, isNotNull, isNull, lt, notExists, sql } from 'drizzle-orm';
import { schema, type OperatorAlert, type Transaction } from '@game-api/db';
import type { PaymentEvent, PaymentProvider } from '@game-api/payments';
import type { CoreContext } from './context.ts';
import type { WebhookResult } from './payments.ts';

const { orders, paymentSweeps, providerEvents } = schema;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** 通知がふつうに届くのを待つ時間。これより新しい出来事は、まだ取りに行かない。 */
const ARRIVE_MS = 5 * MINUTE;
/** 前に見た所から、少し戻って見る時間。一覧に遅れて載った出来事を拾う。 */
const OVERLAP_MS = 10 * MINUTE;
/** さかのぼって見る長さ。Stripe が出来事を残しているのも30日。 */
const KEPT_MS = 30 * DAY;
/** 入力が済んでから、これだけたっても品が付かない注文を、決済会社に確かめる。 */
const STUCK_MS = 30 * MINUTE;
/** 1回に確かめる注文の数。 */
const MAX_ORDERS = 100;

export function recoveryService(
  context: CoreContext,
  {
    accept,
    postAlert,
    alsoTell,
    reportTrouble,
  }: {
    accept: (provider: PaymentProvider, event: PaymentEvent) => Promise<WebhookResult>;
    postAlert: (alert: OperatorAlert, tx: Transaction) => Promise<void>;
    alsoTell: (alert: OperatorAlert) => Promise<void>;
    reportTrouble: (kind: 'recovery_failed', provider: string) => Promise<void>;
  },
) {
  const { db, providers, onOperatorAlert } = context;

  /** 届いていない通知を、起きた順に処理する。1つでつまずいても、残りは続ける。 */
  async function sweep(provider: PaymentProvider): Promise<{ count: number; errors: unknown[] }> {
    const { name } = provider;
    const mark = await db.query.paymentSweeps.findFirst({
      where: eq(paymentSweeps.provider, name),
    });
    const now = Date.now();
    const oldest = now - KEPT_MS;
    const since = Math.max(oldest, mark ? mark.sweptUntil.getTime() - OVERLAP_MS : oldest);
    const until = new Date(now - ARRIVE_MS);
    const listed = await provider.listEvents({ since: new Date(since), until });

    const known = new Set<string>();
    for (let i = 0; i < listed.length; i += 500) {
      const ids = listed.slice(i, i + 500).map(({ id }) => id);
      const rows = await db
        .select({ id: providerEvents.eventId })
        .from(providerEvents)
        .where(and(eq(providerEvents.provider, name), inArray(providerEvents.eventId, ids)));
      for (const { id } of rows) known.add(id);
    }

    let [count, sweptUntil] = [0, until];
    const errors: unknown[] = [];
    for (const { id, createdAt, read } of listed) {
      if (known.has(id)) continue;
      try {
        const event = read();
        if (event && (await accept(provider, event)).status !== 'duplicate') count += 1;
      } catch (error) {
        // できなかったものは、次の回にもう一度取りに行く。
        if (errors.length === 0) sweptUntil = createdAt;
        errors.push(error);
      }
    }
    // 同時に動いているほかの回が、つまずいて控えた所を、先へ進めてしまわないようにする。
    // つまずいた回は、必ず値を変える。ほかの回は、読んだときのままのときだけ進める。
    await db
      .insert(paymentSweeps)
      .values({ provider: name, sweptUntil })
      .onConflictDoUpdate({
        target: paymentSweeps.provider,
        ...(errors.length > 0
          ? {
              set: {
                sweptUntil: sql`least(${paymentSweeps.sweptUntil}, excluded.swept_until) - interval '1 millisecond'`,
              },
            }
          : {
              set: { sweptUntil },
              setWhere: mark ? eq(paymentSweeps.sweptUntil, mark.sweptUntil) : sql`false`,
            }),
      });
    return { count, errors };
  }

  /**
   * 入力が済んだのに品が付かない注文を、決済会社に確かめる。
   * 「済んだ」は買う人の画面から届く印なので、それだけでは知らせない。
   */
  async function checkStuck(provider: PaymentProvider): Promise<unknown[]> {
    const waiting = await db
      .select()
      .from(orders)
      .where(
        and(
          ...[eq(orders.provider, provider.name), eq(orders.isTest, false)],
          ...[inArray(orders.status, ['created', 'canceled']), isNull(orders.paymentCheckedAt)],
          // 品を渡してある分は、heldOrderService が見る。
          ...[isNotNull(orders.providerReference), isNull(orders.heldAt)],
          lt(orders.submittedAt, new Date(Date.now() - STUCK_MS)),
          gt(orders.submittedAt, new Date(Date.now() - KEPT_MS)),
          // 額が違うなどで人に回した支払いは、もう知らせてある。
          notExists(
            db
              .select({ id: providerEvents.eventId })
              .from(providerEvents)
              .where(
                and(
                  eq(providerEvents.orderId, sql`${orders.id}::text`),
                  eq(providerEvents.type, 'payment.succeeded'),
                ),
              ),
          ),
        ),
      )
      // 確かめられない注文が多くても、残りが後回しのままにならないようにする。
      .orderBy(sql`random()`)
      .limit(MAX_ORDERS);
    const errors: unknown[] = [];
    for (const { id, providerReference, paymentSeenAt } of waiting) {
      try {
        const state = await provider.checkoutState(providerReference ?? '');
        if (state === 'open') continue;
        // いま払ったばかりなら、通知はこれから届く。取り直しても付かないと分かるまで待つ。
        if (state !== 'closed' && !paymentSeenAt) {
          await db.update(orders).set({ paymentSeenAt: new Date() }).where(eq(orders.id, id));
          continue;
        }
        if (paymentSeenAt && paymentSeenAt > new Date(Date.now() - 2 * ARRIVE_MS)) continue;
        const alert: OperatorAlert = { kind: 'payment_stuck', orderId: id };
        const isStuck = await db.transaction(async (tx) => {
          const [checked] = await tx
            .update(orders)
            .set({ paymentCheckedAt: new Date() })
            .where(
              and(
                eq(orders.id, id),
                // 聞いている間に品を渡せていたら、知らせない。
                ...[isNull(orders.paymentCheckedAt), isNull(orders.paidAt), isNull(orders.heldAt)],
              ),
            )
            .returning();
          if (!checked || state === 'closed') return false;
          await postAlert(alert, tx);
          return true;
        });
        if (isStuck) await alsoTell(alert);
      } catch (error) {
        errors.push(error);
      }
    }
    return errors;
  }

  return {
    /**
     * 届かなかった通知を取り直し、支払ったのに品が付かない注文を見つける。数分おきに動かす。
     * 同じ通知は1回だけ処理するので、同時に動かしても、あとから通知が届いてもよい。
     */
    async recoverPayments(): Promise<number> {
      let total = 0;
      const failures: unknown[] = [];
      for (const provider of providers) {
        const errors: unknown[] = [];
        try {
          const { count, errors: skipped } = await sweep(provider);
          errors.push(...skipped);
          total += count;
          if (count > 0) {
            await onOperatorAlert({ kind: 'events_recovered', provider: provider.name, count });
          }
          errors.push(...(await checkStuck(provider)));
        } catch (error) {
          errors.push(error);
        }
        if (errors.length > 0) await reportTrouble('recovery_failed', provider.name);
        failures.push(...errors);
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, '取り直せなかった支払いの通知があります');
      }
      return total;
    },
  };
}

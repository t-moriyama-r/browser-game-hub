import {
  and,
  countDistinct,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notExists,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { alias, union, type AnyPgColumn } from 'drizzle-orm/pg-core';
import type { Words } from '@game-api/contracts';
import {
  schema,
  takeLimit,
  type Database,
  type OperatorAlert,
  type Transaction,
} from '@game-api/db';
import { dayStart, today } from './calendar.ts';
import type { CoreContext, LossRule } from './context.ts';
import { ServiceError } from './errors.ts';

const { orders, providerEvents, rateLimits } = schema;

type Order = typeof orders.$inferSelect;
type Rules = Pick<CoreContext, 'lossRule' | 'payoutRules'>;

/** サービス全体の購入を、引き落とす前に1つずつ順番に数えるための番号。会員、開発者、カードの番号より後に取る。 */
const LOSS_LOCK = 7_308;
/** 合計が、上限のこの割合(%)に届いたら、運営に知らせる。 */
const NEAR = [80, 50];
/** 割合の知らせは、合計がその割合より10ポイント下がるまで、出し直さない。 */
const BACK = 10;
const ONCE = { max: 1, seconds: 365 * 24 * 60 * 60 };
/** 断っている知らせは、日本の日付ごとに1回。1日の分は0時に空くので、次の日にまた届いたら、また知らせる。 */
const DAILY = { max: 1, seconds: 2 * 24 * 60 * 60 };
const fullKey = (limit: LossLimit) => `loss:${limit}:full:${today()}`;

/** どの上限に届いたか。total は全体、newcomers は初めての人の合計、today は初めての人の今日の分。 */
export type LossLimit = Extract<OperatorAlert, { kind: 'sales_full' }>['limit'];
type Sums = Record<LossLimit, number>;

/** どの上限に届いたかは、買う人に出さない。 */
export const PAUSED: Words = {
  ja: 'いまは新しい購入を受け付けていません。すでに買ったものは、そのまま使えます',
  en: 'New purchases are paused right now. Anything you bought before still works',
};

export class SalesFullError extends ServiceError {
  readonly limit: LossLimit;

  constructor(limit: LossLimit) {
    super('not_for_sale', PAUSED);
    this.limit = limit;
  }
}

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

/** 申し立てに負けたときに失う額のうち、手数料を除いた分の割合(%)。開発者に振り込む分と、戻らない決済の手数料。 */
const lostPercent = ({ servicePercent, paymentFeePercent }: CoreContext['payoutRules']) =>
  100 - servicePercent + paymentFeePercent;

/** この額の支払いに申し立てが1件来たときに、失う額。 */
const lossOf = (rule: LossRule, rules: Rules['payoutRules'], amount: number) =>
  rule.disputeFee + Math.ceil((amount * lostPercent(rules)) / 100);

/** 引き落としから決めた日数がたち、申し立ても警告もない支払い。1件でもあれば、その会員は初めての人ではない。 */
function goodOrders(
  db: Database | Transaction,
  { knownAfterDays }: LossRule,
  userId: string | AnyPgColumn,
) {
  const known = alias(orders, 'known');
  return db
    .select({ id: known.id })
    .from(known)
    .where(
      and(
        ...[eq(known.userId, userId), eq(known.isTest, false), eq(known.status, 'paid')],
        ...[isNull(known.refundRequestedAt), lte(known.paidAt, daysAgo(knownAfterDays))],
        notExists(
          db
            .select({ id: providerEvents.eventId })
            .from(providerEvents)
            .where(
              and(
                eq(providerEvents.provider, known.provider),
                eq(providerEvents.paymentId, known.paymentId),
                inArray(providerEvents.type, [
                  ...(['payment.fraud_warning', 'payment.disputed'] as const),
                  'payment.dispute_lost',
                ]),
              ),
            ),
        ),
      ),
    );
}

/** まだ申し立ての来るおそれがある支払いで、失うかもしれない額の合計。別に数を持たず、そのつど注文から数える。 */
async function sumLosses(
  db: Database | Transaction,
  rule: LossRule,
  rules: Rules['payoutRules'],
  exceptOrderId?: string,
): Promise<Sums> {
  const since = daysAgo(rule.days);
  const disputed = db
    .select({
      ...{ provider: providerEvents.provider, paymentId: providerEvents.paymentId },
      // 同じ申し立ての知らせは、何度届いても1件。
      disputes: countDistinct(sql`coalesce(${providerEvents.disputeId}, '')`).as('disputes'),
    })
    .from(providerEvents)
    .where(
      and(
        // 負けた知らせでは延ばさない。数えるのは、申し立てが届いた日から。
        eq(providerEvents.type, 'payment.disputed'),
        gte(providerEvents.receivedAt, since),
      ),
    )
    .groupBy(providerEvents.provider, providerEvents.paymentId)
    .as('disputed');
  const shareOf = (percent: number) => sql`ceil(${orders.amount} * ${percent}::numeric / 100)`;
  // 負けた支払いも、注文では返金済みになる。申し立ての知らせが遅れていても、返しただけの分とは数えない。
  const isLost = exists(
    db
      .select({ id: providerEvents.eventId })
      .from(providerEvents)
      .where(
        and(
          eq(providerEvents.provider, orders.provider),
          eq(providerEvents.paymentId, orders.paymentId),
          eq(providerEvents.type, 'payment.dispute_lost'),
        ),
      ),
  );
  const loss = sql`case
    when ${disputed.disputes} is not null
      then ${disputed.disputes} * ${rule.disputeFee}::int + ${shareOf(lostPercent(rules))}
    when ${orders.status} = 'refunded' and ${orders.refundMethod} is null and not ${isLost}
      then ${rule.feeAfterRefund ? rule.disputeFee : 0}::int + ${shareOf(rules.paymentFeePercent)}
    else ${rule.disputeFee}::int + ${shareOf(lostPercent(rules))} end`;
  // 引き落とすと決めて、知らせを待っている分。同時に来た購入が、互いを見落とさないように数える。
  // 断ると決めた分も、枠を放せたと分かるまでは入る。前の回で引き落とせていることがあるので、少なく数えないほうを取る。
  const onTheWay = and(
    ...[inArray(orders.status, ['created', 'canceled']), isNull(orders.paidAt)],
    ...[isNotNull(orders.cardMark), isNull(orders.refusedReason), gte(orders.createdAt, since)],
  );
  // 1つの条件にまとめると、データベースが注文をすべて読んでしまう。
  const counted = union(
    db.select({ id: orders.id }).from(orders).where(gte(orders.paidAt, since)),
    db.select({ id: orders.id }).from(orders).where(onTheWay),
    db
      .select({ id: orders.id })
      .from(orders)
      .innerJoin(
        disputed,
        and(eq(disputed.provider, orders.provider), eq(disputed.paymentId, orders.paymentId)),
      ),
  );
  const isNew = notExists(goodOrders(db, rule, orders.userId));
  const isToday = or(gte(orders.paidAt, dayStart()), onTheWay);
  const sum = (only?: SQL) =>
    sql`coalesce(sum(${loss})${only ? sql` filter (where ${only})` : sql``}, 0)`.mapWith(Number);
  const [row] = await db
    .select({ total: sum(), newcomers: sum(isNew), today: sum(and(isNew, isToday)) })
    .from(orders)
    .leftJoin(
      disputed,
      and(eq(disputed.provider, orders.provider), eq(disputed.paymentId, orders.paymentId)),
    )
    .where(
      and(
        eq(orders.isTest, false),
        exceptOrderId ? ne(orders.id, exceptOrderId) : undefined,
        inArray(orders.id, counted),
      ),
    );
  return row ?? { total: 0, newcomers: 0, today: 0 };
}

const limitsOf = ({ total, newcomers, newcomersPerDay }: LossRule): Sums => ({
  ...{ total, newcomers, today: newcomersPerDay },
});

/**
 * この購入を足すと、どの上限を超えるか。超えなければ null。
 * userId が null なら、まだログインしていないので、全体の上限だけを見る。
 */
async function findFull(
  db: Database | Transaction,
  { lossRule: rule, payoutRules }: Rules,
  { userId, amount, orderId }: { userId: string | null; amount: number; orderId?: string },
): Promise<{ full: LossLimit | null; isNew: boolean; before: Sums; loss: number } | null> {
  if (!rule) return null;
  const isNew = userId !== null && (await goodOrders(db, rule, userId).limit(1)).length === 0;
  const before = await sumLosses(db, rule, payoutRules, orderId);
  const loss = lossOf(rule, payoutRules, amount);
  const limits = limitsOf(rule);
  const counted: LossLimit[] = isNew ? ['total', 'newcomers', 'today'] : ['total'];
  const full = counted.find((name) => before[name] + loss > limits[name]) ?? null;
  return { full, isNew, before, loss };
}

/** 上限に届いていて、この額の購入を受けられないか。 */
export const whyFull = async (
  db: Database | Transaction,
  rules: Rules,
  sale: { userId: string | null; amount: number; orderId?: string },
): Promise<LossLimit | null> => (await findFull(db, rules, sale))?.full ?? null;

/** 注文するときと、支払いの画面を開くときに断る。画面を開いた人どうしは、引き落とす前にもう一度数える。 */
export async function requireRoom(
  db: Database | Transaction,
  rules: Rules,
  sale: { userId: string; amount: number; orderId?: string },
): Promise<void> {
  const full = await whyFull(db, rules, sale);
  if (full) throw new SalesFullError(full);
}

/** 上限に届いて断っていることを、運営に知らせる。買う人が続けて来ても、1日に1回まで。 */
export async function tellFull(
  { db, onOperatorAlert }: Pick<CoreContext, 'db' | 'onOperatorAlert'>,
  limit: LossLimit,
): Promise<void> {
  const key = fullKey(limit);
  if (!(await takeLimit(db, key, DAILY))) return;
  try {
    await onOperatorAlert({ kind: 'sales_full', limit });
  } catch (error) {
    // 知らせを書けなかった。次に断ったときに、もう一度知らせる。
    await db.delete(rateLimits).where(eq(rateLimits.key, key));
    throw error;
  }
}

/** 断ったのが上限のせいなら、運営に知らせてから、そのまま投げ直す。 */
export async function tellIfFull(
  context: Pick<CoreContext, 'db' | 'onOperatorAlert'>,
  error: unknown,
): Promise<never> {
  if (error instanceof SalesFullError) await tellFull(context, error.limit);
  throw error;
}

/**
 * 引き落とす前に、上限に収まるかを1件ずつ順番に見る。alerts は、運営に知らせること。
 * 注文にはカードの印を付けておくこと。引き落とす途中の分として、次の購入が数える。
 */
export async function takeRoom(
  tx: Transaction,
  rules: Rules,
  { id: orderId, userId, amount }: Pick<Order, 'id' | 'userId' | 'amount'>,
): Promise<{ refused: 'sales_full' | null; alerts: OperatorAlert[] }> {
  if (!rules.lossRule) return { refused: null, alerts: [] };
  await tx.execute(sql`select pg_advisory_xact_lock(${LOSS_LOCK})`);
  const found = await findFull(tx, rules, { userId, amount, orderId });
  if (!found) return { refused: null, alerts: [] };
  const { full, isNew, before, loss } = found;
  const alerts: OperatorAlert[] = [];
  if (full) {
    if (await takeLimit(tx, fullKey(full), DAILY)) alerts.push({ kind: 'sales_full', limit: full });
    return { refused: 'sales_full', alerts };
  }
  const limits = limitsOf(rules.lossRule);
  for (const limit of ['total', 'newcomers'] as const) {
    const sum = before[limit] + (isNew || limit === 'total' ? loss : 0);
    const max = limits[limit];
    let isNews = false;
    for (const percent of NEAR) {
      const key = `loss:${limit}:${percent}`;
      // 申し立てや返金の失敗でも合計は増えるので、この購入で超えたかではなく、いま届いているかで見る。
      if (sum * 100 >= max * percent) isNews = (await takeLimit(tx, key, ONCE)) || isNews;
      else if (sum * 100 < max * (percent - BACK))
        await tx.delete(rateLimits).where(eq(rateLimits.key, key));
    }
    if (isNews) alerts.push({ kind: 'loss_near_limit', limit, sum, max });
  }
  return { refused: null, alerts };
}

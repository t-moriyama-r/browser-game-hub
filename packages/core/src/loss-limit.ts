import {
  and,
  countDistinct,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  notExists,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { alias, union, type AnyPgColumn } from 'drizzle-orm/pg-core';
import type { LossView, Words } from '@game-api/contracts';
import type { RiskEvent } from '@game-api/payments';
import {
  schema,
  takeLimit,
  type Database,
  type OperatorAlert,
  type Transaction,
} from '@game-api/db';
import { record } from './audit.ts';
import { dayStart, monthStart, today } from './calendar.ts';
import type { CoreContext, LossRule } from './context.ts';
import { ServiceError } from './errors.ts';
import { paymentKey } from './order-state.ts';

const { orders, providerEvents, rateLimits, serviceStops } = schema;

type Order = typeof orders.$inferSelect;
type Rules = Pick<CoreContext, 'lossRule' | 'payoutRules'>;

/** サービス全体の購入を、引き落とす前に1つずつ順番に数えるための番号。会員、開発者、カードの番号より後に取る。 */
const LOSS_LOCK = 7_308;
/** 申し立てと警告を、1件ずつ順番に数えるための番号。ほかの番号をすべて取ったあとで取る。 */
const REPORT_LOCK = 7_309;
/** 合計が、上限のこの割合(%)に届いたら、運営に知らせる。 */
const NEAR = [80, 50];
/** 割合の知らせは、合計がその割合より10ポイント下がるまで、出し直さない。 */
const BACK = 10;
const ONCE = { max: 1, seconds: 365 * 24 * 60 * 60 };
/** 断っている知らせは、日本の日付ごとに1回。1日の分は0時に空くので、次の日にまた届いたら、また知らせる。 */
const DAILY = { max: 1, seconds: 2 * 24 * 60 * 60 };
/** カード会社から届いた、困った知らせ。 */
const REPORTS = ['payment.fraud_warning', 'payment.disputed'] as const;
const fullKey = (limit: LossLimit) => `loss:${limit}:full:${today()}`;

/** どの上限に届いたか。total は全体、newcomers は初めての人の合計、today は初めての人の今日の分。 */
export type LossLimit = Extract<OperatorAlert, { kind: 'sales_full' }>['limit'];
type Sums = Record<LossLimit, number>;
/** isAdded は、もう開いている枠の残りで買うとき。 */
interface Purchase {
  userId: string | null;
  amount: number;
  orderId?: string;
  isAdded?: boolean;
}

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

/** この購入に申し立てが1件来たときに、失う額。開いている枠に足す購入では、申し立ての手数料はもう数えてある。 */
const lossOf = (
  rule: LossRule,
  rules: Rules['payoutRules'],
  { amount, isAdded = false }: Pick<Purchase, 'amount' | 'isAdded'>,
) => (isAdded ? 0 : rule.disputeFee) + Math.ceil((amount * lostPercent(rules)) / 100);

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
                inArray(providerEvents.type, [...REPORTS, 'payment.dispute_lost']),
              ),
            ),
        ),
      ),
    );
}

/** 初めて買う人か。決まりを渡していなければ、だれも見分けられないので、全員を初めての人とみる。 */
export const isNewcomer = async (
  db: Database | Transaction,
  { lossRule }: Pick<CoreContext, 'lossRule'>,
  userId: string,
): Promise<boolean> =>
  lossRule === null || (await goodOrders(db, lossRule, userId).limit(1)).length === 0;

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
  // 引き落とすと決めて、知らせを待っている分。同時に来た購入が、互いを見落とさないように数える。
  // 断ると決めた分も、枠を放せたと分かるまでは入る。前の回で引き落とせていることがあるので、少なく数えないほうを取る。
  // 品を渡して、引き落とした知らせを待っている分は、いつのものでも数える。
  const onTheWay = or(
    eq(orders.status, 'checking'),
    and(
      ...[inArray(orders.status, ['created', 'canceled']), isNull(orders.paidAt)],
      ...[isNotNull(orders.cardMark), isNull(orders.refusedReason), gte(orders.createdAt, since)],
    ),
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
  // 引き落とす前に取り消した品は、払われていない。全部を取り消した支払いだけ、そのままの額で数える。
  const isReturned = and(
    ...[eq(orders.status, 'refunded'), isNull(orders.refundMethod)],
    sql`not ${isLost}`,
  );
  const amountOf = (only: SQL | undefined) =>
    sql`coalesce(sum(${orders.amount}) filter (where ${only}), 0)`;
  // 申し立ては支払いに来るので、1件の支払いで何品か買っていれば、合わせて1件として数える。
  const sales = db
    .select({
      ...{ userId: orders.userId, disputes: disputed.disputes },
      amount:
        sql`coalesce(nullif(${amountOf(ne(orders.status, 'canceled'))}, 0), sum(${orders.amount}))`.as(
          'amount',
        ),
      returned: amountOf(isReturned).as('returned'),
      isToday: sql<boolean>`bool_or(${or(gte(orders.paidAt, dayStart()), onTheWay)})`.as(
        'is_today',
      ),
    })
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
    )
    .groupBy(paymentKey(), orders.userId, disputed.disputes)
    .as('sales');
  /** 申し立てに負けたときに失う分と、もう返したので手数料だけを失う分。 */
  const loss = sql`case
    when ${sales.disputes} is not null
      then ${sales.disputes} * ${rule.disputeFee}::int + ceil(${sales.amount} * ${lostPercent(rules)}::numeric / 100)
    else case when ${sales.returned} < ${sales.amount} or ${rule.feeAfterRefund} then ${rule.disputeFee}::int else 0 end
      + ceil(((${sales.amount} - ${sales.returned}) * ${lostPercent(rules)}::numeric
        + ${sales.returned} * ${rules.paymentFeePercent}::numeric) / 100) end`;
  const isNew = notExists(goodOrders(db, rule, sales.userId));
  const sum = (only?: SQL) =>
    sql`coalesce(sum(${loss})${only ? sql` filter (where ${only})` : sql``}, 0)`.mapWith(Number);
  const [row] = await db
    .select({ total: sum(), newcomers: sum(isNew), today: sum(and(isNew, sales.isToday)) })
    .from(sales);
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
  { userId, orderId, ...purchase }: Purchase,
): Promise<{ full: LossLimit | null; isNew: boolean; before: Sums; loss: number } | null> {
  if (!rule) return null;
  const isNew = userId !== null && (await isNewcomer(db, { lossRule: rule }, userId));
  const before = await sumLosses(db, rule, payoutRules, orderId);
  const loss = lossOf(rule, payoutRules, purchase);
  const limits = limitsOf(rule);
  const counted: LossLimit[] = isNew ? ['total', 'newcomers', 'today'] : ['total'];
  const full = counted.find((name) => before[name] + loss > limits[name]) ?? null;
  return { full, isNew, before, loss };
}

/** 上限に届いていて、この額の購入を受けられないか。 */
export const whyFull = async (
  db: Database | Transaction,
  rules: Rules,
  sale: Purchase,
): Promise<LossLimit | null> => (await findFull(db, rules, sale))?.full ?? null;

/** 注文するときと、支払いの画面を開くときに断る。画面を開いた人どうしは、引き落とす前にもう一度数える。 */
export async function requireRoom(
  db: Database | Transaction,
  rules: Rules,
  sale: Purchase & { userId: string },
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
  {
    id: orderId,
    userId,
    amount,
    isAdded = false,
  }: Pick<Order, 'id' | 'userId' | 'amount'> & { isAdded?: boolean },
): Promise<{ refused: 'sales_full' | null; alerts: OperatorAlert[] }> {
  if (!rules.lossRule) return { refused: null, alerts: [] };
  await tx.execute(sql`select pg_advisory_xact_lock(${LOSS_LOCK})`);
  const found = await findFull(tx, rules, { userId, amount, orderId, isAdded });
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

/**
 * 今月届いた申し立てと不正利用の警告。申し立てと警告の両方が来た支払いは2件とする。
 * 同じ申し立ての重なりは、最初に届いた月の1件とする。
 */
async function countReports(db: Database | Transaction): Promise<number> {
  const e = providerEvents;
  const start = monthStart();
  const older = alias(e, 'older');
  const [row] = await db
    .select({
      count: countDistinct(sql`(${e.type}, ${e.provider}, ${e.paymentId}, ${e.disputeId})`),
    })
    .from(e)
    .where(
      and(
        // 索引を使えるように、種類は文にそのまま書く。
        sql`${e.type} in ('payment.disputed', 'payment.fraud_warning')`,
        gte(e.receivedAt, start),
        notExists(
          db
            .select({ id: older.eventId })
            .from(older)
            .where(
              and(
                ...[eq(older.type, e.type), eq(older.provider, e.provider)],
                ...[eq(older.paymentId, e.paymentId), lt(older.receivedAt, start)],
                sql`${older.disputeId} is not distinct from ${e.disputeId}`,
              ),
            ),
        ),
      ),
    );
  return row?.count ?? 0;
}

/**
 * 申し立てか警告が届くたびに、今月の件数を数え、決めた件数になっていれば購入を止める。
 * 運営が再開しても、次の1件が届けば、また止まる。同じ申し立てが重ねて届いただけなら、何もしない。
 */
export async function stopAfterReports(
  tx: Transaction,
  { lossRule: rule }: Pick<CoreContext, 'lossRule'>,
  provider: string,
  { id, type, paymentId, disputeId }: Pick<RiskEvent, 'id' | 'type' | 'paymentId' | 'disputeId'>,
): Promise<OperatorAlert[]> {
  if (!rule || !REPORTS.some((one) => one === type)) return [];
  await tx.execute(sql`select pg_advisory_xact_lock(${REPORT_LOCK})`);
  const same = and(
    ...[eq(providerEvents.provider, provider), eq(providerEvents.paymentId, paymentId)],
    ...[eq(providerEvents.type, type), ne(providerEvents.eventId, id)],
    sql`${providerEvents.disputeId} is not distinct from ${disputeId ?? null}`,
  );
  if ((await tx.$count(providerEvents, same)) > 0) return [];
  const reports = await countReports(tx);
  const targets = [
    { target: 'purchases', after: rule.stopAllAfter },
    { target: 'newcomers', after: rule.stopNewcomersAfter },
  ] as const;
  const alerts: OperatorAlert[] = [];
  for (const { target, after } of targets) {
    if (reports < after) continue;
    const stopped = await tx
      .insert(serviceStops)
      .values({ target })
      .onConflictDoNothing()
      .returning();
    // 運営が先に手で止めていても、件数に届いたことは知らせる。
    if (stopped.length === 0 && reports !== after) continue;
    await record(tx, {
      ...{ actor: 'system', action: 'service.stopped' },
      detail: { target, reason: `申し立てか不正利用の警告が、今月${reports}件届いた` },
    });
    alerts.push({ kind: 'service_stopped', target, reports });
  }
  return alerts;
}

export const lossService = ({ db, lossRule, payoutRules }: CoreContext) => ({
  /** いまの合計と上限。上限を置いていなければ null。 */
  async viewLosses(): Promise<LossView | null> {
    if (!lossRule) return null;
    const sums = await sumLosses(db, lossRule, payoutRules);
    const limits = limitsOf(lossRule);
    const of = (limit: LossLimit) => ({ sum: sums[limit], max: limits[limit] });
    const { stopNewcomersAfter, stopAllAfter } = lossRule;
    return {
      ...{ total: of('total'), newcomers: of('newcomers'), today: of('today') },
      reports: { count: await countReports(db), stopNewcomersAfter, stopAllAfter },
    };
  },
});

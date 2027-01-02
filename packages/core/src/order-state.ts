import { and, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { OrderStatus } from '@game-api/contracts';
import { schema, type Transaction } from '@game-api/db';

const { orders } = schema;

type Order = typeof orders.$inferSelect;

/** 同じ支払いを、1つずつ順番に処理するための番号。 */
const PAYMENT_LOCK = 7_304;

/** この支払いの知らせと、この支払いに品を足す購入を、1つずつ順番にする。同時に進むと、互いの書いたものがまだ見えない。 */
export const lockPayment = (tx: Transaction, paymentId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(${PAYMENT_LOCK}, hashtext(${paymentId}))`);

/**
 * どの支払いの注文か。1件の支払いに注文が何件か付くことがあり、決済会社と振込のプログラムには、この番号で伝えてある。
 * table は、SQL をそのまま書くときの、注文の表の名前。
 */
export const paymentKey = (table: SQL = sql`orders`) =>
  sql<string>`coalesce(${table}.hold_id, ${table}.id)`;

/** 品を渡してあり、使える注文。引き落とす前の分も入る。 */
export const DELIVERED: Order['status'][] = ['checking', 'paid'];

/** 一部だけの申し立てに負けて、残りが開発者の売上のままの注文。 */
export const isPartlyReturned = isNotNull(orders.returnedAmount);

/**
 * この注文に、まだ振込に入れていない取り分があるか(台帳では負の額)。もう入れた分は、止められない。
 * 振込のあとで返金し、それを差し引いたあとで届かずに戻った分は、また入れるので、ここに入る。
 * 結合にはしない。結合すると、注文ごとではなく台帳の全部を読む探し方が選ばれて、遅くなることがある。
 */
export const isUnpaid = (orderId: SQL) => sql`(
  select coalesce(sum((
    select sum(e.amount) from ledger_entries e
    where e.transaction_id = t.id and split_part(e.account, ':', 3) = 'unallocated'
      and not exists (select 1 from payout_items i where i.entry_id = e.id)
  )), 0) < 0
  from ledger_transactions t where t.order_id = ${orderId})`;

/**
 * 決まるまで振込を待たせられる注文。一部だけを返した注文は、残りをまだ振り込んでいないときだけ入れる。
 * もう振り込んであれば、残っているのは差し引く分だけなので、待たせずに次の振込から引く。
 */
export const canWait = sql`(${orders.status} = 'paid'
  or (${isPartlyReturned} and ${isUnpaid(sql`orders.id`)}))`;

/**
 * その支払いに、結果のまだ届いていない申し立てがあるか。
 * 列は表の名前を付けて書く。表が1つだけの問い合わせでは、Drizzle が名前を省き、中の表の列と取り違えるため。
 */
export const hasOpenDispute = sql<boolean>`exists (select 1 from provider_events d
  where d.provider = orders.provider and d.payment_id = orders.payment_id
    and d.type = 'payment.disputed'
    and not exists (select 1 from provider_events r
      where r.provider = d.provider and r.payment_id = d.payment_id
        and r.type in ('payment.dispute_won', 'payment.dispute_lost')
        and r.dispute_id is not distinct from d.dispute_id))`;

/** 運営が、代金を返すと決められる注文。一部だけの申し立てに負けた分は、残りを返せる。 */
export const canReturn = ({ status, returnedAmount }: Pick<Order, 'status' | 'returnedAmount'>) =>
  DELIVERED.includes(status) || returnedAmount !== null;

/** canReturn と同じことを、データベースで見る。 */
export const isReturnable = or(inArray(orders.status, DELIVERED), isPartlyReturned);

/** お金を返し終えた注文。引き落とす前に取り消した分も入る。一部だけを返した分は、まだ入らない。 */
export const returned = or(
  and(eq(orders.status, 'refunded'), isNull(orders.returnedAmount)),
  and(eq(orders.status, 'canceled'), isNotNull(orders.heldAt)),
);

/** returned と同じことを、読んだ行で見る。 */
export const isReturned = (order: Pick<Order, 'status' | 'heldAt' | 'returnedAmount'>): boolean =>
  statusFor(order) === 'refunded' && order.returnedAmount === null;

/** since からあとに買ったか。枠を押さえてから引き落とすまでに月や日が替わっても、押さえたときの分として数える。 */
export const isBoughtAfter = (since: Date) =>
  sql`coalesce(${orders.heldAt}, ${orders.paidAt}) >= ${since.toISOString()}::timestamptz`;

/**
 * 上限に数える、買った注文。引き落とす前の分も、申し立ての途中の分も入れる。
 * 品を取り消した注文は、一部だけの申し立てに負けて残りが売上のままでも、返金した注文と同じく数えない。
 */
export const isBoughtSince = (since: Date) =>
  and(inArray(orders.status, [...DELIVERED, 'disputed']), isBoughtAfter(since));

/** 買う人とゲームに見せる状態。引き落とす前でも品は使えるので、支払い済みと同じに見せる。渡したあとで取り消した分は、返金と同じに見せる。 */
export const statusFor = ({ status, heldAt }: Pick<Order, 'status' | 'heldAt'>): OrderStatus => {
  if (status === 'checking') return 'paid';
  return status === 'canceled' && heldAt ? 'refunded' : status;
};

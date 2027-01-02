import { and, eq, inArray, isNotNull, or, sql } from 'drizzle-orm';
import type { OrderStatus } from '@game-api/contracts';
import { schema } from '@game-api/db';

const { orders } = schema;

type Order = typeof orders.$inferSelect;

/** 品を渡してあり、使える注文。引き落とす前の分も入る。 */
export const DELIVERED: Order['status'][] = ['checking', 'paid'];

/** お金を返し終えた注文。引き落とす前に取り消した分も入る。 */
export const returned = or(
  eq(orders.status, 'refunded'),
  and(eq(orders.status, 'canceled'), isNotNull(orders.heldAt)),
);

/** returned と同じことを、読んだ行で見る。 */
export const isReturned = (order: Pick<Order, 'status' | 'heldAt'>): boolean =>
  statusFor(order) === 'refunded';

/** since からあとに買ったか。枠を押さえてから引き落とすまでに月や日が替わっても、押さえたときの分として数える。 */
export const isBoughtAfter = (since: Date) =>
  sql`coalesce(${orders.heldAt}, ${orders.paidAt}) >= ${since.toISOString()}::timestamptz`;

/** 上限に数える、買った注文。引き落とす前の分も、申し立ての途中の分も入れる。 */
export const isBoughtSince = (since: Date) =>
  and(inArray(orders.status, [...DELIVERED, 'disputed']), isBoughtAfter(since));

/** 買う人とゲームに見せる状態。引き落とす前でも品は使えるので、支払い済みと同じに見せる。渡したあとで取り消した分は、返金と同じに見せる。 */
export const statusFor = ({ status, heldAt }: Pick<Order, 'status' | 'heldAt'>): OrderStatus => {
  if (status === 'checking') return 'paid';
  return status === 'canceled' && heldAt ? 'refunded' : status;
};

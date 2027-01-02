import { eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { schema, type Database } from '@game-api/db';

const { cardHolds, orders, providerEvents } = schema;
const LONG_AGO = new Date('2020-01-01T00:00:00Z');

/** ほかのテストで枠を押さえたままの購入を、取り消したことにする。データベースは、ほかのテストと同じ。 */
export async function dropOldHolds(db: Database): Promise<void> {
  await db
    .update(orders)
    .set({ status: 'canceled', refusedReason: 'by_operator' })
    .where(eq(orders.status, 'checking'));
  await db
    .update(cardHolds)
    .set({ status: 'released', amount: 0, currency: 'JPY', closedAt: new Date() })
    .where(inArray(cardHolds.status, ['open', 'closing']));
}

/** ほかのテストの売上を、上限に数えられないほど昔のものにする。 */
export async function forgetSales(db: Database): Promise<void> {
  await dropOldHolds(db);
  await db.update(orders).set({ paidAt: LONG_AGO }).where(isNotNull(orders.paidAt));
  await db.update(orders).set({ cardMark: null }).where(isNull(orders.paidAt));
  await db.update(providerEvents).set({ receivedAt: LONG_AGO });
}

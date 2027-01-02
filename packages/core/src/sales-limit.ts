import { and, desc, eq } from 'drizzle-orm';
import { schema, type Database, type Transaction } from '@game-api/db';

const { auditLogs } = schema;

/** 月の上限を、最後に変えたのが運営か。手で決めた額は、振込が終わっても自動では動かさない。 */
export async function isLimitByHand(
  db: Database | Transaction,
  developerId: string,
): Promise<boolean> {
  const changed = await db.query.auditLogs.findFirst({
    where: and(
      eq(auditLogs.developerId, developerId),
      eq(auditLogs.action, 'developer.sales_limit_changed'),
    ),
    orderBy: desc(auditLogs.createdAt),
  });
  return changed !== undefined && changed.actor !== 'system';
}

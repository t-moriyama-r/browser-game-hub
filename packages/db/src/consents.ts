import type { Database, Transaction } from './index.ts';
import { consents } from './schema.ts';

/** 規約に同意したことを残す。同じ版は、最初の1回だけを残す。 */
export async function recordConsent(
  db: Database | Transaction,
  consent: Pick<typeof consents.$inferInsert, 'userId' | 'role' | 'version'>,
): Promise<void> {
  await db.insert(consents).values(consent).onConflictDoNothing();
}

import { and, eq, exists, gte, isNull, ne } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { schema, type Database, type Transaction } from '@game-api/db';

const { gamePages } = schema;

/** gamePages の行のゲームとは別に、since のあとで開け、いまも開けているゲーム。 */
export function openedElsewhere(db: Database | Transaction, since: Date) {
  const others = alias(gamePages, 'others');
  return db
    .select({ id: others.gameId })
    .from(others)
    .where(
      and(
        ...[ne(others.gameId, gamePages.gameId), isNull(others.failedAt)],
        gte(others.lookedAt, since),
      ),
    );
}

/** このゲームを since に開けなかったあとでも、別のゲームは開けているか。開けていなければ、こちらの故障かもしれない。 */
export async function isItsOwnFault(
  db: Database | Transaction,
  gameId: string,
  since: Date,
): Promise<boolean> {
  const mine = eq(gamePages.gameId, gameId);
  return (await db.$count(gamePages, and(mine, exists(openedElsewhere(db, since))))) > 0;
}

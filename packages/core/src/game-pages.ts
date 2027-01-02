import { and, eq, exists, gte, isNull, ne } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { schema, type Database, type Transaction } from '@game-api/db';

const { gamePages } = schema;
const HOUR = 60 * 60_000;
/** 毎日の見回りは、どのゲームも1日に1回見る。見る順番で少しずれる分も待つ。 */
const LATELY = 26 * HOUR;

/**
 * gamePages の行のゲームとは別に、このところ開けたゲーム。
 * 1つもなければ、こちらの故障かもしれないので、開けないことをゲームのせいにしない。
 */
export function openedElsewhere(db: Database | Transaction, now: Date) {
  const others = alias(gamePages, 'others');
  return db
    .select({ id: others.gameId })
    .from(others)
    .where(
      and(
        ...[ne(others.gameId, gamePages.gameId), isNull(others.failedAt)],
        gte(others.lookedAt, new Date(now.getTime() - LATELY)),
      ),
    );
}

/** このゲームは開けなくても、別のゲームは開けているか。 */
export async function isItsOwnFault(db: Database | Transaction, gameId: string): Promise<boolean> {
  return (
    (await db.$count(
      gamePages,
      and(eq(gamePages.gameId, gameId), exists(openedElsewhere(db, new Date()))),
    )) > 0
  );
}

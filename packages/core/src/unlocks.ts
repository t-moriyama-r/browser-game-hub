import { and, eq, inArray } from 'drizzle-orm';
import { schema, type Database, type ProductDefinition, type Transaction } from '@game-api/db';
import { ownedItemIds } from './items.ts';

const { items } = schema;

export const definitionItemIds = (definition: ProductDefinition) =>
  (definition.kind === 'grant' ? definition.grants : definition.odds).map((e) => e.itemId);

/** 一度だけ買えばよい商品か。減らない品だけが必ず付くものを指す。 */
export async function isUnlock(
  db: Database | Transaction,
  definition: ProductDefinition,
): Promise<boolean> {
  if (definition.kind !== 'grant') return false;
  const consumables = await db
    .select({ id: items.id })
    .from(items)
    .where(and(inArray(items.id, definitionItemIds(definition)), eq(items.consumable, true)));
  return consumables.length === 0;
}

export async function ownsUnlock(
  db: Database | Transaction,
  playerId: string,
  definition: ProductDefinition,
): Promise<boolean> {
  if (!(await isUnlock(db, definition))) return false;
  const owned = await ownedItemIds(db, playerId);
  return definitionItemIds(definition).every((id) => owned.has(id));
}

import { isDeepStrictEqual } from 'node:util';
import { and, asc, desc, eq, inArray, notInArray } from 'drizzle-orm';
import {
  catalogInputSchema,
  toRate,
  type Catalog,
  type CatalogInput,
  type ProductInput,
  type ProductView,
} from '@game-api/contracts';
import { schema, type Database, type ProductDefinition, type Transaction } from '@game-api/db';
import type { CoreContext } from './context.ts';
import { ServiceError, notFound, one } from './errors.ts';
import { requirePayable, toPriceView } from './pricing.ts';

const { games, items, products, productVersions } = schema;

type ProductVersion = typeof productVersions.$inferSelect;
type ItemNames = Map<string, { key: string; name: string }>;

export function catalogService(context: CoreContext) {
  const { db, allowConsumables } = context;

  async function listProducts(gameId: string): Promise<ProductView[]> {
    const rows = await db
      .selectDistinctOn([products.key], { key: products.key, version: productVersions })
      .from(products)
      .innerJoin(productVersions, eq(productVersions.productId, products.id))
      .where(and(eq(products.gameId, gameId), eq(products.active, true)))
      .orderBy(asc(products.key), desc(productVersions.version));
    const names = await loadItemNames(db, gameId);
    return rows.map(({ key, version }) => toProductView(context, key, version, names));
  }

  return {
    listProducts,

    /**
     * ゲームの商品設定を、送られた内容に置き換える。同じ内容なら何も変わらない。
     * 設定に無くなった商品は販売を止めるだけで、買った人の権利は残る。
     */
    async putCatalog(
      developerId: string,
      gameId: string,
      input: CatalogInput,
    ): Promise<ProductView[]> {
      const parsed = catalogInputSchema.safeParse(input);
      if (!parsed.success) {
        throw new ServiceError(
          'invalid_request',
          '商品の設定に誤りがあります',
          parsed.error.issues,
        );
      }
      const catalog = parsed.data;
      if (!allowConsumables) rejectConsumables(catalog);

      await db.transaction(async (tx) => {
        // 同じゲームの設定が同時に届いたときに、版の番号が重ならないようにする。
        const [game] = await tx
          .select({ id: games.id })
          .from(games)
          .where(and(eq(games.id, gameId), eq(games.developerId, developerId)))
          .for('no key update');
        if (!game) throw notFound('ゲーム');

        const itemIds = await saveItems(tx, gameId, catalog);
        await saveProducts(tx, context, gameId, catalog, itemIds);
      });
      return listProducts(gameId);
    },
  };
}

function rejectConsumables(catalog: Catalog): void {
  const consumables = Object.entries(catalog.items).filter(([, item]) => item.consumable);
  if (consumables.length > 0) {
    throw new ServiceError('invalid_request', '使うと減るアイテムは、まだ登録できません', {
      items: consumables.map(([key]) => key),
    });
  }
}

async function saveItems(
  tx: Transaction,
  gameId: string,
  catalog: Catalog,
): Promise<Map<string, string>> {
  const existing = await tx.select().from(items).where(eq(items.gameId, gameId));
  const byKey = new Map(existing.map((item) => [item.key, item]));

  for (const [key, input] of Object.entries(catalog.items)) {
    const item = byKey.get(key);
    if (!item) {
      byKey.set(
        key,
        one(
          await tx
            .insert(items)
            .values({ gameId, key, ...input })
            .returning(),
        ),
      );
    } else if (item.consumable !== input.consumable) {
      throw new ServiceError(
        'conflict',
        `アイテム ${key} の consumable は後から変えられません。別のキーで登録してください`,
      );
    } else if (item.name !== input.name) {
      await tx.update(items).set({ name: input.name }).where(eq(items.id, item.id));
    }
  }
  return new Map([...byKey].map(([key, item]) => [key, item.id]));
}

async function saveProducts(
  tx: Transaction,
  context: CoreContext,
  gameId: string,
  catalog: Catalog,
  itemIds: Map<string, string>,
): Promise<void> {
  const keys = Object.keys(catalog.products);
  await tx
    .update(products)
    .set({ active: false })
    .where(
      and(
        eq(products.gameId, gameId),
        keys.length > 0 ? notInArray(products.key, keys) : undefined,
      ),
    );

  for (const [key, input] of Object.entries(catalog.products)) {
    const product = one(
      await tx
        .insert(products)
        .values({ gameId, key })
        .onConflictDoUpdate({ target: [products.gameId, products.key], set: { active: true } })
        .returning(),
    );
    const current = await latestVersion(tx, product.id);
    const next = {
      name: input.name,
      currency: 'JPY' as const,
      definition: toDefinition(input, itemIds),
    };
    const unchanged =
      current !== undefined &&
      isDeepStrictEqual(next, {
        name: current.name,
        currency: current.currency,
        definition: current.definition,
      });
    requirePayable(context, key, next.definition);
    if (!unchanged) {
      await tx
        .insert(productVersions)
        .values({ productId: product.id, version: (current?.version ?? 0) + 1, ...next });
    }
  }
}

/** アイテムは ID の順に並べる。送られた順番だけが違う設定を、同じ内容とみなすため。 */
function toDefinition(input: ProductInput, itemIds: Map<string, string>): ProductDefinition {
  const sorted = (values: Record<string, number>) =>
    Object.entries(values)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, value]) => {
        const itemId = itemIds.get(key);
        if (itemId === undefined) throw new Error(`unknown item: ${key}`);
        return { itemId, value };
      });
  if ('odds' in input) {
    return {
      kind: 'gacha',
      pay: input.pay,
      options: Object.entries(input.prices)
        .map(([draws, amount]) => ({ draws: Number(draws), amount }))
        .sort((a, b) => a.draws - b.draws),
      odds: sorted(input.odds).map(({ itemId, value }) => ({ itemId, rate: toRate(value) })),
    };
  }
  return {
    kind: 'grant',
    pay: input.pay,
    amount: input.price,
    grants: sorted(input.grants ?? {}).map(({ itemId, value }) => ({ itemId, quantity: value })),
  };
}

export async function latestVersion(
  tx: Database | Transaction,
  productId: string,
): Promise<ProductVersion | undefined> {
  const [version] = await tx
    .select()
    .from(productVersions)
    .where(eq(productVersions.productId, productId))
    .orderBy(desc(productVersions.version))
    .limit(1);
  return version;
}

export async function loadItemNames(
  db: Database | Transaction,
  gameId: string,
  ids?: string[],
): Promise<ItemNames> {
  const rows = await db
    .select({ id: items.id, key: items.key, name: items.name })
    .from(items)
    .where(and(eq(items.gameId, gameId), ids ? inArray(items.id, ids) : undefined));
  return new Map(rows.map(({ id, key, name }) => [id, { key, name }]));
}

export function toProductView(
  context: Pick<CoreContext, 'coins' | 'providers'>,
  id: string,
  { name, currency, definition }: ProductVersion,
  names: ItemNames,
): ProductView {
  const label = (itemId: string) => {
    const item = names.get(itemId);
    if (!item) throw new Error(`unknown item: ${itemId}`);
    return { id: item.key, name: item.name };
  };
  if (definition.kind === 'grant') {
    return {
      ...{ id, name, currency, kind: 'grant' },
      ...toPriceView(context, definition.pay, definition.amount),
      grants: definition.grants.map((g) => ({ ...label(g.itemId), count: g.quantity })),
    };
  }
  return {
    ...{ id, name, currency, kind: 'gacha' },
    options: definition.options.map(({ draws, amount }) => ({
      draws,
      ...toPriceView(context, definition.pay, amount),
    })),
    odds: definition.odds.map(({ itemId, rate }) => ({ ...label(itemId), percent: rate / 1_000 })),
  };
}

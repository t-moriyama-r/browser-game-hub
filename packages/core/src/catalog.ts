import { isDeepStrictEqual } from 'node:util';
import { and, asc, desc, eq, inArray, notInArray } from 'drizzle-orm';
import {
  catalogInputSchema,
  type Catalog,
  type CatalogInput,
  type ProductInput,
  type ProductView,
} from '@hub/contracts';
import { schema, type Database, type ProductDefinition, type Transaction } from '@hub/db';
import type { CoreContext } from './context.ts';
import { HubError, notFound, one } from './errors.ts';

const { games, items, products, productVersions } = schema;

type ProductVersion = typeof productVersions.$inferSelect;
type ItemNames = Map<string, { key: string; name: string }>;

export function catalogService({ db, allowConsumables }: CoreContext) {
  async function listProducts(gameId: string): Promise<ProductView[]> {
    const rows = await db
      .selectDistinctOn([products.key], { key: products.key, version: productVersions })
      .from(products)
      .innerJoin(productVersions, eq(productVersions.productId, products.id))
      .where(and(eq(products.gameId, gameId), eq(products.active, true)))
      .orderBy(asc(products.key), desc(productVersions.version));
    const names = await loadItemNames(db, gameId);
    return rows.map(({ key, version }) => toProductView(key, version, names));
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
        throw new HubError('invalid_request', '商品の設定に誤りがあります', parsed.error.issues);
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
        await saveProducts(tx, gameId, catalog, itemIds);
      });
      return listProducts(gameId);
    },
  };
}

function rejectConsumables(catalog: Catalog): void {
  const consumables = Object.entries(catalog.items).filter(([, item]) => item.consumable);
  if (consumables.length > 0) {
    throw new HubError('invalid_request', '使うと減るアイテムは、まだ登録できません', {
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
      throw new HubError(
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
      amount: input.price,
      currency: 'JPY' as const,
      definition: toDefinition(input, itemIds),
    };
    const unchanged =
      current !== undefined &&
      isDeepStrictEqual(next, {
        name: current.name,
        amount: current.amount,
        currency: current.currency,
        definition: current.definition,
      });
    if (!unchanged) {
      await tx
        .insert(productVersions)
        .values({ productId: product.id, version: (current?.version ?? 0) + 1, ...next });
    }
  }
}

/** アイテムはキーの順に並べる。送られた順番だけが違う設定を、同じ内容とみなすため。 */
function toDefinition(input: ProductInput, itemIds: Map<string, string>): ProductDefinition {
  const sorted = (values: Record<string, number>) =>
    Object.entries(values)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, value]) => {
        const itemId = itemIds.get(key);
        if (itemId === undefined) throw new Error(`unknown item: ${key}`);
        return { itemId, value };
      });
  return 'odds' in input
    ? {
        kind: 'gacha',
        draws: input.draws,
        odds: sorted(input.odds).map(({ itemId, value }) => ({ itemId, weight: value })),
      }
    : {
        kind: 'grant',
        grants: sorted(input.grants).map(({ itemId, value }) => ({ itemId, quantity: value })),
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

export function toProductView(key: string, version: ProductVersion, names: ItemNames): ProductView {
  const label = (itemId: string) => {
    const item = names.get(itemId);
    if (!item) throw new Error(`unknown item: ${itemId}`);
    return { item: item.key, name: item.name };
  };
  const base = {
    key,
    name: version.name,
    price: version.amount,
    currency: version.currency,
  };
  const { definition } = version;
  if (definition.kind === 'grant') {
    return {
      ...base,
      kind: 'grant',
      grants: definition.grants.map((g) => ({ ...label(g.itemId), quantity: g.quantity })),
    };
  }
  const totalWeight = sumWeights(definition.odds);
  return {
    ...base,
    kind: 'gacha',
    draws: definition.draws,
    odds: definition.odds.map(({ itemId, weight }) => ({
      ...label(itemId),
      weight,
      totalWeight,
      percent: formatPercent(weight, totalWeight),
    })),
  };
}

export const sumWeights = (odds: { weight: number }[]) =>
  odds.reduce((total, { weight }) => total + weight, 0);

export function formatPercent(weight: number, total: number): string {
  const percent = (weight / total) * 100;
  // 当たる可能性があるものを「0%」とは表示しない。
  if (percent < 0.0001) return '0.0001%未満';
  return `${Number(percent.toFixed(4))}%`;
}

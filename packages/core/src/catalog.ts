import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { and, asc, desc, eq, inArray, notInArray, sql } from 'drizzle-orm';
import {
  catalogInputSchema,
  PAGE_PROBLEMS,
  PLAN_DRAWS,
  PLAN_PROBLEMS,
  toRate,
  type Catalog,
  type CatalogInput,
  type ItemData,
  type ProductInput,
  type OwnItemView,
  type OwnProductView,
  type PlanProduct,
  type ProductView,
  type SaleProduct,
  type SaveProductInput,
} from '@game-api/contracts';
import { schema, type Database, type ProductDefinition, type Transaction } from '@game-api/db';
import { askFor } from './errands.ts';
import { actorOf, record, type DeveloperActor } from './audit.ts';
import type { CoreContext } from './context.ts';
import { requireOwnGame } from './developers.ts';
import { postToDeveloper } from './mails.ts';
import { ServiceError, notFound, one } from './errors.ts';
import { requestCheck } from './check-queue.ts';
import { renewKeys } from './guides.ts';
import { saveItemData } from './item-data.ts';
import { requireNames } from './names.ts';
import { requirePayable, toPriceView } from './pricing.ts';
import { definitionItemIds } from './unlocks.ts';

const { games, items, products, productVersions } = schema;

type ProductVersion = typeof productVersions.$inferSelect;
/** 変わった商品と、新しい版。販売をやめたら null。価格と割合は、その版の行を見れば分かる。 */
interface CatalogChange {
  product: string;
  version: number | null;
}
type ItemNames = Map<string, { key: string; name: string }>;

export function catalogService(context: CoreContext) {
  const { db, allowConsumables } = context;

  /** 確認の画面に出す、売っている商品。 */
  async function saleProducts(
    gameId: string,
    from: Database | Transaction = db,
  ): Promise<SaleProduct[]> {
    const rows = await from
      .selectDistinctOn([products.key], {
        ...{ key: products.key, effect: products.effect, version: productVersions },
      })
      .from(products)
      .innerJoin(productVersions, eq(productVersions.productId, products.id))
      .where(and(eq(products.gameId, gameId), eq(products.active, true)))
      .orderBy(asc(products.key), desc(productVersions.version));
    const names = await loadItemNames(from, gameId);
    return rows.map(({ key, effect, version }) => {
      const view = toProductView(context, key, version, names);
      const common = { id: key, name: view.name, effect, isNew: false };
      if (view.kind === 'grant')
        return { ...common, kind: 'grant', price: view.price, grants: view.grants };
      const options = view.options.map(({ draws, price }) => ({ draws, price }));
      return { ...common, kind: 'gacha', price: null, options, prizes: view.odds };
    });
  }

  /** 画面に出したあとで、商品が変わっていないか。見ていない値段では売り始めない。 */
  async function requireShown(
    gameId: string,
    shown: object[],
    fresh: PlanProduct[],
    from: Database | Transaction = db,
  ): Promise<void> {
    const keys = await productKeys(gameId, from);
    const isSame = isDeepStrictEqual(shown, await saleProducts(gameId, from));
    if (!isSame || fresh.some(({ id }) => keys.has(id))) throw changedSince();
  }

  /** 販売を止めた商品も含めた、登録してある商品の ID。 */
  async function productKeys(
    gameId: string,
    from: Database | Transaction = db,
  ): Promise<Set<string>> {
    const rows = await from
      .select({ key: products.key })
      .from(products)
      .where(eq(products.gameId, gameId));
    return new Set(rows.map(({ key }) => key));
  }

  async function takenItems(
    gameId: string,
    from: Database | Transaction = db,
  ): Promise<Set<string>> {
    const rows = await from.select({ key: items.key }).from(items).where(eq(items.gameId, gameId));
    return new Set(rows.map(({ key }) => key));
  }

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

  /** 自分のゲームの設定を1つずつ順に変え、変わったことを記録して知らせる。 */
  async function change(
    actor: DeveloperActor,
    gameId: string,
    work: (tx: Transaction) => Promise<CatalogChange[]>,
  ): Promise<ProductView[]> {
    const { developerId } = actor;
    await db.transaction(async (tx) => {
      // 同じゲームの設定が同時に届いたときに、版の番号が重ならないようにする。
      const [game] = await tx
        .select({ id: games.id })
        .from(games)
        .where(and(eq(games.id, gameId), eq(games.developerId, developerId)))
        .for('no key update');
      if (!game) throw notFound('ゲーム');
      const changes = await work(tx);
      askFor('guides');
      if (changes.length > 0) {
        // 前に見つかった直す所は、商品が変わると当てはまらないことがある。確認の画面を開けば、また見つかる。
        await tx
          .update(games)
          .set({ planProblem: null })
          .where(
            and(
              eq(games.id, gameId),
              notInArray(sql`${games.planProblem}->>'code'`, [...PAGE_PROBLEMS]),
            ),
          );
        // まだテスト購入の済んでいない商品は、この仕事では見ない。済んだときに、あらためて頼む。
        await requestCheck(tx, context, gameId, 'sale');
        await record(tx, {
          ...{ actor: actorOf(actor), action: 'game.catalog_changed', developerId, gameId },
          detail: { changes },
        });
        // 鍵が漏れて書き換えられたときに、開発者が気づけるようにする。管理画面で本人が変えた分は送らない。
        if (actor.keyId) {
          const products = changes.map(({ product }) => product);
          await postToDeveloper(
            tx,
            gameId,
            (gameName) => ({ kind: 'catalog_changed', gameName, products }),
            `catalog_changed:${randomUUID()}`,
          );
        }
      }
    });
    return listProducts(gameId);
  }

  function parse(input: CatalogInput): Catalog {
    const parsed = catalogInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new ServiceError(
        'invalid_request',
        { ja: '商品の設定に誤りがあります', en: 'The product settings are not valid' },
        parsed.error.issues,
      );
    }
    const { items: labels, products: sold } = parsed.data;
    requireNames([...Object.values(labels), ...Object.values(sold)].map(({ name }) => name));
    if (!allowConsumables) rejectConsumables(parsed.data);
    return parsed.data;
  }

  return {
    listProducts,
    saleProducts,
    productKeys,
    requireShown,
    takenItems,

    /**
     * 画面に出した内容で売り始める。known は登録してある商品、fresh は足す商品。
     * 本人が見て決めたので、テスト購入を待たずに品の確認を始める。
     */
    async sellAsShown(
      actor: DeveloperActor,
      gameId: string,
      { known, fresh }: { known: object[]; fresh: PlanProduct[] },
    ): Promise<ProductView[]> {
      const catalog = parse(toCatalog(fresh));
      return change(actor, gameId, async (tx) => {
        await requireShown(gameId, known, fresh, tx);
        const taken = await takenItems(gameId, tx);
        if (Object.keys(catalog.items).some((id) => taken.has(id)))
          throw new ServiceError('conflict', PLAN_PROBLEMS.same_id);
        const saved = await saveItems(tx, context, gameId, catalog);
        const changes = await saveProducts(tx, context, gameId, catalog, saved);
        for (const { id, effect } of fresh) {
          await tx
            .update(products)
            .set({ effect })
            .where(and(eq(products.gameId, gameId), eq(products.key, id)));
        }
        await tx
          .update(products)
          .set({ confirmedAt: new Date() })
          .where(and(eq(products.gameId, gameId), eq(products.active, true)));
        await renewKeys(tx, context, gameId);
        // 商品が前のままなら、変わったことの知らせからは始まらない。
        if (changes.length === 0) await requestCheck(tx, context, gameId, 'sale');
        return changes;
      });
    },

    /**
     * ゲームの商品設定を、送られた内容に置き換える。同じ内容なら何も変わらない。
     * 設定に無くなった商品は販売を止めるだけで、買った人の権利は残る。
     */
    async putCatalog(
      actor: DeveloperActor,
      gameId: string,
      input: CatalogInput,
    ): Promise<ProductView[]> {
      const catalog = parse(input);
      return change(actor, gameId, async (tx) => {
        const saved = await saveItems(tx, context, gameId, catalog);
        const kept = Object.keys(catalog.products);
        const changes = [
          ...(await stopSelling(tx, gameId, (key) => !kept.includes(key))),
          ...(await saveProducts(tx, context, gameId, catalog, saved)),
          ...(await renewSharing(tx, gameId, kept, saved)),
        ];
        return [...changes, ...(await renewRenamed(tx, gameId, saved, changes))];
      });
    },

    /** 商品を1つだけ登録するか、書き換える。ほかの商品には触れない。 */
    async putProduct(
      actor: DeveloperActor,
      gameId: string,
      productKey: string,
      { items: labels = {}, product }: SaveProductInput,
    ): Promise<ProductView[]> {
      const catalog = parse({ items: labels, products: { [productKey]: product } });
      return change(actor, gameId, async (tx) => {
        const saved = await saveItems(tx, context, gameId, catalog);
        const changes = [
          ...(await saveProducts(tx, context, gameId, catalog, saved)),
          ...(await renewSharing(tx, gameId, [productKey], saved)),
        ];
        return [...changes, ...(await renewRenamed(tx, gameId, saved, changes))];
      });
    },

    /** 開発者が見る一覧。販売を止めた商品も入る。 */
    async listOwnProducts(
      developerId: string,
      gameId: string,
    ): Promise<(ProductView & Pick<OwnProductView, 'active'>)[]> {
      await requireOwnGame(db, developerId, gameId);
      const rows = await db.query.products.findMany({
        where: eq(products.gameId, gameId),
        orderBy: asc(products.createdAt),
      });
      const names = await loadItemNames(db, gameId);
      const views = await Promise.all(
        rows.map(async ({ id, key, active }) => {
          const version = await latestVersion(db, id);
          if (!version) return undefined;
          return { ...toProductView(context, key, version, names), active };
        }),
      );
      return views.filter((view) => view !== undefined);
    },

    /** ゲームの品を、商品から外したものも含めてすべて返す。 */
    async listGameItems(developerId: string, gameId: string): Promise<OwnItemView[]> {
      await requireOwnGame(db, developerId, gameId);
      return db
        .select({ id: items.key, name: items.name, data: items.data })
        .from(items)
        .where(eq(items.gameId, gameId))
        .orderBy(asc(items.key)) as Promise<OwnItemView[]>;
    },

    /** 止めた商品を、同じ内容でもう一度売る。 */
    async resumeProduct(
      actor: DeveloperActor,
      gameId: string,
      productKey: string,
    ): Promise<ProductView[]> {
      return change(actor, gameId, async (tx) => {
        const [product] = await tx
          .update(products)
          .set({ active: true })
          .where(
            and(
              ...[eq(products.gameId, gameId), eq(products.key, productKey)],
              eq(products.active, false),
            ),
          )
          .returning();
        const version = product && (await latestVersion(tx, product.id));
        if (!version) throw notFound('止めた商品');
        requirePayable(context, productKey, version.definition);
        return [{ product: productKey, version: version.version }];
      });
    },

    /** 販売を止める。買った人の権利は残り、同じ ID で登録し直すと、また売れる。 */
    async stopProduct(
      actor: DeveloperActor,
      gameId: string,
      productKey: string,
    ): Promise<ProductView[]> {
      return change(actor, gameId, async (tx) => {
        const stopped = await stopSelling(tx, gameId, (key) => key === productKey);
        if (stopped.length === 0) throw notFound('商品');
        return stopped;
      });
    },
  };
}

export const changedSince = () =>
  new ServiceError('conflict', {
    ja: '画面を開いたあとに、登録が変わりました。新しい内容を見て、もう一度押してください',
    en: 'The settings changed after this screen was opened. Check the new content and press again',
  });

/** 売る内容の商品を、登録するときの形にする。引く回数と値段は、1回の値段から決める。 */
function toCatalog(fresh: PlanProduct[]): CatalogInput {
  const prizes = fresh.flatMap((product) => (product.kind === 'gacha' ? product.prizes : []));
  return {
    items: Object.fromEntries(prizes.map(({ id, name }) => [id, { name }])),
    products: Object.fromEntries(
      fresh.map((product): [string, ProductInput] => {
        const { id, name, price } = product;
        if (product.kind === 'grant') return [id, { name, price }];
        const prices = Object.fromEntries(PLAN_DRAWS.map((draws) => [draws, draws * price]));
        const odds = Object.fromEntries(product.prizes.map((prize) => [prize.id, prize.percent]));
        return [id, { name, prices, odds }];
      }),
    ),
  };
}

function rejectConsumables(catalog: Catalog): void {
  const consumables = Object.entries(catalog.items).filter(([, item]) => item.consumable);
  if (consumables.length > 0) {
    throw new ServiceError(
      'invalid_request',
      {
        ja: '使うと減るアイテムは、まだ登録できません',
        en: 'Items that are used up cannot be registered yet',
      },
      {
        items: consumables.map(([key]) => key),
      },
    );
  }
}

interface SavedItems {
  /** 開発者が付けた ID から、行の番号。 */
  itemIds: Map<string, string>;
  /** 行の番号ごとの、いまの性能。 */
  data: Map<string, ItemData>;
  /** 性能の変わった品の、行の番号。 */
  changed: Set<string>;
  /** 名前の変わった品の、行の番号。 */
  renamed: Set<string>;
}

async function saveItems(
  tx: Transaction,
  context: CoreContext,
  gameId: string,
  catalog: Catalog,
): Promise<SavedItems> {
  const existing = await tx.select().from(items).where(eq(items.gameId, gameId));
  const byKey = new Map(existing.map((item) => [item.key, item]));
  const renamed = new Set<string>();

  for (const [key, input] of Object.entries(catalog.items)) {
    const item = byKey.get(key);
    if (!item) {
      byKey.set(
        key,
        one(
          await tx
            .insert(items)
            .values({ gameId, key, name: input.name, consumable: input.consumable })
            .returning(),
        ),
      );
    } else if (item.consumable !== input.consumable) {
      throw new ServiceError('conflict', {
        ja: `アイテム ${key} の consumable は後から変えられません。別のキーで登録してください`,
        en: `consumable cannot be changed later for item ${key}. Register it under a different key`,
      });
    } else if (item.name !== input.name) {
      await tx.update(items).set({ name: input.name }).where(eq(items.id, item.id));
      askFor('marks');
      renamed.add(item.id);
    }
  }
  // 省いた品の性能は、そのまま残す。同じ品を別の商品にも付けたときに、買った人の性能が消えないようにする。
  const given = Object.entries(catalog.items).flatMap(([key, { data }]) => {
    if (data === undefined) return [];
    return [[key, data && Object.keys(data).length > 0 ? data : undefined] as const];
  });
  const { data, changed } = await saveItemData(tx, context, gameId, new Map(given));
  const itemIds = new Map([...byKey].map(([key, item]) => [key, item.id]));
  const idOf = (key: string) => itemIds.get(key) ?? key;
  return {
    itemIds,
    data: new Map([...data].map(([key, own]) => [idOf(key), own])),
    changed: new Set(changed.map(idOf)),
    renamed,
  };
}

async function sellingKeys(tx: Transaction, gameId: string): Promise<string[]> {
  const rows = await tx
    .select({ key: products.key })
    .from(products)
    .where(and(eq(products.gameId, gameId), eq(products.active, true)))
    .orderBy(asc(products.key));
  return rows.map(({ key }) => key);
}

async function stopSelling(
  tx: Transaction,
  gameId: string,
  matches: (key: string) => boolean,
): Promise<CatalogChange[]> {
  const stopped = (await sellingKeys(tx, gameId)).filter(matches);
  if (stopped.length > 0) {
    await tx
      .update(products)
      .set({ active: false })
      .where(and(eq(products.gameId, gameId), inArray(products.key, stopped)));
  }
  return stopped.map((product) => ({ product, version: null }));
}

async function saveProducts(
  tx: Transaction,
  context: CoreContext,
  gameId: string,
  catalog: Catalog,
  { itemIds, data }: SavedItems,
): Promise<CatalogChange[]> {
  const before = new Set(await sellingKeys(tx, gameId));
  const changes: CatalogChange[] = [];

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
      definition: withData(toDefinition(input, itemIds), data),
    };
    const unchanged =
      current !== undefined &&
      isDeepStrictEqual(next, {
        name: current.name,
        currency: current.currency,
        definition: current.definition,
      });
    requirePayable(context, key, next.definition);
    const version = unchanged ? current.version : (current?.version ?? 0) + 1;
    if (!unchanged) {
      await tx.insert(productVersions).values({ productId: product.id, version, ...next });
    }
    if (current && product.effect !== null && !isSameGoods(current, next)) {
      await tx.update(products).set({ effect: null }).where(eq(products.id, product.id));
    }
    if (!unchanged || !before.has(key)) changes.push({ product: key, version });
  }
  return changes;
}

type Goods = Pick<ProductVersion, 'name' | 'definition'>;
/** 値段のほかは同じか。違えば、前に書いた「買うとどうなるか」は当てはまらない。 */
const isSameGoods = (a: Goods, b: Goods): boolean => {
  const goodsOf = ({ name, definition }: Goods) => [
    name,
    definition.kind === 'grant' ? definition.grants : definition.odds.map(({ itemId }) => itemId),
    definition.data,
  ];
  return isDeepStrictEqual(goodsOf(a), goodsOf(b));
};

/** 性能を変えたときも、新しい版にする。性能のない商品は、前と同じ形のままにする。 */
function withData(before: ProductDefinition, known: Map<string, ItemData>): ProductDefinition {
  const definition = { ...before };
  delete definition.data;
  const data = definitionItemIds(definition).flatMap((itemId) => {
    const own = known.get(itemId);
    return own ? [[itemId, own] as const] : [];
  });
  return data.length > 0 ? { ...definition, data: Object.fromEntries(data) } : definition;
}

/**
 * 性能の変わった品が付く、ほかの商品も新しい版にする。買った人に届く性能は品ごとに1つなので、
 * 確かめたときと違う性能のまま売り続けないようにする。止めている商品も、もう一度売るときのために替える。
 */
async function renewSharing(
  tx: Transaction,
  gameId: string,
  saved: string[],
  { data, changed }: SavedItems,
): Promise<CatalogChange[]> {
  if (changed.size === 0) return [];
  const others = await tx
    .select({ id: products.id, key: products.key, active: products.active })
    .from(products)
    .where(and(eq(products.gameId, gameId), notInArray(products.key, saved)))
    .orderBy(asc(products.key));
  const changes: CatalogChange[] = [];
  for (const { id, key, active } of others) {
    const current = await latestVersion(tx, id);
    if (!current || !definitionItemIds(current.definition).some((own) => changed.has(own)))
      continue;
    const { name, currency } = current;
    const [version, definition] = [current.version + 1, withData(current.definition, data)];
    await tx.insert(productVersions).values({ productId: id, version, name, currency, definition });
    await tx.update(products).set({ effect: null }).where(eq(products.id, id));
    if (active) changes.push({ product: key, version });
  }
  return changes;
}

/** 名前だけが変わった品の付く商品も、変わった商品として数える。版は、価格と割合が同じなので替えない。 */
async function renewRenamed(
  tx: Transaction,
  gameId: string,
  { renamed }: SavedItems,
  known: CatalogChange[],
): Promise<CatalogChange[]> {
  if (renamed.size === 0) return [];
  const rows = await tx
    .select({ id: products.id, key: products.key, active: products.active })
    .from(products)
    .where(eq(products.gameId, gameId))
    .orderBy(asc(products.key));
  const changes: CatalogChange[] = [];
  for (const { id, key, active } of rows) {
    const current = await latestVersion(tx, id);
    if (!current || !definitionItemIds(current.definition).some((own) => renamed.has(own)))
      continue;
    await tx.update(products).set({ effect: null }).where(eq(products.id, id));
    if (active && !known.some(({ product }) => product === key))
      changes.push({ product: key, version: current.version });
  }
  return changes;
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
      options: Object.entries(input.prices)
        .map(([draws, amount]) => ({ draws: Number(draws), amount }))
        .sort((a, b) => a.draws - b.draws),
      odds: sorted(input.odds).map(({ itemId, value }) => ({ itemId, rate: toRate(value) })),
    };
  }
  return {
    kind: 'grant',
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
  context: Pick<CoreContext, 'providers'>,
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
      ...toPriceView(context, definition.amount),
      grants: definition.grants.map((g) => ({ ...label(g.itemId), count: g.quantity })),
    };
  }
  return {
    ...{ id, name, currency, kind: 'gacha' },
    options: definition.options.map(({ draws, amount }) => ({
      draws,
      ...toPriceView(context, amount),
    })),
    odds: definition.odds.map(({ itemId, rate }) => ({ ...label(itemId), percent: rate / 1_000 })),
  };
}

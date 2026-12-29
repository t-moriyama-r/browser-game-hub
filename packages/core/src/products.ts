import { and, asc, eq } from 'drizzle-orm';
import { schema, type Database, type ProductDefinition, type Transaction } from '@game-api/db';
import { latestVersion } from './catalog.ts';
import type { CoreContext } from './context.ts';
import { ServiceError } from './errors.ts';
import { toPriceView } from './pricing.ts';

const { products } = schema;

/** 商品の、いまの版。active が false なら、売るのを止めている。 */
export async function findProduct(db: Database | Transaction, gameId: string, key: string) {
  const product = await db.query.products.findFirst({
    where: and(eq(products.gameId, gameId), eq(products.key, key)),
  });
  const version = product && (await latestVersion(db, product.id));
  if (!version) throw await unknownProduct(db, gameId, key);
  return { version, active: product.active };
}

/** 新しく買える商品だけを返す。 */
export async function requireActive(db: Database | Transaction, gameId: string, key: string) {
  const { version, active } = await findProduct(db, gameId, key);
  if (!active) throw await unknownProduct(db, gameId, key);
  return version;
}

/** 直し方が分かるように、いま使える ID を並べる。人にも、コードを書く AI にも役に立つ。 */
async function unknownProduct(db: Database | Transaction, gameId: string, key: string) {
  const active = await db
    .select({ key: products.key })
    .from(products)
    .where(and(eq(products.gameId, gameId), eq(products.active, true)))
    .orderBy(asc(products.key))
    .limit(50);
  const ids = active.map((p) => p.key);
  const known =
    ids.length > 0
      ? {
          ja: `登録済みの ID は ${ids.join('、')} です`,
          en: `The registered IDs are ${ids.join(', ')}`,
        }
      : { ja: 'まだ商品がありません', en: 'There are no products yet' };
  return new ServiceError(
    'not_found',
    {
      ja: `商品の ID「${key}」がありません。${known.ja}`,
      en: `There is no product with the ID "${key}". ${known.en}`,
    },
    { products: ids },
  );
}

/** 買える中で、いちばん安い額。 */
export function cheapest(
  context: Pick<CoreContext, 'providers'>,
  definition: ProductDefinition,
): number {
  const options = definition.kind === 'grant' ? [definition] : definition.options;
  return Math.min(
    ...options
      .map(({ amount }) => toPriceView(context, amount))
      .filter(({ payable }) => payable)
      .map(({ price }) => price),
  );
}

/** 登録では断る名前が、もし残っていたときの商品を作る。 */
import { desc, eq } from 'drizzle-orm';
import { schema, type Database } from '@game-api/db';

const { products, productVersions } = schema;

/** ゲームの商品すべてを、その名前の新しい版にする。登録の決まりは通さない。 */
export async function forceName(db: Database, gameId: string, name: string): Promise<void> {
  const latest = await db
    .selectDistinctOn([productVersions.productId], { version: productVersions })
    .from(productVersions)
    .innerJoin(products, eq(products.id, productVersions.productId))
    .where(eq(products.gameId, gameId))
    .orderBy(productVersions.productId, desc(productVersions.version));
  for (const { version: last } of latest) {
    const { id, createdAt, ...kept } = last;
    void [id, createdAt];
    await db.insert(productVersions).values({ ...kept, version: last.version + 1, name });
  }
}

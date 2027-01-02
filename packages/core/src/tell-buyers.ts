import { and, desc, eq, inArray, isNull, ne, notExists, sql } from 'drizzle-orm';
import { schema, type Transaction } from '@game-api/db';
import { today } from './calendar.ts';
import { latestVersion } from './catalog.ts';
import { askFor } from './errands.ts';
import { DELIVERED, isBoughtAfter } from './order-state.ts';
import { eachSale, judgeSale } from './sale-evidence.ts';

const { cardHolds, games, itemReports, mails, orders, productVersions } = schema;

/**
 * 売っていた品が動かないと分かったとき、買った人に、使えなければ知らせてほしいと伝える。
 * もう知らせて、答えを待っている人には送らない。直しては壊れる品でも、1人に月1通まで。
 * since があれば、そのあとに買った人だけに送る。
 */
export async function tellBuyers(
  tx: Transaction,
  gameId: string,
  productId: string,
  since?: Date,
): Promise<void> {
  const game = await tx.query.games.findFirst({ where: eq(games.id, gameId) });
  const name = (await latestVersion(tx, productId))?.name;
  if (!game || !name) return;
  const open = and(
    ...[eq(productVersions.productId, productId), eq(cardHolds.status, 'open')],
    // 使えると一度確かめた品は、締めるときに取り消さない。
    ...[eq(orders.status, 'checking'), isNull(orders.provenAt)],
  );
  // 品を取り消す人には、取り消したときに知らせる。引き落とすことになる人には、ここで知らせる。
  const dropped: string[] = [];
  for await (const sale of eachSale(tx, open))
    if (judgeSale(sale, sale, { isLast: true }) === 'broken') dropped.push(sale.orderId);
  const buyers = await tx
    .selectDistinctOn([orders.userId], { userId: orders.userId, lang: orders.language })
    .from(orders)
    .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
    .where(
      and(
        ...[eq(productVersions.productId, productId), inArray(orders.status, DELIVERED)],
        eq(orders.isTest, false),
        since && isBoughtAfter(since),
        // 1つの値として渡すので、何件でも渡せる。
        sql`${orders.id} <> all(${sql.param(dropped)}::uuid[])`,
        notExists(
          tx
            .select({ one: sql`1` })
            .from(itemReports)
            .where(and(eq(itemReports.orderId, orders.id), ne(itemReports.status, 'answered'))),
        ),
      ),
    )
    // 何度も買った人には、最後に買ったときの言葉で書く。
    .orderBy(orders.userId, desc(orders.createdAt));
  const month = today().slice(0, 7);
  const letter = { kind: 'item_trouble' as const, gameName: game.name, name };
  // 一度に入れられる値の数には限りがある。
  for (let i = 0; i < buyers.length; i += 1_000) {
    await tx
      .insert(mails)
      .values(
        buyers.slice(i, i + 1_000).map(({ userId, lang }) => ({
          ...{
            userId,
            letter: { ...letter, lang },
            key: `item_trouble:${productId}:${userId}:${month}`,
            nextAttemptAt: new Date(),
          },
        })),
      )
      .onConflictDoNothing();
  }
  if (buyers.length > 0) askFor('mails');
}

import { and, asc, eq, gt, inArray, sql, type SQL } from 'drizzle-orm';
import type { CheckedProduct } from '@game-api/checks';
import { schema, type Database, type Transaction } from '@game-api/db';
import { describe, isUseless, type CheckRow } from './check-records.ts';
import { isUneasy, type Watch } from './file-watch.ts';
import { isGone, isProvenRun } from './report-runs.ts';

/** 引き落とす前の購入と、品が使えるかを決めるもと。 */
const {
  cardHolds,
  fileWatches,
  gamePages,
  itemGrants,
  items,
  orders,
  players,
  productChecks,
  productVersions,
} = schema;

/** 一度に読む購入の数。 */
const BATCH = 500;

export interface Evidence {
  row: CheckRow | null;
  watch: Watch | null;
  page: typeof gamePages.$inferSelect | null;
  /** いまの商品の内容。 */
  current: { product: CheckedProduct; promise: string } | null;
}
export interface Sale extends Evidence {
  orderId: string;
  productId: string;
  holdId: string;
  provider: string;
  heldAt: Date;
  /** 受け取った品の ID と個数。 */
  got: Record<string, number>;
}

/** 動かして使えなかったか、決められなかったままの時刻。なければ0。 */
const troubledAt = (run: Watch['runs'][string] | undefined): number =>
  Math.max(...[run?.brokenAt, run?.missed?.at].map((at) => (at ? Date.parse(at) : 0)));

/**
 * 売れた品が使えるか。売れたあとに見に行った中身だけで決める。まだ言えなければ null。
 * 中身が前に確かめたときと同じなら、動かさずに「使える」とする。違えば、確かめ終わるまで待つ。
 * isLast は、もう待てないとき。使えないと分かって止まったままなら、中身がまた変わっていても、使えないとする。
 */
export function judgeSale(
  { heldAt, got }: Pick<Sale, 'heldAt' | 'got'>,
  { row, watch, page, current }: Evidence,
  { isLast = false }: { isLast?: boolean } = {},
): 'works' | 'broken' | null {
  // 人が見ている品は、人が決めるのを待つ。中身の変わった商品では、受け取った品が使えるかは分からない。
  if (!row || !current || row.reviewSince || isGone(current.product, { got })) return null;
  const { product, promise } = current;
  const ids = Object.keys(got);
  const isGacha = product.kind === 'gacha';
  const isSeen = page?.lookedAt != null && page.lookedAt > heldAt && page.failedAt === null;
  const isSame = row.contentHash === page?.hash && row.promise === promise;
  const isLost = row.status === 'stopped' && isUseless(row.reason);
  if (isLost && (!isGacha || ids.some((id) => row.missing.includes(id)))) {
    return (isSeen && isSame) || isLast ? 'broken' : null;
  }
  // 別の景品が使えなくて止まったガチャでも、受け取った景品は使えると分かっていることがある。
  const isOtherPrize = isGacha && isLost && !row.byPerson;
  if (row.status !== 'passed' && !isOtherPrize) return null;
  const files = watch?.files ?? [];
  const isFileSeen = files.every(
    ({ last }) => last?.state === 'same' && Date.parse(last.at) > heldAt.getTime(),
  );
  const isCalm = !isUneasy(watch ?? undefined) && row.unopened.length === 0;
  const isApproved = row.byPerson || row.overruled.length > 0;
  // 動かして使えなかったのが1回だけなら、もう1度動かして決まるまで待つ。人が通す前の分は、人が見て決めた。
  const runs = (isGacha ? ids : [product.id]).map((id) => watch?.runs[id]);
  const since = isApproved ? (row.checkedAt?.getTime() ?? 0) : 0;
  // waitUntil は、こちらの仕組みが壊れていて、動かし直すのを待っている印。品が使えないしるしではない。
  const isWaiting = !isApproved && runs.some((run) => run?.waitUntil !== undefined);
  const isShaky = isWaiting || runs.some((run) => troubledAt(run) > since);
  // 確かめ終わっていない中身では決めない。景品の多いガチャは、受け取った景品を動かし終えるまで待つ。
  const isProven =
    isApproved ||
    (!watch && !isGacha) ||
    (watch?.provenHash === row.contentHash &&
      watch.promise === promise &&
      (!isGacha || (runs.every(isProvenRun) && !ids.some((id) => row.unproven.includes(id)))));
  return isSeen && isSame && isFileSeen && isProven && !isShaky && isCalm ? 'works' : null;
}

/** 枠を押さえた購入を、注文の番号の順に読む。 */
export async function findSales(
  db: Database | Transaction,
  where: SQL | undefined,
  limit = BATCH,
): Promise<Sale[]> {
  const rows = await db
    .select({
      ...{ orderId: orders.id, heldAt: orders.heldAt, holdId: cardHolds.id },
      ...{ provider: cardHolds.provider, gameId: players.gameId },
      ...{ productId: productVersions.productId, row: productChecks, watch: fileWatches },
      page: gamePages,
    })
    .from(orders)
    .innerJoin(cardHolds, eq(cardHolds.id, orders.holdId))
    .innerJoin(players, eq(players.id, orders.playerId))
    .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
    .leftJoin(productChecks, eq(productChecks.productId, productVersions.productId))
    .leftJoin(fileWatches, eq(fileWatches.productId, productVersions.productId))
    .leftJoin(gamePages, eq(gamePages.gameId, players.gameId))
    .where(where)
    .orderBy(asc(orders.id))
    .limit(limit);
  if (rows.length === 0) return [];
  const received = await db
    .select({
      ...{ orderId: itemGrants.orderId, id: items.key },
      count: sql<number>`sum(${itemGrants.quantity})::int`,
    })
    .from(itemGrants)
    .innerJoin(items, eq(items.id, itemGrants.itemId))
    .where(
      inArray(
        itemGrants.orderId,
        rows.map(({ orderId }) => orderId),
      ),
    )
    .groupBy(itemGrants.orderId, items.key);
  const got = new Map<string, Record<string, number>>();
  for (const { orderId, id, count } of received)
    got.set(orderId ?? '', { ...got.get(orderId ?? ''), [id]: count });
  const products = new Map<string, Evidence['current']>();
  for (const { gameId, productId, row } of rows) {
    if (products.has(productId)) continue;
    products.set(productId, await describe(db, gameId, productId, row?.hint ?? null));
  }
  return rows.flatMap(({ heldAt, ...rest }) =>
    heldAt === null
      ? []
      : {
          ...{ ...rest, heldAt, got: got.get(rest.orderId) ?? {} },
          current: products.get(rest.productId) ?? null,
        },
  );
}

/** 当てはまる購入を、少しずつ読んで、全部を順に返す。 */
export async function* eachSale(
  db: Database | Transaction,
  where: SQL | undefined,
  batch = BATCH,
): AsyncGenerator<Sale> {
  let last: string | null = null;
  for (;;) {
    const next = last === null ? undefined : gt(orders.id, last);
    const sales: Sale[] = await findSales(db, and(where, next), batch);
    yield* sales;
    last = sales.at(-1)?.orderId ?? null;
    if (sales.length < batch) return;
  }
}

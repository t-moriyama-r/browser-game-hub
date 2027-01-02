import { createHash } from 'node:crypto';
import { and, desc, eq, inArray, isNotNull, lt, ne, notExists, sql } from 'drizzle-orm';
import { BROKEN_REASONS, FIXABLE_REASONS, type CheckedProduct } from '@game-api/checks';
import { isForbidden, type StopReason } from '@game-api/contracts';
import {
  schema,
  type BrokenItem,
  type Database,
  type OperatorAlert,
  type Transaction,
} from '@game-api/db';
import { record } from './audit.ts';
import { today } from './calendar.ts';
import { latestVersion, loadItemNames } from './catalog.ts';
import { FILES_MISSING } from './file-watch.ts';
import { postToDeveloper } from './mails.ts';
import { askFor } from './errands.ts';
import { DELIVERED, isBoughtAfter } from './order-state.ts';

const { games, itemReports, mails, orders, productChecks, products, productVersions } = schema;

const DAY = 24 * 60 * 60_000;

/** 人が期限までに見なかったので止めた。 */
export const UNREVIEWED = 'unreviewed';
/** ページを開けないので止めた。開けるようになれば、また売る。 */
export const UNREACHABLE = 'page_unreachable';

export type CheckRow = typeof productChecks.$inferSelect;

/** 開発者が直せる理由か。 */
export const isFixable = (reason: string | null): boolean =>
  isForbidden(reason) ||
  reason === FILES_MISSING ||
  FIXABLE_REASONS.some((known) => known === reason);

/** 買った人が使えない理由か。返金したあとも使えるのは、買った人には困らないので入れない。 */
export const isUseless = (reason: string | null): boolean =>
  reason === FILES_MISSING || BROKEN_REASONS.some((known) => known === reason);

/** 運営が品を止めるときの、開発者に伝えるわけ。 */
export interface StopNote {
  because: StopReason;
  advice: string;
}

/** 確かめる材料と、その指紋。値段と、ガチャの回数や割合は、動きと関係がないので入れない。 */
export async function describe(
  db: Database | Transaction,
  gameId: string,
  productId: string,
  hint: string | null,
): Promise<{ product: CheckedProduct; promise: string } | null> {
  const version = await latestVersion(db, productId);
  if (!version) return null;
  const { definition, name } = version;
  const parts =
    definition.kind === 'grant'
      ? definition.grants.map(({ itemId, quantity }) => ({ itemId, count: quantity }))
      : definition.odds.map(({ itemId }) => ({ itemId, count: 1 }));
  const names = await loadItemNames(
    db,
    gameId,
    parts.map(({ itemId }) => itemId),
  );
  // 読む間に商品が変わっても、新しい内容に前の effect が付かないように、最後に読む。
  const row = await db.query.products.findFirst({ where: eq(products.id, productId) });
  if (!row) return null;
  const items = parts.map(({ itemId, count }) => {
    const { key, name: label } = names.get(itemId) ?? { key: itemId, name: itemId };
    const data = definition.data?.[itemId];
    return { id: key, name: label, count, ...(data && { data }) };
  });
  // 遊ぶ人には見せない手がかりなので、確かめた内容の目印(promise)には入れない。
  const product = { id: row.key, name, kind: definition.kind, items, hint, effect: row.effect };
  const sorted = [...items].sort((a, b) => (a.id < b.id ? -1 : 1));
  const promise = createHash('sha256')
    .update(JSON.stringify([name, definition.kind, sorted, hint]))
    .digest('hex');
  return { product, promise };
}

/** 商品の行を押さえてから、結果の行を読む。行がまだないときも、ほかの処理と順番になる。 */
export async function lockProduct(
  tx: Transaction,
  productId: string,
): Promise<CheckRow | undefined> {
  await tx
    .select({ id: products.id })
    .from(products)
    .where(eq(products.id, productId))
    .for('no key update');
  return tx.query.productChecks.findFirst({ where: eq(productChecks.productId, productId) });
}

export const earlier = (a: Date | null | undefined, b: Date | null): Date | null =>
  a && b ? new Date(Math.min(a.getTime(), b.getTime())) : (a ?? b);

/**
 * 売っている品を、売ったまま人に回す。until までに人が見なければ、販売が止まる。
 * 自動では決められないまま売り続ける品を残さないため。期限が付いたか早まったときだけ、運営への知らせを返す。
 */
export async function askUrgently(
  tx: Transaction,
  row: CheckRow,
  {
    gameId,
    cause,
    ...limit
  }: { gameId: string; cause: string } & ({ within: number } | { until: Date }),
): Promise<OperatorAlert | undefined> {
  const due = 'until' in limit ? limit.until : new Date(Date.now() + limit.within);
  const until = earlier(row.reviewBy, due);
  const isNew = row.reviewBy?.getTime() !== until?.getTime();
  await tx
    .update(productChecks)
    .set({
      ...{ reviewSince: row.reviewSince ?? new Date(), reviewCause: cause, reviewBy: until },
      ...(isNew ? { remindedAt: null } : {}),
    })
    .where(eq(productChecks.productId, row.productId));
  if (!until || !isNew) return;
  const { productId } = row;
  return { kind: 'check_urgent', gameId, productId, until: until.toISOString() };
}

/**
 * ゲームのサーバーのことで届いた「使えない」を、期限を付けて人に回す。
 * 期限は知らせごとに残す。見直しや、ほかのわけで止まって戻ったことでは消えず、延びもしない。
 */
export async function askForAnswer(
  tx: Transaction,
  row: CheckRow,
  orderId: string,
  { gameId, cause, within }: { gameId: string; cause: string; within: number },
): Promise<OperatorAlert | undefined> {
  const answerBy = new Date(Date.now() + within);
  await tx.update(itemReports).set({ answerBy }).where(eq(itemReports.orderId, orderId));
  // 止まっている品は、また売り始めたときに、この期限を使う。
  if (row.status !== 'passed') return;
  return askUrgently(tx, row, { gameId, cause, until: answerBy });
}

/** 人の答えを待っている「使えない」のうち、いちばん早い期限。なければ null。返金の済んだ分は待たない。 */
export async function answerDue(tx: Transaction, productId: string): Promise<Date | null> {
  const [first] = await tx
    .select({ at: itemReports.answerBy })
    .from(itemReports)
    .innerJoin(orders, eq(orders.id, itemReports.orderId))
    .where(
      and(
        ...[eq(itemReports.productId, productId), eq(itemReports.status, 'person')],
        ...[isNotNull(itemReports.answerBy), inArray(orders.status, DELIVERED)],
      ),
    )
    .orderBy(itemReports.answerBy)
    .limit(1);
  return first?.at ?? null;
}

/** 申し立てが取り下げられ、また答えを待つ知らせ。待っている間は運営の一覧に出ないので、期限まで1日は残す。 */
export async function renewAnswer(tx: Transaction, orderId: string): Promise<void> {
  const soon = new Date(Date.now() + DAY);
  await tx
    .update(itemReports)
    .set({ answerBy: soon })
    .where(and(eq(itemReports.orderId, orderId), lt(itemReports.answerBy, soon)));
}

/** 画面に出す名前。多ければ先頭の3つだけ。 */
export const namesOf = (items: { name: string }[]) =>
  items
    .slice(0, 3)
    .map(({ name }) => name)
    .join('、');

/** 先頭の3つの名前と、残りの数。 */
export const namesAndCount = (items: { name: string }[]) =>
  items.length > 3 ? `${namesOf(items)}、ほか${items.length - 3}個` : namesOf(items);

export async function logCheck(
  tx: Transaction,
  actor: string,
  passed: boolean,
  {
    gameId,
    productId,
    ...detail
  }: { gameId: string; productId: string; name: string; reason: string | null },
): Promise<void> {
  const game = await tx.query.games.findFirst({ where: eq(games.id, gameId) });
  await record(tx, {
    ...{ actor, action: passed ? 'product.check_passed' : 'product.check_stopped', gameId, detail },
    ...{ developerId: game?.developerId ?? null, subjectId: productId },
  });
}

/** 品を売らないことを開発者に知らせる。コードで直せるなら、AI に貼る修正の依頼も付ける。 */
export async function tellBroken(
  tx: Transaction,
  { gameId, productId, reason, item, advice = null, byPerson = false, selling, key, files }: Broken,
): Promise<void> {
  const found = await describe(tx, gameId, productId, null);
  if (!found) return;
  const { id, name, kind, items } = found.product;
  const fix: BrokenItem | null =
    isFixable(reason) || advice
      ? { id, kind, items: items.map((one) => ({ id: one.id, name: one.name })), item }
      : null;
  await postToDeveloper(
    tx,
    gameId,
    (gameName) => ({
      ...{ kind: 'item_broken' as const, gameName, name, reason, advice, byPerson, selling, fix },
      ...(files && { files }),
    }),
    `item_broken:${productId}:${key}`,
  );
}

interface Broken {
  gameId: string;
  productId: string;
  reason: string;
  item: string | null;
  /** 運営が書いた、直すところ。 */
  advice?: string | null;
  /** 自動ではなく、運営が決めたか。 */
  byPerson?: boolean;
  /** 売っていた品を止めたか。 */
  selling: boolean;
  key: string;
  /** 渡せなくなったファイルの場所。 */
  files?: string[];
}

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
  const buyers = await tx
    .selectDistinctOn([orders.userId], { userId: orders.userId, lang: orders.language })
    .from(orders)
    .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
    .where(
      and(
        ...[eq(productVersions.productId, productId), inArray(orders.status, DELIVERED)],
        eq(orders.isTest, false),
        since && isBoughtAfter(since),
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

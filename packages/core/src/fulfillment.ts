import { and, eq, isNull, sql } from 'drizzle-orm';
import { schema, type Transaction } from '@game-api/db';
import { whyNotCard } from './cards.ts';
import { canChargeSaved } from './saved-cards.ts';
import { checkAfterPurchase } from './check-queue.ts';
import { isStopped, type Sale } from './checkouts.ts';
import type { CoreContext } from './context.ts';
import { whyNotInCountry } from './countries.ts';
import { one } from './errors.ts';
import { draw } from './gacha.ts';
import { accounts, post, type EventRef } from './ledger.ts';
import { isOverMonthlyLimit } from './members.ts';
import { isOverSalesLimit } from './sellers.ts';
import { ownsUnlock } from './unlocks.ts';
import { askFor, askToCloseCheckouts } from './errands.ts';

const { games, itemGrants, orders, players, productVersions, users } = schema;

/** 品を付ける順番の番号。2つ組の番号は、1つだけの番号(返金と知らせ)とは重ならない。 */
const FULFILL_LOCK = 7_301;
/** 上限を見直す順番の番号。必ず、会員、開発者の順に取る。 */
const MEMBER_LOCK = 7_302;
const DEVELOPER_LOCK = 7_303;

export type Order = typeof orders.$inferSelect;

/**
 * 支払いが済んだ注文を、品物に替える。payment は決済会社の通知で、お金の動かないテスト購入では null。
 * 状態、権利、抽選、台帳を呼び出し側の1つのトランザクションで書くので、一部だけが残ることはない。
 * 注文の行は、呼び出し側がロックしておくこと。
 */
export async function fulfill(
  tx: Transaction,
  context: CoreContext,
  order: Order,
  payment: (EventRef & { paymentId: string }) | null,
): Promise<Order> {
  const paid = async (reviewReason: Order['reviewReason']) =>
    one(
      await tx
        .update(orders)
        .set({
          ...{ status: 'paid', paidAt: new Date(), paymentId: payment?.paymentId ?? null },
          ...{ reviewReason, refusedReason: null },
        })
        .where(eq(orders.id, order.id))
        .returning(),
    );
  const event = payment && { provider: payment.provider, eventId: payment.eventId };
  const item = await productOf(tx, order);
  const { gameId } = item;
  const sell = () =>
    post(
      tx,
      { kind: 'sale', order, event },
      new Map([...moneyFrom(event, order.amount), [accounts.game(gameId), -order.amount]]),
    );
  if (order.heldAt) {
    // 品は、枠を押さえたときに渡してある。取り消したのに引き落とされていたら、品を戻して、人が見る。
    const isCanceled = order.status === 'canceled';
    const updated = await paid(isCanceled ? 'paid_after_cancel' : null);
    if (isCanceled) await setRevoked(tx, order.id, null);
    await sell();
    return updated;
  }
  // 受け取ったお金は必ず品物に替える。そのうえで、返金が要りそうなものに印を付ける。
  const updated = await paid(await doubtAbout(tx, context, order, item));
  await grantItems(tx, context, order);
  await sell();
  if (order.isTest) askFor('guides');
  await checkAfterPurchase(tx, context, updated);
  return updated;
}

/** 商品の中身を渡す。ガチャは、ここで引く。 */
export async function grantItems(
  tx: Transaction,
  context: CoreContext,
  order: Order,
): Promise<void> {
  const { playerId, definition } = await productOf(tx, order);
  const granted =
    definition.kind === 'gacha'
      ? await draw(tx, order, definition.odds, context.random)
      : definition.grants;
  await tx.insert(itemGrants).values(
    granted.map(({ itemId, quantity }) => ({
      ...{ playerId, itemId, orderId: order.id, quantity, remaining: quantity },
    })),
  );
  askFor('marks');
}

/** 付けた品を取り消す。 */
export const revokeItems = (tx: Transaction, orderId: string) =>
  setRevoked(tx, orderId, new Date());

/** 付けた品を取り消すか、元に戻す。 */
async function setRevoked(tx: Transaction, orderId: string, revokedAt: Date | null): Promise<void> {
  await tx
    .update(itemGrants)
    .set({ revokedAt })
    .where(
      and(eq(itemGrants.orderId, orderId), revokedAt ? isNull(itemGrants.revokedAt) : undefined),
    );
  askFor('marks');
}

/**
 * 1人ずつ、1つの開発者ずつ、順番に売るための番号を、決まった順に取る。
 * 同時に来ても、もう持っている品と上限を見落とさない。
 */
export async function lockForSale(
  tx: Transaction,
  { playerId, userId, developerId }: { playerId: string; userId: string; developerId: string },
): Promise<void> {
  // 遊ぶ人の行は使わない。注文を作る処理とは押さえる順番が逆で、待ち合いになる。
  const turns = [
    [FULFILL_LOCK, playerId],
    [MEMBER_LOCK, userId],
    [DEVELOPER_LOCK, developerId],
  ] as const;
  for (const [lock, id] of turns)
    await tx.execute(sql`select pg_advisory_xact_lock(${lock}, hashtext(${id}))`);
}

/** 渡すと、返金が要りそうな注文か。お金の動かないテスト購入では、決まりを見ない。 */
async function doubtAbout(
  tx: Transaction,
  context: CoreContext,
  order: Order,
  { playerId, gameId, developerId, productId, definition }: Awaited<ReturnType<typeof productOf>>,
): Promise<Order['reviewReason']> {
  // 同じ品の付く2つの注文が同時に払われても、後の1つに印が付くように、1人ずつ順番に見る。
  // 遊ぶ人の行は使わない。注文を作る処理とは押さえる順番が逆で、待ち合いになる。
  await tx.execute(sql`select pg_advisory_xact_lock(${FULFILL_LOCK}, hashtext(${playerId}))`);
  const owned = await ownsUnlock(tx, playerId, definition);
  const { kind } = definition;
  const broken = order.isTest
    ? null
    : await breaksRule(tx, context, order, { gameId, developerId, productId, kind });
  if (order.status === 'canceled') return 'paid_after_cancel';
  return owned ? 'already_owned' : broken;
}

/**
 * 押さえたカードの枠から引き落としてよいか。だめなら、そのわけを返す。
 * 接続元の国に加えて、カードの発行国も開いていることを求め、カードごとの上限も見る。分からなければ売らない。
 * 注文の行は、呼び出し側がロックしておくこと。
 */
export async function whyNotCapture(
  tx: Transaction,
  context: CoreContext,
  order: Order,
  card: { country: string | null; marks: string[] | null; authentication: string | null },
): Promise<Order['refusedReason']> {
  const item = await productOf(tx, order);
  const doubt = await doubtAbout(tx, context, order, item);
  // 返金の失敗は、払ったあとにだけ付く。
  if (doubt && doubt !== 'refund_failed' && doubt !== 'refund_refused') return doubt;
  if (card.country === null || card.marks === null) return 'card_unknown';
  if (await whyNotInCountry(tx, card.country, item.definition.kind)) return 'card_country';
  // 1日の回数は、上の doubtAbout が取った会員の順番の中で数える。
  if (order.cardUse === 'saved' && !(await canChargeSaved(tx, context, order, card.authentication)))
    return 'saved_card';
  return whyNotCard(tx, context, order, card.marks);
}

/** 支払いを始めたときには守っていた決まりを、払うまでの間に破っていないか。 */
async function breaksRule(
  tx: Transaction,
  context: CoreContext,
  { userId, amount, country }: Order,
  item: { developerId: string } & Omit<Sale, 'userId' | 'country'>,
): Promise<Order['reviewReason']> {
  const { developerId } = item;
  // 同時に届いた2つの支払いが、互いを見落とさないようにする。
  await tx.execute(sql`select pg_advisory_xact_lock(${MEMBER_LOCK}, hashtext(${userId}))`);
  await tx.execute(sql`select pg_advisory_xact_lock(${DEVELOPER_LOCK}, hashtext(${developerId}))`);
  if (await isStopped(tx, context, { ...item, userId, country })) return 'paid_after_stop';
  const isOver =
    (await isOverMonthlyLimit(tx, context, { userId, amount })) ||
    (await isOverSalesLimit(tx, { developerId, amount }));
  return isOver ? 'over_limit' : null;
}

/** 支払い済みの注文を取り消し、付けたものを戻す。method は、決済会社を通さずに返したとき。注文の行は、呼び出し側がロックしておくこと。 */
export async function reverse(
  tx: Transaction,
  order: Order,
  event: EventRef | null,
  method: Order['refundMethod'] = null,
): Promise<void> {
  const { gameId } = await productOf(tx, order);
  await tx
    .update(orders)
    .set({ status: 'refunded', refundedAt: new Date(), refundMethod: method })
    .where(eq(orders.id, order.id));
  await revokeItems(tx, order.id);
  await post(
    tx,
    { kind: 'refund', order, event },
    new Map([
      ...(method
        ? [[accounts.otherRefunds, -order.amount] as const]
        : moneyFrom(event, -order.amount)),
      [accounts.game(gameId), order.amount],
    ]),
  );
}

/**
 * 支払いの一部だけが買った人に戻ったときに、その額だけを売上から引き、品は全部取り消す。引いた額を返す。
 * asked がないか、残りより多ければ、残りを全部引く。注文の行は、呼び出し側がロックしておくこと。
 */
export async function takeBack(
  tx: Transaction,
  order: Order,
  event: EventRef,
  asked?: number,
): Promise<number> {
  const rest = order.amount - (order.returnedAmount ?? 0);
  const amount = asked !== undefined && asked > 0 ? Math.min(asked, rest) : rest;
  await takeExactly(tx, order, event, amount);
  return amount;
}

/** takeBack と同じことを、決めた額でする。0 なら、品だけを取り消す。 */
export async function takeExactly(
  tx: Transaction,
  order: Order,
  event: EventRef,
  amount: number,
): Promise<void> {
  const { gameId } = await productOf(tx, order);
  const before = order.returnedAmount ?? 0;
  await tx
    .update(orders)
    .set({
      ...{ status: 'refunded', refundedAt: new Date(), payoutHeldAt: heldAgainAt() },
      returnedAmount: before + amount < order.amount ? before + amount : null,
    })
    .where(eq(orders.id, order.id));
  await revokeItems(tx, order.id);
  await post(
    tx,
    { kind: 'refund', order, event },
    new Map([...moneyFrom(event, -amount), [accounts.game(gameId), amount]]),
  );
}

/** 決済会社とやり取りしたお金。通知のないテスト購入では、何も動いていない。 */
const moneyFrom = (event: EventRef | null, amount: number): [string, number][] =>
  event ? [[accounts.provider(event.provider), amount]] : [];

/** 申し立ての結果が出るまで、付けた品を止める。お金の記録は、まだ動かさない。その間は買えないので、開いている支払いの画面も閉じる。 */
export async function hold(tx: Transaction, order: Order): Promise<void> {
  await setSuspended(tx, order, { status: 'disputed', suspendedAt: new Date() });
  askToCloseCheckouts();
}

/** 申し立てに負けた人の購入を、人が確かめるまで止める。 */
export async function blockPurchases(
  tx: Transaction,
  order: Pick<Order, 'userId'> | undefined,
): Promise<void> {
  if (!order) return;
  await tx.update(users).set({ purchasesBlockedAt: new Date() }).where(eq(users.id, order.userId));
  askToCloseCheckouts();
}

/** 申し立てが退けられた。止めたものを、使った数も元のまま戻す。 */
export const release = (tx: Transaction, order: Order) =>
  setSuspended(tx, order, { status: 'paid', suspendedAt: null });

/** 申し立てや返金が終わって、また決められるようになった注文の、保留にした時刻。いまに進め、その前に開いた画面からは決められないようにする。 */
export const heldAgainAt = () =>
  sql`case when ${orders.payoutHold} is not null then ${new Date()}::timestamptz end`;

async function setSuspended(
  tx: Transaction,
  order: Order,
  { status, suspendedAt }: { status: 'paid' | 'disputed'; suspendedAt: Date | null },
): Promise<void> {
  await tx
    .update(orders)
    .set({ status, ...(status === 'paid' ? { payoutHeldAt: heldAgainAt() } : {}) })
    .where(eq(orders.id, order.id));
  await tx.update(itemGrants).set({ suspendedAt }).where(eq(itemGrants.orderId, order.id));
  askFor('marks');
}

async function productOf(tx: Transaction, order: Order) {
  const [row] = await tx
    .select({
      playerId: players.id,
      gameId: players.gameId,
      developerId: games.developerId,
      productId: productVersions.productId,
      definition: productVersions.definition,
    })
    .from(orders)
    .innerJoin(players, eq(players.id, orders.playerId))
    .innerJoin(games, eq(games.id, players.gameId))
    .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
    .where(eq(orders.id, order.id));
  if (!row) throw new Error(`order ${order.id} has no product`);
  return row;
}

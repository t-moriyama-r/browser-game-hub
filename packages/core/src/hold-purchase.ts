import { and, eq } from 'drizzle-orm';
import type { CardHoldView } from '@game-api/contracts';
import { schema, type Database, type OperatorAlert, type Transaction } from '@game-api/db';
import { afterDelivery, deliverInto, isUsable, usedOf } from './card-holds.ts';
import { askWhichCards, isCurrentMark } from './cards.ts';
import type { CoreContext } from './context.ts';
import { ServiceError } from './errors.ts';
import { lockForSale, whyNotCapture, type Order } from './fulfillment.ts';
import { lockPayment } from './order-state.ts';
import { takeRoom } from './loss-limit.ts';
import { leftThisMonth, requireMember } from './members.ts';
import { requireVisit } from './origins.ts';
import { browserMarkOf } from './saved-cards.ts';

/** 選んだ額の枠を1回だけ押さえ、その残りで、カードを入れずに続けて買う。 */
const { cardHolds, orders, players } = schema;

/** この人がこのゲームで開いていて、残りで買える枠。合言葉を替える前に開いた枠は、どのカードかを見分けられないので使わない。 */
async function findHold(
  db: Database | Transaction,
  context: Pick<CoreContext, 'holdRule' | 'itemSecret'>,
  playerId: string,
) {
  const [found] = await db
    .select({ hold: cardHolds, opener: orders })
    .from(cardHolds)
    .innerJoin(orders, eq(orders.id, cardHolds.id))
    .where(and(eq(orders.playerId, playerId), isUsable()));
  const marks = found?.hold.cardMarks;
  const [cardMark] = marks ?? [];
  if (!context.holdRule || !found || !marks || !cardMark) return null;
  if (!isCurrentMark(context, cardMark)) return null;
  const rest = found.hold.size - (await usedOf(db, found.hold.id));
  return { ...found, marks, cardMark, rest };
}

/** 枠を使えなくなっていた。画面は、支払い方を選び直してもらう。 */
export const holdClosed = () =>
  new ServiceError('hold_closed', {
    ja: '続けて買える枠は、もう使えません。支払い方を選び直してください',
    en: 'Your open balance can no longer be used. Please choose how to pay again',
  });

/** この額の品を、開いている枠の残りで買えるか。押さえたブラウザでだけ使える。 */
export async function requireHold(
  tx: Transaction,
  context: CoreContext,
  playerId: string,
  { amount, mark }: { amount: number; mark: string | null },
): Promise<void> {
  const found = await findHold(tx, context, playerId);
  if (!found || found.rest < amount) throw holdClosed();
  if (mark === null || found.hold.browserMark !== mark) throw holdClosed();
}

/** 枠にもう品があるか。申し立ての手数料は、品のある枠の分だけを数えてある。 */
export async function isHoldUsed(
  tx: Transaction,
  context: CoreContext,
  playerId: string,
): Promise<boolean> {
  const found = await findHold(tx, context, playerId);
  return found !== null && found.rest < found.hold.size;
}

/** refused は、買う人の画面に出すわけ。closed は、もう使えない枠。alerts は、運営に知らせること。 */
export type HoldPurchase =
  | { result: 'bought' | 'closed'; alerts: OperatorAlert[] }
  | { result: 'refused'; refused: Order['refusedReason']; alerts: OperatorAlert[] };

/**
 * 枠の残りで買う前に、順番の番号を取る。取った枠の番号を返す。開いている枠がなければ null。
 * この支払いへの警告と申し立ては、枠の品をまとめて取り消す。同時に足す品を見落とさないように、1つずつ順番にする。
 */
export async function lockForHold(
  tx: Transaction,
  context: CoreContext,
  { playerId, userId }: Pick<Order, 'playerId' | 'userId'>,
  developerId: string,
): Promise<string | null> {
  const found = await findHold(tx, context, playerId);
  if (found) await lockPayment(tx, found.hold.paymentId);
  await lockForSale(tx, { playerId, userId, developerId });
  return found?.hold.id ?? null;
}

/**
 * 開いている枠の残りで買い、品を渡す。お金はまだ動かない。売ってよいかは、カードを入れた購入と同じ決まりで見る。
 * 会員と注文の行は、呼び出し側がロックしておくこと。holdId は、lockForHold の答え。
 */
export async function buyFromHold(
  tx: Transaction,
  context: CoreContext,
  order: Order,
  { holdId, mark }: { holdId: string | null; mark: string | null },
): Promise<HoldPurchase> {
  const closed: HoldPurchase = { result: 'closed', alerts: [] };
  const found = await findHold(tx, context, order.playerId);
  if (!found || found.hold.id !== holdId) return closed;
  const { marks, cardMark } = found;
  const { cardCountry } = found.opener;
  // 止めてあるカードは、決済会社ごとに探す。
  await tx.update(orders).set({ provider: found.hold.provider }).where(eq(orders.id, order.id));
  const refused = await whyNotCapture(tx, context, order, {
    ...{ country: cardCountry, marks, authentication: null },
  });
  if (refused === 'card_later') await askWhichCards(tx, context);
  if (refused) return { result: 'refused', refused, alerts: [] };
  // 同時に来た購入が残りを使い切らないように、枠を押さえてから残りを数える。
  const [hold] = await tx
    .select()
    .from(cardHolds)
    .where(and(eq(cardHolds.id, found.hold.id), isUsable()))
    .for('update');
  if (!hold || mark === null || hold.browserMark !== mark) return closed;
  const used = await usedOf(tx, hold.id);
  if (hold.size - used < order.amount) return closed;
  const room = await takeRoom(tx, context, { ...order, isAdded: used > 0 });
  const { alerts } = room;
  if (room.refused) return { result: 'refused', refused: room.refused, alerts };
  const held = { ...order, cardMark, cardCountry };
  await tx.update(orders).set({ cardMark, cardCountry }).where(eq(orders.id, order.id));
  await deliverInto(tx, context, held, hold);
  await afterDelivery(tx, context, { id: order.id, holdId: hold.id });
  return { result: 'bought', alerts };
}

export const holdPurchaseService = (context: CoreContext) => ({
  /** 枠の印を使うか。使わなければ、ブラウザに印を渡さない。 */
  opensHolds: context.holdRule !== null,

  /** 買う前の画面に出す、このゲームで開いている枠と、新しく選べる額。 */
  async viewCardHold(
    userId: string,
    gameId: string,
    origin: string,
    browser: string | null,
  ): Promise<CardHoldView> {
    const { db, holdRule } = context;
    await requireMember(db, userId);
    const { isTest } = await requireVisit(context, { gameId, origin, userId });
    if (!holdRule || isTest) return { open: null, sizes: [] };
    const player = await db.query.players.findFirst({
      where: and(
        ...[eq(players.gameId, gameId), eq(players.userId, userId)],
        eq(players.isTest, false),
      ),
    });
    const found = player && (await findHold(db, context, player.id));
    const left = await leftThisMonth(db, context, userId);
    return {
      open: found
        ? {
            ...{ size: found.hold.size, rest: found.rest },
            usableUntil: (found.hold.usableUntil ?? new Date()).toISOString(),
            isHere: browser !== null && found.hold.browserMark === browserMarkOf(browser),
          }
        : null,
      sizes: holdRule.sizes.filter((size) => size <= left),
    };
  },
});

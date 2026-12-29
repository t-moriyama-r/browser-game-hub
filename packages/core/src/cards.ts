import { createHmac } from 'node:crypto';
import { and, eq, gt, gte, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { schema, type Transaction } from '@game-api/db';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import { dayStart, monthStart } from './calendar.ts';
import type { CoreContext } from './context.ts';
import { ServiceError } from './errors.ts';

const { orders, stoppedCards } = schema;

type Order = typeof orders.$inferSelect;
type Secrets = Pick<CoreContext, 'itemSecret' | 'formerItemSecrets'>;

/** 同じカードの支払いを、1つずつ順番に見るための番号。会員と開発者の番号より後に取る。 */
const CARD_LOCK = 7_305;

/** 決済会社がカードに付けた番号を、読めない形に変えた印。カードの番号は受け取っていない。 */
const markWith = (secret: string, provider: string, cardId: string) =>
  createHmac('sha256', secret).update(`card:${provider}:${cardId}`).digest('base64url');

export const cardMark = (
  { itemSecret }: Secrets,
  provider: string,
  cardId: string | null,
): string | null => (cardId === null ? null : markWith(itemSecret, provider, cardId));

/** 合言葉を替える前の印も含めた、このカードの印のすべて。先頭が、いまの印。 */
export const cardMarks = (
  { itemSecret, formerItemSecrets }: Secrets,
  provider: string,
  cardId: string,
): string[] =>
  [itemSecret, ...formerItemSecrets].map((secret) => markWith(secret, provider, cardId));

/**
 * このカードから引き落としてよいか。だめなら、そのわけを返す。
 * 注文には、先に印を付けておくこと。引き落とす途中の注文も数えるので、同時に来ても上限を超えない。
 */
export async function whyNotCard(
  tx: Transaction,
  { cardRule: { monthlyLimit, stopDays } }: Pick<CoreContext, 'cardRule'>,
  { id, amount }: Pick<Order, 'id' | 'amount'>,
  marks: string[],
): Promise<'card_stopped' | 'card_limit' | null> {
  await tx.execute(sql`select pg_advisory_xact_lock(${CARD_LOCK}, hashtext(${marks[0]}))`);
  const stopped = and(
    inArray(stoppedCards.mark, marks),
    gt(stoppedCards.stoppedAt, dayStart(new Date(), -stopDays)),
  );
  if ((await tx.$count(stoppedCards, stopped)) > 0) return 'card_stopped';
  if (monthlyLimit === null) return null;
  const paid = and(inArray(orders.status, ['paid', 'disputed']), gte(orders.paidAt, monthStart()));
  const [row] = await tx
    .select({ total: sql`coalesce(sum(${orders.amount}), 0)`.mapWith(Number) })
    .from(orders)
    .where(
      and(
        ...[inArray(orders.cardMark, marks), ne(orders.id, id)],
        or(paid, and(eq(orders.status, 'created'), isNull(orders.paidAt))),
      ),
    );
  return (row?.total ?? 0) + amount > monthlyLimit ? 'card_limit' : null;
}

/** 申し立てを受けたカードを、買い物に使えなくする。もう止めてあれば、止めた日はそのまま。 */
export async function stopCard(
  tx: Transaction,
  { id: orderId, cardMark }: Pick<Order, 'id' | 'cardMark'>,
  fallback: string | null,
): Promise<void> {
  const mark = cardMark ?? fallback;
  if (mark) await tx.insert(stoppedCards).values({ orderId, mark }).onConflictDoNothing();
}

/** 申し立てが退けられたので、カードをまた使えるようにする。同じカードへの別の申し立ては残る。 */
export async function allowCard(tx: Transaction, orderId: string): Promise<void> {
  await tx.delete(stoppedCards).where(eq(stoppedCards.orderId, orderId));
}

export function cardService(context: CoreContext) {
  const { db, cardRule } = context;

  return {
    /** 運営が、止まったカードをまた使えるようにする。orderId は、止まるもとになった注文。 */
    async allowStoppedCard(orderId: string, by: OperatorAction): Promise<void> {
      await db.transaction(async (tx) => {
        const [stopped] = await tx
          .select({ mark: stoppedCards.mark })
          .from(stoppedCards)
          .where(eq(stoppedCards.orderId, orderId));
        if (!stopped) {
          throw new ServiceError('invalid_request', {
            ja: 'このカードは、もう止まっていません',
            en: 'This card is not stopped',
          });
        }
        await tx.delete(stoppedCards).where(eq(stoppedCards.mark, stopped.mark));
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'card.allowed', subjectId: orderId },
          detail: { reason: by.reason },
        });
      });
    },

    /** 要らなくなった印を消す。注文の分は翌月の終わりに、止めたカードの分は決めた日数がたったら。 */
    async forgetCards(): Promise<void> {
      const seenAt = sql`coalesce(${orders.paidAt}, ${orders.submittedAt}, ${orders.createdAt})`;
      await db
        .update(orders)
        .set({ cardMark: null })
        .where(and(isNotNull(orders.cardMark), lt(seenAt, monthStart(new Date(), -1))));
      await db
        .delete(stoppedCards)
        .where(lt(stoppedCards.stoppedAt, dayStart(new Date(), -cardRule.stopDays)));
    },
  };
}

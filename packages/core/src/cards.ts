import { createHmac } from 'node:crypto';
import {
  and,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  not,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import { schema, type Database, type Transaction } from '@game-api/db';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import { dayStart, monthStart } from './calendar.ts';
import type { CoreContext } from './context.ts';
import { ServiceError } from './errors.ts';

const { orders, stoppedCards } = schema;

type Order = typeof orders.$inferSelect;
type Secrets = Pick<CoreContext, 'itemSecret' | 'formerItemSecrets'>;

/** 同じカードの支払いを、1つずつ順番に見るための番号。会員と開発者の番号より後に取る。 */
const CARD_LOCK = 7_305;

/** どの合言葉で作った印か。合言葉そのものは分からない。 */
const tagWith = (secret: string) =>
  createHmac('sha256', secret).update('card-mark').digest('base64url').slice(0, 8);

/**
 * 決済会社がカードに付けた番号を、読めない形に変えた印。カードの番号は受け取っていない。
 * 頭に、どの合言葉で作ったかを付ける。違う合言葉の印は、合わないのではなく、見分けられないと分かる。
 */
const markWith = (secret: string, provider: string, cardId: string) =>
  `${tagWith(secret)}.${createHmac('sha256', secret).update(`card:${provider}:${cardId}`).digest('base64url')}`;

const tagOf = (mark: string) => mark.split('.')[0] ?? '';

/** 止めてあるカードのうち、どの合言葉で作った印なのかが、いまの設定では分からないもの。 */
const isUnread = (tags: string[]) =>
  and(
    isNotNull(stoppedCards.mark),
    notInArray(sql`split_part(${stoppedCards.mark}, '.', 1)`, tags),
  );

/** 設定にある合言葉では見分けられない、止めてあるカードの数。 */
export const countUnread = (
  db: Database | Transaction,
  { itemSecret, formerItemSecrets }: Secrets,
): Promise<number> =>
  db.$count(stoppedCards, isUnread([itemSecret, ...formerItemSecrets].map(tagWith)));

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

/** まだ止めておくカード。結果の出ていない申し立ての分は、日数では切らない。 */
const stillStopped = (stopDays: number) =>
  or(isNull(stoppedCards.lostAt), gt(stoppedCards.lostAt, dayStart(new Date(), -stopDays)));

/**
 * このカードから引き落としてよいか。だめなら、そのわけを返す。
 * 注文には、先に印を付けておくこと。引き落とす途中の注文も数えるので、同時に来ても上限を超えない。
 */
export async function whyNotCard(
  tx: Transaction,
  { cardRule: { monthlyLimit, stopDays } }: Pick<CoreContext, 'cardRule'>,
  { id, amount }: Pick<Order, 'id' | 'amount'>,
  marks: string[],
): Promise<'card_stopped' | 'card_later' | 'card_limit' | null> {
  const [mark = '', ...former] = marks;
  await tx.execute(sql`select pg_advisory_xact_lock(${CARD_LOCK}, hashtext(${mark}))`);
  // いまの印にそろえておくと、断られた注文から、もとの注文をたどれる。
  if (former.length > 0) {
    await tx.update(stoppedCards).set({ mark }).where(inArray(stoppedCards.mark, former));
  }
  const stopped = and(eq(stoppedCards.mark, mark), stillStopped(stopDays));
  if ((await tx.$count(stoppedCards, stopped)) > 0) return 'card_stopped';
  // 止めてあるのがこのカードかもしれない。見回りが決済会社に聞いて印を付け直すまで、どのカードも通さない。
  const unread = and(isUnread(marks.map(tagOf)), stillStopped(stopDays));
  if ((await tx.$count(stoppedCards, unread)) > 0) return 'card_later';
  if (monthlyLimit === null) return null;
  const paid = and(inArray(orders.status, ['paid', 'disputed']), gte(orders.paidAt, monthStart()));
  // 引き落とすと決めたあとで買う人が取り消しても、引き落としは止まらない。断ったと決まるまでは数える。
  const onTheWay = and(
    ...[inArray(orders.status, ['created', 'canceled']), isNull(orders.paidAt)],
    isNull(orders.refusedReason),
  );
  const [row] = await tx
    .select({ total: sql`coalesce(sum(${orders.amount}), 0)`.mapWith(Number) })
    .from(orders)
    .where(and(...[inArray(orders.cardMark, marks), ne(orders.id, id)], or(paid, onTheWay)));
  return (row?.total ?? 0) + amount > monthlyLimit ? 'card_limit' : null;
}

/**
 * 申し立てを受けたカードを、買い物に使えなくする。結果の出ていない申し立てがなくなった時から、日数を数え始める。
 * 注文の印がもう消えているか、いまの設定では見分けられなければ、空のまま残し、tidyCards がどのカードだったかを決済会社に聞く。
 */
export async function stopCard(
  tx: Transaction,
  { itemSecret, formerItemSecrets }: Secrets,
  { id: orderId, cardMark }: Pick<Order, 'id' | 'cardMark'>,
  { isOpen }: { isOpen: boolean },
): Promise<void> {
  const lostAt = isOpen ? null : new Date();
  const known = [itemSecret, ...formerItemSecrets].map(tagWith);
  const mark = cardMark && known.includes(tagOf(cardMark)) ? cardMark : null;
  await tx
    .insert(stoppedCards)
    .values({ orderId, mark, lostAt })
    .onConflictDoUpdate({ target: stoppedCards.orderId, set: { lostAt } });
}

/** 止めてあるカードの、止めておく長さを直す。運営がもう解いていれば、何もしない。 */
export async function keepCard(
  tx: Transaction,
  orderId: string,
  { isOpen }: { isOpen: boolean },
): Promise<void> {
  if (isOpen) return;
  await tx
    .update(stoppedCards)
    .set({ lostAt: new Date() })
    .where(and(eq(stoppedCards.orderId, orderId), isNull(stoppedCards.lostAt)));
}

/** 申し立てが退けられたので、カードをまた使えるようにする。同じカードの、別の注文への申し立ては残る。 */
export async function allowCard(tx: Transaction, orderId: string): Promise<void> {
  await tx.delete(stoppedCards).where(eq(stoppedCards.orderId, orderId));
}

export function cardService(context: CoreContext) {
  const { db, cardRule, providers } = context;
  const tags = [context.itemSecret, ...context.formerItemSecrets].map(tagWith);

  return {
    /** 運営が、止まったカードをまた使えるようにする。orderId は、止まるもとになった注文。 */
    async allowStoppedCard(orderId: string, by: OperatorAction): Promise<void> {
      await db.transaction(async (tx) => {
        const [stopped] = await tx
          .delete(stoppedCards)
          .where(eq(stoppedCards.orderId, orderId))
          .returning();
        if (!stopped) {
          throw new ServiceError('invalid_request', {
            ja: 'このカードは停止されていません',
            en: 'This card is not stopped',
          });
        }
        const { mark } = stopped;
        if (mark) await tx.delete(stoppedCards).where(eq(stoppedCards.mark, mark));
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'card.allowed', subjectId: orderId },
          detail: { reason: by.reason },
        });
      });
    },

    /**
     * カードの印を片付ける。注文の分は翌月の終わりに、止めたカードの分は、負けてから決めた日数で消す。
     * 注文の印を消したあとに申し立てが届いたカードと、いまの設定では見分けられないカードは、どのカードだったかを決済会社に聞いて止める。
     */
    async tidyCards(): Promise<void> {
      const seenAt = sql`coalesce(${orders.paidAt}, ${orders.submittedAt}, ${orders.createdAt})`;
      await db
        .update(orders)
        .set({ cardMark: null })
        .where(and(isNotNull(orders.cardMark), lt(seenAt, monthStart(new Date(), -1))));
      await db.delete(stoppedCards).where(not(stillStopped(cardRule.stopDays) ?? sql`true`));
      const unknown = await db
        .select({
          ...{ orderId: stoppedCards.orderId, name: orders.provider, paymentId: orders.paymentId },
        })
        .from(stoppedCards)
        .innerJoin(orders, eq(orders.id, stoppedCards.orderId))
        .where(or(isNull(stoppedCards.mark), isUnread(tags)));
      const errors: unknown[] = [];
      for (const { orderId, name, paymentId } of unknown) {
        const provider = providers.find((one) => one.name === name);
        // 決済会社の設定が足りないだけかもしれない。印には触らず、設定のそろったサーバーに任せる。
        if (paymentId && !provider) continue;
        try {
          // 支払いの番号が残っていなければ、聞きようがない。ほかのカードまで断り続けない。
          const card = provider && paymentId ? await provider.cardOf(paymentId) : null;
          const mark = cardMark(context, name ?? '', card);
          await db.update(stoppedCards).set({ mark }).where(eq(stoppedCards.orderId, orderId));
        } catch (error) {
          errors.push(error);
        }
      }
      const count = await countUnread(db, context);
      if (count > 0) await context.onOperatorAlert({ kind: 'cards_unread', count });
      if (errors.length > 0) throw new AggregateError(errors, '止めるカードを調べられませんでした');
    },
  };
}

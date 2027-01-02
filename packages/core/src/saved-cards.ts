/**
 * 買う人が残すと選んだカード。カードは決済会社に預け、こちらは顧客の番号だけを持つ。
 * 使えるのは、そのカードを残したブラウザと、カード用の確認コードを入れたブラウザだけ。
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import type { CardChoiceView, Lang, SavedCardView } from '@game-api/contracts';
import { retryDeadlock, schema, takeLimit, type Database, type Transaction } from '@game-api/db';
import type { CardUse, PaymentProvider } from '@game-api/payments';
import { dayStart } from './calendar.ts';
import type { CoreContext, StepOptions } from './context.ts';
import { askFor } from './errands.ts';
import type { ServiceError } from './errors.ts';
import { isBoughtAfter } from './order-state.ts';
import { notFound } from './errors.ts';
import { endElsewhere } from './card-holds.ts';
import { lockMember } from './members.ts';
import { postCardChange } from './mails.ts';

const { cardRemovals, orders, savedCardBrowsers, savedCards, users } = schema;

type Order = typeof orders.$inferSelect;
type Queryable = Database | Transaction;

const [HOUR, DAY] = [60 * 60_000, 24 * 60 * 60_000];
/** 1枚のカードを使えるブラウザの数。超えたら、古いものから外す。 */
const MAX_BROWSERS = 10;
/** 会社に残った顧客を探す範囲。新しすぎるものは、まだ記録している途中かもしれない。 */
const LOOK_BACK = { from: 3 * DAY, to: HOUR };
/** これだけたっても外せなければ、運営に知らせる。 */
const TELL_AFTER = 30 * DAY;
/** 1回に片付ける数。 */
const PER_ROUND = 200;
/** マイページが、カードの見分け方を決済会社に聞ける回数。 */
const VIEWS = { max: 60, seconds: 3_600 };

/** ブラウザの Cookie に入れる印。サーバーには、読めない形でだけ残す。 */
export const newBrowserToken = () => randomBytes(32).toString('base64url');
export const browserMarkOf = (token: string) =>
  createHash('sha256').update(`card-browser:${token}`).digest('base64url');

/** 支払いの画面での扱いと、残したカードを出せないわけ。 */
export interface CardChoice {
  use: 'offer' | 'saved' | null;
  customer: string | null;
  mark: string | null;
  /** new_browser は初めてのブラウザ、spent は今日の回数を使い切ったとき。 */
  why: 'new_browser' | 'spent' | null;
}

type Rule = Pick<CoreContext, 'cardRule'>;
/** 1日に払える回数。null なら、カードを残せるようにしていない。 */
const perDay = ({ cardRule }: Rule) => cardRule.savedPerDay ?? null;
const isOn = (context: Rule) => perDay(context) !== null;

/** 残したカードで、今日払った数。引き落とす途中の注文も数える。 */
async function usedToday(tx: Queryable, userId: string, exceptOrderId?: string): Promise<number> {
  const now = new Date();
  const today = dayStart(now);
  // 日付が変わる前に入力を済ませて、いま引き落とす途中の分も数える。
  const lately = new Date(Math.min(today.getTime(), now.getTime() - HOUR));
  const onTheWay = and(
    ...[isNull(orders.paidAt), isNull(orders.refusedReason), isNotNull(orders.cardMark)],
    ...[inArray(orders.status, ['created', 'canceled']), gte(orders.submittedAt, lately)],
  );
  const [row] = await tx
    .select({ used: count() })
    .from(orders)
    .where(
      and(
        ...[eq(orders.userId, userId), eq(orders.cardUse, 'saved')],
        or(and(isBoughtAfter(today), isNull(orders.refusedReason)), onTheWay),
        exceptOrderId ? ne(orders.id, exceptOrderId) : undefined,
      ),
    );
  return row?.used ?? 0;
}

/** このブラウザでこの会員が払うときの、カードの扱いを決める。isOther は、別のカードで払うと選んだとき。 */
export async function chooseCard(
  tx: Queryable,
  context: Pick<CoreContext, 'cardRule'>,
  userId: string,
  { browser, isOther = false }: { browser: string | null; isOther?: boolean | undefined },
): Promise<CardChoice> {
  const mark = browser === null ? null : browserMarkOf(browser);
  const plain = { use: null, customer: null, mark, why: null };
  const savedPerDay = perDay(context);
  if (savedPerDay === null || mark === null || isOther) return plain;
  const card = await tx.query.savedCards.findFirst({ where: eq(savedCards.userId, userId) });
  if (!card) return { ...plain, use: 'offer' };
  const { customer } = card;
  const mine = and(eq(savedCardBrowsers.customer, customer), eq(savedCardBrowsers.mark, mark));
  if ((await tx.$count(savedCardBrowsers, mine)) === 0) return { ...plain, why: 'new_browser' };
  if ((await usedToday(tx, userId)) >= savedPerDay) return { ...plain, why: 'spent' };
  return { ...plain, use: 'saved', customer };
}

/** 決済会社に渡す形。同じ注文では、何度作っても同じになる。 */
export function cardUseOf(
  { support }: Pick<CoreContext, 'support'>,
  { cardUse, savedCustomer, language }: Pick<Order, 'cardUse' | 'savedCustomer' | 'language'>,
): CardUse | undefined {
  if (cardUse === 'saved' && savedCustomer) return { kind: 'saved', customer: savedCustomer };
  return cardUse === 'offer'
    ? { kind: 'offer', note: offerNote[language](support.serviceName[language]) }
    : undefined;
}

const offerNote: Record<Lang, (serviceName: string) => string> = {
  ja: (name) =>
    `カードを保存すると、次からは${name}のどのゲームでも、番号を入れずに払えます。買うボタンを押したときのほかに、請求することはありません。マイページでいつでも消せます。`,
  en: (name) =>
    `If you save your card, you can pay in any game on ${name} without entering the number again. You are only charged when you press the buy button. You can delete the card at any time in your account.`,
};

/**
 * 残したカードを出した支払いを、引き落としてよいか。画面を開いたあとに使えなくなったものも、ここで止める。
 * 1人ずつ順番に数えるので、会員の順番を、呼び出し側が先に取っておくこと。
 */
export async function canChargeSaved(
  tx: Transaction,
  context: Rule,
  { id, userId, savedCustomer, browserMark }: Order,
  authentication: string | null,
): Promise<boolean> {
  const savedPerDay = perDay(context);
  if (savedPerDay === null || !savedCustomer || !browserMark) return false;
  if (authentication !== 'authenticated') return false;
  const [allowed] = await tx
    .select({ mark: savedCardBrowsers.mark })
    .from(savedCardBrowsers)
    .innerJoin(savedCards, eq(savedCards.customer, savedCardBrowsers.customer))
    .where(
      and(
        ...[eq(savedCards.customer, savedCustomer), eq(savedCards.userId, userId)],
        eq(savedCardBrowsers.mark, browserMark),
      ),
    )
    .for('share');
  return allowed !== undefined && (await usedToday(tx, userId, id)) < savedPerDay;
}

/** 顧客に付いたカードを、外す列に入れる。 */
async function queueRemoval(
  tx: Transaction,
  { customer, provider }: { customer: string; provider: string },
): Promise<void> {
  // もう列にあれば時刻を変えて、いま外している最中の処理に、終わったことにさせない。
  const triedAt = sql`${cardRemovals.triedAt} + interval '1 microsecond'`;
  await tx
    .insert(cardRemovals)
    .values({ customer, provider })
    .onConflictDoUpdate({
      target: cardRemovals.customer,
      // 新しく頼まれた分として、外せないと知らせるまでの日数も数え直す。
      set: { triedAt, createdAt: new Date(), toldAt: null },
    });
  askFor('saved_cards');
}

/**
 * 消したあとのカードで払い終えた画面があれば、もう一度外す列に入れる。
 * 空にした顧客に、支払いの画面で入れたメールアドレスが、また付くことがあるため。
 */
export async function forgetAgain(
  tx: Transaction,
  { cardUse, savedCustomer }: Pick<Order, 'cardUse' | 'savedCustomer'>,
  { customer, provider }: { customer: string | null; provider: string },
): Promise<void> {
  if (cardUse !== 'saved' || savedCustomer !== null || customer === null) return;
  // 古い注文からは、カードを残していても番号を消す。いま使っているカードは外さない。
  const isKept = await tx.query.savedCards.findFirst({ where: eq(savedCards.customer, customer) });
  if (!isKept) await queueRemoval(tx, { customer, provider });
}

/** 残したカードを消す。会員の行は、呼び出し側が押さえておくこと。消すものがなければ false。 */
export async function dropSavedCard(tx: Transaction, userId: string): Promise<boolean> {
  const mine = eq(savedCards.userId, userId);
  const card = await tx.query.savedCards.findFirst({ where: mine });
  if (!card) return false;
  // 終わった注文からも、顧客の番号を消す。開いたままの支払いの画面では、もう払えなくなる。
  // 支払いの通知と待ち合わないように、注文、カードの順に押さえる。
  const { customer } = card;
  await tx.update(orders).set({ savedCustomer: null }).where(eq(orders.savedCustomer, customer));
  await tx.delete(savedCards).where(mine);
  await queueRemoval(tx, card);
  return true;
}

/** ほかのブラウザで、残したカードと、開いている枠を使えなくする。kept は、押したブラウザの印。カードは残る。 */
export async function forgetCardBrowsers(
  tx: Transaction,
  userId: string,
  kept: string | null,
): Promise<void> {
  const mine = tx
    .select({ customer: savedCards.customer })
    .from(savedCards)
    .where(eq(savedCards.userId, userId));
  await tx
    .delete(savedCardBrowsers)
    .where(
      and(
        inArray(savedCardBrowsers.customer, mine),
        kept === null ? undefined : ne(savedCardBrowsers.mark, browserMarkOf(kept)),
      ),
    );
  await endElsewhere(tx, userId, kept === null ? null : browserMarkOf(kept));
}

/** ブラウザを足す。多すぎれば、古いものから外す。もう使えるブラウザなら false。 */
async function addBrowser(tx: Transaction, customer: string, mark: string): Promise<boolean> {
  const added = await tx
    .insert(savedCardBrowsers)
    .values({ customer, mark })
    .onConflictDoNothing()
    .returning();
  const newest = tx
    .select({ mark: savedCardBrowsers.mark })
    .from(savedCardBrowsers)
    .where(eq(savedCardBrowsers.customer, customer))
    .orderBy(desc(savedCardBrowsers.createdAt))
    .limit(MAX_BROWSERS);
  await tx
    .delete(savedCardBrowsers)
    .where(
      and(eq(savedCardBrowsers.customer, customer), notInArray(savedCardBrowsers.mark, newest)),
    );
  return added.length > 0;
}

const noCard = () => notFound('保存したカード');

export function savedCardService(context: CoreContext) {
  const { db, providers, onOperatorAlert, termsVersion } = context;
  const providerOf = (name: string | null): PaymentProvider | undefined =>
    providers.find((one) => one.name === name);

  /** 支払いでできた顧客を、残したカードとして記録するか、外す列に入れるかを決める。 */
  async function decide(order: Order, customer: string, provider: PaymentProvider): Promise<void> {
    const isGood = order.paidAt !== null && order.authentication === 'authenticated';
    const chosen = isOn(context) && isGood ? await provider.savedCard(customer) : null;
    await db.transaction(async (tx) => {
      const { id, userId, browserMark, checkoutStartedAt } = order;
      // 退会やログアウトと同じ順に、会員、注文の順で押さえる。
      const [member] = await tx
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .for('no key update');
      const [mine] = await tx
        .update(orders)
        .set({ newCustomer: null })
        .where(and(eq(orders.id, id), eq(orders.newCustomer, customer)))
        .returning({ mark: orders.browserMark });
      if (!mine) return;
      const isActive = member?.status === 'active' && !member.deletedAt;
      // 払い終える途中でアドレスを変えたら、注文の印が消えている。そのカードは残さない。
      // 見回りが先に見つけて、もう外すことにした分は、残さない。
      const isLeaving = (await tx.$count(cardRemovals, eq(cardRemovals.customer, customer))) > 0;
      const [saved] =
        chosen && isActive && !isLeaving && mine.mark
          ? await tx
              .insert(savedCards)
              .values({ customer, userId, termsVersion, provider: provider.name })
              .onConflictDoNothing()
              .returning()
          : [];
      if (!saved) return queueRemoval(tx, { customer, provider: provider.name });
      const forgotten = member?.devicesForgottenAt ?? null;
      // 払っている間に「すべての端末でログアウト」を押されていたら、このブラウザでも確かめ直す。
      const isStill = !forgotten || (checkoutStartedAt !== null && checkoutStartedAt > forgotten);
      if (browserMark && isStill) await addBrowser(tx, customer, browserMark);
      await postCardChange(tx, 'card_saved', userId);
    });
  }

  return {
    /** カードを残せるようにしているか。 */
    savesCards: isOn(context),
    newBrowserToken,

    /** 買う前の画面に出す、残したカードの扱い。 */
    async viewCardChoice(userId: string, browser: string | null): Promise<CardChoiceView> {
      const { use, why } = await chooseCard(db, context, userId, { browser: browser ?? '' });
      return { savedCard: use === 'saved' ? 'shown' : why };
    },

    /** マイページに出す、残したカード。見分け方は、そのつど決済会社に聞く。聞けなければ、あることだけを返す。 */
    async viewSavedCard(userId: string): Promise<SavedCardView> {
      const row = await db.query.savedCards.findFirst({ where: eq(savedCards.userId, userId) });
      if (!row) return { saved: null };
      const canAsk = await takeLimit(db, `card-views:${userId}`, VIEWS);
      const card = canAsk
        ? await providerOf(row.provider)
            ?.savedCard(row.customer)
            .catch(() => null)
        : null;
      return { saved: { since: row.createdAt.toISOString(), card: card ?? null } };
    },

    /** 残したカードを消す。その場で使えなくなり、決済会社からはこのあと外す。 */
    async removeSavedCard(userId: string): Promise<void> {
      const isDropped = await retryDeadlock(db, async (tx) => {
        await lockMember(tx, userId);
        return dropSavedCard(tx, userId);
      });
      if (!isDropped) throw noCard();
    },

    /** このブラウザでも、残したカードを使えるようにする。recheck は、カード用の確認コードの確かめ。 */
    async allowCardBrowser(
      userId: string,
      browser: string,
      recheck: (tx: Transaction, email: string | null) => Promise<ServiceError | null>,
    ): Promise<void> {
      const refused = await db.transaction(async (tx) => {
        const member = await lockMember(tx, userId);
        const card = await tx.query.savedCards.findFirst({ where: eq(savedCards.userId, userId) });
        if (!card || !isOn(context)) return noCard();
        const reason = await recheck(tx, member.email);
        if (reason) return reason;
        if (await addBrowser(tx, card.customer, browserMarkOf(browser)))
          await postCardChange(tx, 'card_browser', userId);
        return null;
      });
      if (refused) throw refused;
    },

    /** 支払いでできた顧客の行き先を決め、要らないカードを決済会社から外す。済まない分は残し、次の回にやり直す。 */
    async settleSavedCards({ signal, onStep }: StepOptions = {}): Promise<void> {
      const errors: unknown[] = [];
      const made = await db
        .select()
        .from(orders)
        .where(
          and(
            isNotNull(orders.newCustomer),
            or(
              ...[isNotNull(orders.paidAt), isNotNull(orders.refusedReason)],
              // 引き落とした知らせが届かないままの分も、いつまでも残さない。
              lt(orders.submittedAt, new Date(Date.now() - 2 * DAY)),
            ),
          ),
        )
        .limit(PER_ROUND);
      for (const order of made) {
        if (signal?.aborted) return;
        const provider = providerOf(order.provider);
        if (!provider || !order.newCustomer) continue;
        await decide(order, order.newCustomer, provider).catch((e: unknown) => errors.push(e));
        onStep?.();
      }
      const waiting = await db
        .select()
        .from(cardRemovals)
        .orderBy(asc(cardRemovals.triedAt))
        .limit(PER_ROUND);
      for (const { customer, provider } of waiting) {
        if (signal?.aborted) return;
        const isThis = eq(cardRemovals.customer, customer);
        try {
          const triedAt = new Date();
          await db.update(cardRemovals).set({ triedAt }).where(isThis);
          const company = providerOf(provider);
          if (!company) continue;
          await company.forgetCards(customer);
          // 外している間にまた頼まれていたら、次の回でもう一度外す。
          await db.delete(cardRemovals).where(and(isThis, eq(cardRemovals.triedAt, triedAt)));
        } catch (error) {
          errors.push(error);
        }
        onStep?.();
      }
      if (errors.length > 0) throw new AggregateError(errors, '保存したカードを片付けられません');
    },

    /** 控えそこねた顧客を決済会社の側から探し、ずっと外せないカードを運営に知らせる。 */
    async findLostCards(): Promise<void> {
      const now = Date.now();
      const errors: unknown[] = [];
      const range = {
        since: new Date(now - LOOK_BACK.from),
        until: new Date(now - LOOK_BACK.to),
      };
      // カードを残せる画面を、このあいだに1つも出していなければ、聞くまでもない。
      const offered = await db.query.orders.findFirst({
        columns: { id: true },
        where: and(eq(orders.cardUse, 'offer'), gte(orders.createdAt, range.since)),
      });
      for (const provider of offered ? providers : []) {
        try {
          const found = await provider.listCustomers(range);
          for (const customer of found) {
            // 決まると、注文から消えて、残したカードに移る。この順に見れば、間に決まっても見落とさない。
            const isWaiting = (await db.$count(orders, eq(orders.newCustomer, customer))) > 0;
            const isSaved = (await db.$count(savedCards, eq(savedCards.customer, customer))) > 0;
            if (!isWaiting && !isSaved)
              await db
                .insert(cardRemovals)
                .values({ customer, provider: provider.name })
                .onConflictDoNothing();
          }
          if (found.length > 0) askFor('saved_cards');
        } catch (error) {
          errors.push(error);
        }
      }
      const late = await db
        .update(cardRemovals)
        .set({ toldAt: new Date() })
        .where(
          and(isNull(cardRemovals.toldAt), lt(cardRemovals.createdAt, new Date(now - TELL_AFTER))),
        )
        .returning();
      if (late.length > 0) await onOperatorAlert({ kind: 'cards_kept', count: late.length });
      if (errors.length > 0)
        throw new AggregateError(errors, '決済会社に残った顧客を調べられません');
    },
  };
}

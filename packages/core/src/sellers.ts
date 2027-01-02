import { randomUUID } from 'node:crypto';
import {
  and,
  countDistinct,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type {
  SalesStopCause,
  SalesView,
  SellerView,
  StartSellingView,
  Words,
} from '@game-api/contracts';
import {
  schema,
  type Database,
  type MailLetter,
  type OperatorAlert,
  type Transaction,
} from '@game-api/db';
import {
  actorOf,
  operatorActor,
  record,
  type DeveloperActor,
  type OperatorAction,
} from './audit.ts';
import { dropConfirmed, refreshAccount, usedThisMonth } from './banks.ts';
import { requireBankCheck } from './limits.ts';
import { monthStart } from './calendar.ts';
import { mayBePaid } from './checkouts.ts';
import type { CoreContext } from './context.ts';
import { isHeld, resumeHeld } from './holds.ts';
import { askFor } from './errands.ts';
import { ServiceError, notFound } from './errors.ts';
import { isBoughtAfter, isBoughtSince, paymentKey } from './order-state.ts';
import {
  closingDate,
  closingPayout,
  developerShare,
  termsFor,
  unpaidShare,
  unsettledEntries,
} from './settlement.ts';
import { postToDeveloper } from './mails.ts';
import { requireSameSites, requireUnlisted } from './site-list.ts';

const {
  developerBanks,
  developers,
  games,
  orders,
  payoutAccounts,
  players,
  providerEvents,
  users,
  products,
  productVersions,
} = schema;

/** 同じ口座の開発者の売上を、1つずつ順番に数えるための番号。 */
const BANK_LOCK = 7_306;

/**
 * 誰でも開発者になれるようにするための守り。
 * 本物のお金で売れるのは振込先を登録した人だけで、売り始めは額も限る。おかしな支払いが続いたら自動で止める。
 */
export function sellerService(context: CoreContext) {
  const { db, payoutProviders, payoutRules, sellerRules } = context;
  const shareOf = (gross: number) => developerShare(payoutRules, gross);

  async function findSeller(developerId: string) {
    const [row] = await db
      .select({
        ...{ limit: developers.monthlySalesLimit, closedAt: developers.closedAt },
        isByHand: developers.isSalesLimitByHand,
        ...{ status: payoutAccounts.status, country: payoutAccounts.country },
      })
      .from(developers)
      .leftJoin(payoutAccounts, eq(payoutAccounts.developerId, developers.id))
      .where(eq(developers.id, developerId));
    if (!row) throw notFound('開発者');
    return row;
  }

  async function viewSeller(developerId: string): Promise<SellerView> {
    const { status, limit, isByHand, closedAt } = await findSeller(developerId);
    const hasNext = limit !== null && sellerRules.monthlySalesSteps.some((step) => step > limit);
    return {
      ...{ status: status ?? 'none', monthlySalesLimit: limit, closed: closedAt !== null },
      limitRises: hasNext && !isByHand,
    };
  }

  async function emailOf(developerId: string): Promise<string> {
    const [row] = await db
      .select({ email: users.email })
      .from(developers)
      .innerJoin(users, eq(users.id, developers.userId))
      .where(eq(developers.id, developerId));
    if (!row?.email) throw notFound('開発者のメールアドレス');
    return row.email;
  }

  return {
    viewSeller,

    /** 今月の売れ方と、まだ振り込んでいない分。上限の残りは、支払いを断るときと同じ数え方をする。 */
    async viewSales(developerId: string): Promise<SalesView> {
      const { limit, country } = await findSeller(developerId);
      const { minimum, cost } = termsFor(payoutRules, country ?? HOME);
      const sold = await db
        .select({
          ...{ gameName: games.name, name: productVersions.name, productId: products.id },
          ...{ version: productVersions.version, amount: orders.amount },
        })
        .from(orders)
        .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
        .innerJoin(products, eq(products.id, productVersions.productId))
        .innerJoin(games, eq(games.id, products.gameId))
        .where(and(eq(games.developerId, developerId), paidThisMonth()));
      const lines = [...Map.groupBy(sold, ({ productId }) => productId).values()].map((rows) => {
        // 名前を変えた商品は、いちばん新しい名前でまとめる。
        const { gameName, name } = rows.reduce((a, b) => (b.version > a.version ? b : a));
        const total = rows.reduce((sum, { amount }) => sum + amount, 0);
        return { gameName, name, count: rows.length, total };
      });
      const total = lines.reduce((sum, line) => sum + line.total, 0);
      const counted = limit === null ? 0 : await soldThisMonth(db, developerId, paidOrOpen());
      const unsettled = await unsettledEntries(db, developerId);
      const { unpaid, refundFees } = unpaidShare(payoutRules, unsettled);
      const held = await unsettledEntries(db, developerId, isHeld);
      return {
        ...{ total, share: shareOf(total) },
        remaining: limit === null ? null : Math.max(0, limit - counted),
        held: unpaidShare(payoutRules, held).unpaid,
        ...{ unpaid, minimumPayout: minimum, servicePercent: payoutRules.servicePercent },
        ...{ refundFees, refundFeePercent: payoutRules.paymentFeePercent },
        closing: {
          ...{ cost, amount: closingPayout({ minimum, cost }, unpaid).amount },
          date: closingDate(
            new Date(Math.max(0, ...unsettled.map((e) => e.paidAt?.getTime() ?? 0))),
          ),
        },
        products: lines.sort((a, b) => b.total - a.total),
      };
    },

    /** 本人確認と振込先の入力を始めるか、続きから開く。済むと、自動で売れるようになる。 */
    async startSelling(actor: DeveloperActor, country: string): Promise<StartSellingView> {
      const { developerId } = actor;
      await requireBankCheck(context, developerId);
      const known = await db.query.payoutAccounts.findFirst({
        where: eq(payoutAccounts.developerId, developerId),
      });
      // 国によって会社が変わる。登録したあとは、その会社の続きだけを開く。
      const provider = known
        ? payoutProviders.find(({ name }) => name === known.provider)
        : payoutProviders.find(({ countries }) => countries.includes(country));
      if (!provider) {
        throw new ServiceError('invalid_request', {
          ja: 'この国の口座には、まだ振り込めません。テスト購入は、そのまま使えます',
          en: 'Payouts to bank accounts in this country are not available yet. Test purchases still work',
        });
      }
      // もう口座が入っていれば、口座の欄は出さない。替えるときは、本人と確かめてから別の欄を開く。
      if (known) await refreshAccount(context, provider, known.reference, actorOf(actor));
      const [bank] = await db
        .select({ id: payoutAccounts.bankId, since: payoutAccounts.bankSince })
        .from(payoutAccounts)
        .where(eq(payoutAccounts.developerId, developerId));
      const collectsBank = !bank?.id;
      // ここで口座の欄を開けるのは、確かめていない人かもしれない。前に確かめた分は、使えなくする。
      if (collectsBank && bank?.since) await dropConfirmed(db, developerId);
      const isFirstBank = !bank?.since;
      const { reference, action } = await provider.startOnboarding({
        ...{ developerId, email: await emailOf(developerId), country: known?.country ?? country },
        ...{ reference: known?.reference ?? null, collectsBank },
      });
      await db
        .insert(payoutAccounts)
        .values({
          ...{ developerId, provider: provider.name, reference, country, status: 'incomplete' },
          // 状態は、まだ聞いていない。
          updatedAt: new Date(0),
        })
        .onConflictDoNothing({ target: payoutAccounts.developerId });
      if (!known) await refreshAccount(context, provider, reference, actorOf(actor));
      return { ...(await viewSeller(developerId)), action, collectsBank, isFirstBank };
    },

    /**
     * 販売をやめるか、もう一度始める。やめても、買った人は使い続けられる。
     * 残りの取り分は、最後に売れた分の精算のときに振り込む。
     */
    async setClosed(actor: DeveloperActor, closed: boolean): Promise<SellerView> {
      await db.transaction((tx) => closeDeveloper(tx, actor, closed));
      return viewSeller(actor.developerId);
    },

    /** 運営が、1人の開発者の上限を変える。null なら外す。 */
    async setMonthlySalesLimit(
      developerId: string,
      limit: number | null,
      by: OperatorAction,
    ): Promise<void> {
      await db.transaction(async (tx) => {
        const updated = await tx
          .update(developers)
          .set({ monthlySalesLimit: limit, isSalesLimitByHand: true })
          .where(eq(developers.id, developerId))
          .returning();
        if (updated.length === 0) throw notFound('開発者');
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'developer.sales_limit_changed', developerId },
          detail: { limit, reason: by.reason },
        });
      });
    },

    /** 運営が販売だけを止める。買った品は使えるままになる。 */
    stopSales: (gameId: string, by: OperatorAction) =>
      db.transaction((tx) =>
        stopSales(tx, gameId, { by: 'operator', reason: by.reason, actor: operatorActor(by) }),
      ),

    /** 販売を再開する。登録したページが、危険なサイトの一覧にまだ載っていれば断る。 */
    async resumeSales(gameId: string, by: OperatorAction): Promise<void> {
      const looked = await requireUnlisted(context, gameId);
      await db.transaction(async (tx) => {
        // 注文、ゲームの順に行を押さえる。申し立ての通知も、この順で動く。
        await resumeHeld(tx, gameId);
        await requireSameSites(tx, gameId, looked);
        const [game] = await tx
          .update(games)
          .set({
            ...{ salesStoppedAt: null, salesStoppedReason: null, salesStoppedBy: null },
            listedSite: null,
            salesReviewedAt: new Date(),
          })
          .where(eq(games.id, gameId))
          .returning();
        if (!game) throw notFound('ゲーム');
        askFor('guides');
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'game.sales_resumed' },
          ...{ developerId: game.developerId, gameId, detail: { reason: by.reason } },
        });
        await tellSales(tx, gameId, (gameName) => ({ kind: 'sales_resumed', gameName }));
      });
    },
  };
}

/** 口座を登録する前の人に、条件を見せるときの国。いま登録できるのは、国内だけ。 */
const HOME = 'JP';

/** もうその状態なら、何もしない。 */
export async function closeDeveloper(
  tx: Transaction,
  actor: DeveloperActor,
  closed: boolean,
): Promise<void> {
  const { developerId } = actor;
  const changed = await tx
    .update(developers)
    .set({ closedAt: closed ? new Date() : null })
    .where(
      and(
        eq(developers.id, developerId),
        closed ? isNull(developers.closedAt) : isNotNull(developers.closedAt),
      ),
    )
    .returning();
  askFor('guides');
  if (changed.length === 0) return;
  const action = closed ? 'developer.closed' : 'developer.reopened';
  await record(tx, { actor: actorOf(actor), action, developerId });
}

export const tellSales = (
  tx: Transaction,
  gameId: string,
  write: (gameName: string) => MailLetter,
) => postToDeveloper(tx, gameId, write, `sales:${randomUUID()}`);

/** 止めたら true。もう止まっていれば何もしない。 */
export async function stopSales(
  tx: Transaction,
  gameId: string,
  { by, reason, actor }: { by: SalesStopCause; reason: string; actor: string },
): Promise<boolean> {
  const [game] = await tx.select().from(games).where(eq(games.id, gameId)).for('no key update');
  if (!game) throw notFound('ゲーム');
  if (game.salesStoppedAt) return false;
  await tx
    .update(games)
    .set({ salesStoppedAt: new Date(), salesStoppedReason: reason, salesStoppedBy: by })
    .where(eq(games.id, gameId));
  askFor('guides');
  await record(tx, {
    ...{ actor, action: 'game.sales_stopped', developerId: game.developerId, gameId },
    detail: { reason },
  });
  await tellSales(tx, gameId, (gameName) => ({ kind: 'sales_stopped', gameName, by }));
  return true;
}

/** 申し立てか警告が届いた注文を、ゲームごとに数える。決めた件数になったら、そのゲームの販売を止める。 */
export async function stopRiskyGame(
  tx: Transaction,
  { sellerRules }: Pick<CoreContext, 'sellerRules'>,
  orderId: string,
): Promise<OperatorAlert | null> {
  // ゲームの行を押さえてから数える。同時に届いた2件が、互いを見落とさないように。
  const [source] = await tx
    .select({ gameId: players.gameId, since: games.salesReviewedAt })
    .from(orders)
    .innerJoin(players, eq(players.id, orders.playerId))
    .innerJoin(games, eq(games.id, players.gameId))
    .where(eq(orders.id, orderId))
    .for('no key update', { of: games });
  if (!source) return null;
  const { gameId, since } = source;
  const [counted] = await tx
    .select({ reports: countDistinct(paymentKey()) })
    .from(providerEvents)
    .innerJoin(
      orders,
      and(
        eq(orders.paymentId, providerEvents.paymentId),
        eq(orders.provider, providerEvents.provider),
      ),
    )
    .innerJoin(players, eq(players.id, orders.playerId))
    .where(
      and(
        inArray(providerEvents.type, ['payment.fraud_warning', 'payment.disputed']),
        eq(players.gameId, gameId),
        since ? gte(providerEvents.receivedAt, since) : undefined,
      ),
    );
  const reports = counted?.reports ?? 0;
  if (reports < sellerRules.stopSalesAfterReports) return null;
  const reason = `申し立てか不正利用の警告が${reports}件届いた`;
  const stopped = await stopSales(tx, gameId, { by: 'reports', reason, actor: 'system' });
  return stopped ? { kind: 'sales_stopped', gameId, reason } : null;
}

const LIMIT_REACHED = {
  ja: 'このゲームは、今月販売できる上限に達しました。来月になると、また購入できます',
  en: 'This game has reached its sales limit for this month. You can buy again next month',
};

/** 開発者が販売を始めていないか、止まっている理由。売れるなら null。遊ぶ人にも、そのまま見せる。 */
async function whyClosed(db: Database | Transaction, gameId: string): Promise<Words | null> {
  const [game] = await db
    .select({
      ...{ stoppedAt: games.salesStoppedAt, account: payoutAccounts.status },
      closedAt: developers.closedAt,
    })
    .from(games)
    .innerJoin(developers, eq(developers.id, games.developerId))
    .leftJoin(payoutAccounts, eq(payoutAccounts.developerId, games.developerId))
    .where(eq(games.id, gameId));
  if (!game) throw notFound('ゲーム');
  if (game.closedAt)
    return {
      ja: 'このゲームは、販売を終えました。すでに買ったものは、そのまま使えます',
      en: 'This game has stopped selling. Anything you bought before still works',
    };
  if (game.stoppedAt) {
    return {
      ja: 'このゲームは、現在販売を止めています。すでに買ったものは、そのまま使えます',
      en: 'Sales for this game are paused right now. Anything you bought before still works',
    };
  }
  return game.account === 'ready'
    ? null
    : { ja: 'このゲームは、まだ販売を始めていません', en: 'This game has not started selling yet' };
}

/** いま、この額のものを本物のお金で買えない理由。支払いを断る前に、画面で知らせるために使う。 */
export async function whyNotForSale(
  db: Database | Transaction,
  gameId: string,
  amount: number,
): Promise<Words | null> {
  const closed = await whyClosed(db, gameId);
  if (closed) return closed;
  const [seller] = await db
    .select({ developerId: developers.id, limit: developers.monthlySalesLimit })
    .from(games)
    .innerJoin(developers, eq(developers.id, games.developerId))
    .where(eq(games.id, gameId));
  if (!seller || seller.limit === null) return null;
  // 払い終わっていない人の分まで数えると、その人がやめたときに、買える人を断ってしまう。
  const sold = await soldThisMonth(
    db,
    seller.developerId,
    or(paidThisMonth(), returnedThisMonth()),
  );
  return sold + amount > seller.limit ? LIMIT_REACHED : null;
}

/** 開発者の月の上限を超える。開いたままの画面を閉じれば、買えることがある。 */
export class SellerLimitError extends ServiceError {
  readonly developerId: string;
  /** 開発者の上限で、あといくら空けば買えるか。足りていれば 0。 */
  readonly over: number;
  /** 本人の画面を、あといくら閉じれば買えるか。足りていれば 0。 */
  readonly ownOver: number;

  constructor(developerId: string, { over, ownOver }: { over: number; ownOver: number }) {
    super(
      'not_for_sale',
      over > 0
        ? LIMIT_REACHED
        : {
            ja: 'ほかの支払いの画面が開いたままです。その支払いを終えるか画面を閉じてから、もう一度お試しください',
            en: 'Another payment screen is still open. Finish or close it, then try again',
          },
    );
    this.developerId = developerId;
    this.over = over;
    this.ownOver = ownOver;
  }
}

/** 開発者が販売を始めていて、止まってもいないか。 */
export async function requireForSale(db: Database | Transaction, gameId: string): Promise<void> {
  const reason = await whyClosed(db, gameId);
  if (reason) throw new ServiceError('not_for_sale', reason);
}

/**
 * 開発者の月の上限を超えないか。支払いを始める前に、開発者の行を押さえて数える。
 * 上限の8割を初めて超えるときは、運営への知らせを返す。
 */
export async function requireSeller(
  tx: Transaction,
  { openPercent = 20 }: CoreContext['sellerRules'],
  gameId: string,
  charge: { userId: string; amount: number; orderId: string },
): Promise<OperatorAlert | null> {
  const [seller] = await tx
    .select({ developerId: developers.id, limit: developers.monthlySalesLimit })
    .from(games)
    .innerJoin(developers, eq(developers.id, games.developerId))
    .where(eq(games.id, gameId))
    .for('no key update', { of: developers });
  if (!seller) throw notFound('ゲーム');
  const { developerId, limit } = seller;
  await requireForSale(tx, gameId);
  if (limit === null) return null;
  await waitForBank(tx, developerId);

  const sold = await soldThisMonth(tx, developerId, paidOrOpen(charge.orderId));
  const after = sold + charge.amount;
  // 1人が開いたままの画面で、ほかの人の買える分をふさがないようにする。閉じようのない画面は数えない。
  const own = await soldThisMonth(
    tx,
    developerId,
    and(
      ...[eq(orders.userId, charge.userId), mayBePaid(charge.orderId)],
      isNotNull(orders.providerReference),
    ),
  );
  const over = Math.max(after - limit, 0);
  // 割合より高い品でも、ほかに開いていなければ買える。
  const ownOver = Math.max(Math.min(own, own + charge.amount - (limit * openPercent) / 100), 0);
  if (over > 0 || ownOver > 0) throw new SellerLimitError(developerId, { over, ownOver });
  const near = limit * 0.8;
  return sold < near && after >= near
    ? { kind: 'sales_near_limit', developerId, sold: after, limit }
    : null;
}

const paidThisMonth = () => and(eq(orders.isTest, false), isBoughtSince(monthStart()));

/** 動かずに返した分。上限には数えて、買って返す繰り返しで、戻らない手数料をいくらでも増やせないようにする。 */
const returnedThisMonth = () =>
  and(
    ...[eq(orders.status, 'refunded'), eq(orders.refundCause, 'broken')],
    isBoughtAfter(monthStart()),
  );

/** まだ払われるかもしれない、ほかの注文も入れる。 */
const paidOrOpen = (exceptOrderId?: string) =>
  or(paidThisMonth(), returnedThisMonth(), mayBePaid(exceptOrderId));

/** 払い終えた注文だけで、開発者の上限を超えたか。支払いの通知が届いたときに見直す。 */
export async function isOverSalesLimit(
  tx: Transaction,
  { developerId, amount }: { developerId: string; amount: number },
): Promise<boolean> {
  const developer = await tx.query.developers.findFirst({ where: eq(developers.id, developerId) });
  const limit = developer?.monthlySalesLimit ?? null;
  if (limit === null) return false;
  await waitForBank(tx, developerId);
  const sold = await soldThisMonth(tx, developerId, or(paidThisMonth(), returnedThisMonth()));
  return sold + amount > limit;
}

/**
 * 同じ口座の開発者の分が同時に来ても、互いを見落とさないようにする。
 * 開発者の番号より後に取る。口座がいくつもあるときは、行き詰まらないように、決まった順に取る。
 */
async function waitForBank(tx: Transaction, developerId: string): Promise<void> {
  const banks = await tx
    .selectDistinct({ key: sql`hashtext(${developerBanks.fingerprint})`.mapWith(Number) })
    .from(developerBanks)
    .where(and(eq(developerBanks.developerId, developerId), usedThisMonth()));
  const keys = banks.map(({ key }) => key).sort((a, b) => a - b);
  for (const key of keys) await tx.execute(sql`select pg_advisory_xact_lock(${BANK_LOCK}, ${key})`);
}

/**
 * 本人と、今月同じ口座を使った、ほかの開発者。上限が外れた人は除き、販売をやめた人は入れる。
 * 先に番号だけを読む。集計の中で探すと、注文の表を全部読むことになる。
 */
export async function sellingTogether(
  db: Database | Transaction,
  developerId: string,
): Promise<string[]> {
  const own = alias(developerBanks, 'own_bank');
  const others = await db
    .selectDistinct({ id: developers.id })
    .from(own)
    .innerJoin(
      developerBanks,
      and(
        eq(developerBanks.provider, own.provider),
        eq(developerBanks.fingerprint, own.fingerprint),
      ),
    )
    .innerJoin(developers, eq(developers.id, developerBanks.developerId))
    .where(
      and(
        ...[eq(own.developerId, developerId), usedThisMonth(own.leftAt), usedThisMonth()],
        ...[ne(developers.id, developerId), isNotNull(developers.monthlySalesLimit)],
      ),
    );
  return [developerId, ...others.map(({ id }) => id)];
}

/**
 * 日本の暦の今月に、その開発者のゲームで売れた額。どの注文を数えるかは、呼び出し側が選ぶ。
 * 登録を分けて上限を増やせないように、同じ口座を使うほかの開発者の分も合わせる。
 */
async function soldThisMonth(
  tx: Database | Transaction,
  developerId: string,
  counted: SQL | undefined,
): Promise<number> {
  const [row] = await tx
    .select({ total: sql`coalesce(sum(${orders.amount}), 0)`.mapWith(Number) })
    .from(orders)
    .innerJoin(players, eq(players.id, orders.playerId))
    .innerJoin(games, eq(games.id, players.gameId))
    .where(and(inArray(games.developerId, await sellingTogether(tx, developerId)), counted));
  return row?.total ?? 0;
}

/** 自分のゲームの品は、お金を動かして買えない。盗んだカードで自分の売上を作るのを防ぐ。 */
export async function ownsGame(
  db: Database | Transaction,
  userId: string,
  gameId: string,
): Promise<boolean> {
  const [own] = await db
    .select({ id: games.id })
    .from(games)
    .innerJoin(developers, eq(developers.id, games.developerId))
    .where(and(eq(games.id, gameId), eq(developers.userId, userId)));
  return own !== undefined;
}

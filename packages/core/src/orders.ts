import { and, asc, eq, gte, inArray, isNull, or } from 'drizzle-orm';
import type {
  Lang,
  CheckoutView,
  CreateOrderInput,
  OrderView,
  ProductView,
  RefundMethod,
  StartCheckoutInput,
  UndeliveredOrder,
} from '@game-api/contracts';
import { schema, type ProductDefinition, type Transaction } from '@game-api/db';
import type { PaymentProvider } from '@game-api/payments';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import { loadItemNames, toProductView } from './catalog.ts';
import { canStillPay, closeCheckout, closeIdle, closeLeftOpen, deadlineOf } from './checkouts.ts';
import { requireProven } from './checks.ts';
import type { CoreContext } from './context.ts';
import { requireCountry } from './countries.ts';
import { requirePurchasesOpen } from './stops.ts';
import { ServiceError, notFound, one } from './errors.ts';
import { fulfill, reverse, type Order } from './fulfillment.ts';
import { canReturn, DELIVERED, statusFor } from './order-state.ts';
import { lockPlayer } from './items.ts';
import { lockMember, MonthlyLimitError, requireBuyer } from './members.ts';
import { requireUnderLimit } from './limits.ts';
import { postOrder } from './mails.ts';
import { requireRoom, tellIfFull } from './loss-limit.ts';
import { requireVisit } from './origins.ts';
import { requireActiveGame, requirePlayer } from './players.ts';
import { quote } from './pricing.ts';
import { findProduct, requireActive } from './products.ts';
import {
  canRefundOtherwise,
  chargeRefundFee,
  claimByOperator,
  restoreShare,
  type RefundCause,
} from './refunds.ts';
import { browserMarkOf, cardUseOf, chooseCard, type CardChoice } from './saved-cards.ts';
import { buyFromHold, holdClosed, isHoldUsed, lockForHold, requireHold } from './hold-purchase.ts';
import { requireForSale, requireSeller, SellerLimitError } from './sellers.ts';
import { definitionItemIds, isUnlock, ownsUnlock } from './unlocks.ts';
import { matchReturned } from './shared-refunds.ts';
import { askFor, askToCloseCheckouts } from './errands.ts';

const { gachaDraws, games, itemGrants, items, orders, players, products, productVersions } = schema;

/** 注文を見られる立場。どれか1つを必ず指定させ、条件の付け忘れで他人の注文が見えないようにする。 */
export type OrderViewer = { playerId: string } | { userId: string } | { gameId: string };

/** 依頼の送り元。回数の上限を数え、売ってよい国かを見るのに使う。 */
export interface Client {
  ip?: string | null | undefined;
  /** 接続元の国の2文字の記号。分からなければ null にし、売らない。 */
  country?: string | null | undefined;
  /** 買う人の画面の言葉。 */
  lang?: Lang;
  /** 残したカードを使うブラウザを見分ける Cookie。なければ、カードを残すかも聞かない。 */
  browser?: string | null | undefined;
}

/** 入力が済んだのに支払いの通知が来ない注文を、「確かめている途中」として見せる長さ。 */
const PENDING_MS = 24 * 60 * 60 * 1000;

export function findProvider(providers: PaymentProvider[], name: string | null): PaymentProvider {
  const provider = providers.find((p) => p.name === name);
  if (!provider) throw new Error(`payment provider is not configured: ${name}`);
  return provider;
}

export function orderService(context: CoreContext) {
  const { db, providers, purchaseGuard, onOperatorAlert } = context;

  async function getOrder(orderId: string, viewer: OrderViewer): Promise<OrderView> {
    const allowed =
      'playerId' in viewer
        ? eq(players.id, viewer.playerId)
        : 'userId' in viewer
          ? eq(orders.userId, viewer.userId)
          : eq(games.id, viewer.gameId);
    const [row] = await db
      .select({
        order: orders,
        version: productVersions,
        productKey: products.key,
        playerId: players.id,
        gameId: games.id,
      })
      .from(orders)
      .innerJoin(players, eq(players.id, orders.playerId))
      .innerJoin(games, eq(games.id, players.gameId))
      .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
      .innerJoin(products, eq(products.id, productVersions.productId))
      .where(and(eq(orders.id, orderId), allowed));
    if (!row) throw notFound('注文');

    const { order, version, productKey, playerId, gameId } = row;
    const names = await loadItemNames(db, gameId, definitionItemIds(version.definition));
    const { id, draws, amount, currency, isTest } = order;
    const status = statusFor(order);
    return {
      ...{ id, gameId, playerId },
      product: toProductView(context, productKey, version, names),
      ...{ draws, amount, currency, status, isTest },
      refused: 'userId' in viewer ? order.refusedReason : null,
      createdAt: order.createdAt.toISOString(),
      received: await receivedItems(order.id, version.definition.kind),
    };
  }

  function receivedItems(orderId: string, kind: ProductDefinition['kind']) {
    if (kind === 'gacha') {
      return db
        .select({ id: items.key, name: items.name })
        .from(gachaDraws)
        .innerJoin(items, eq(items.id, gachaDraws.itemId))
        .where(eq(gachaDraws.orderId, orderId))
        .orderBy(asc(gachaDraws.drawIndex))
        .then((rows) => rows.map((r) => ({ ...r, count: 1 })));
    }
    return db
      .select({ id: items.key, name: items.name, count: itemGrants.quantity })
      .from(itemGrants)
      .innerJoin(items, eq(items.id, itemGrants.itemId))
      .where(eq(itemGrants.orderId, orderId))
      .orderBy(asc(items.key));
  }

  const markDelivered = (playerId: string, ...which: ReturnType<typeof eq>[]) =>
    db
      .update(orders)
      .set({ deliveredAt: new Date() })
      .where(
        and(
          ...[eq(orders.playerId, playerId), inArray(orders.status, DELIVERED)],
          ...[isNull(orders.deliveredAt), ...which],
        ),
      );

  /** 自分の注文を、ほかの処理が触れない状態で取り出す。 */
  async function lockOwnOrder(tx: Transaction, userId: string, orderId: string) {
    const [row] = await tx
      .select({ order: orders, version: productVersions, gameId: players.gameId })
      .from(orders)
      .innerJoin(players, eq(players.id, orders.playerId))
      .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
      .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
      .for('update', { of: orders });
    if (!row) throw notFound('注文');
    return row;
  }

  /** 決済会社の画面を新しく作るときだけ数える。開き直しと、テスト購入は数えない。 */
  async function limitNewCheckout(userId: string, orderId: string, ip: Client['ip']) {
    const [row] = await db
      .select({ order: orders, gameId: players.gameId })
      .from(orders)
      .innerJoin(players, eq(players.id, orders.playerId))
      .where(and(eq(orders.id, orderId), eq(orders.userId, userId)));
    if (!row || row.order.isTest || row.order.isFromHold || row.order.checkoutAction) return;
    await requireUnderLimit(context, 'checkouts', { userId, gameId: row.gameId, ip });
  }

  return {
    getOrder,

    /** ゲームが、買った結果を受け取る。先に印を付けるので、読んだあとで支払いが済んだ分には付かない。 */
    async receiveOrder(playerId: string, orderId: string): Promise<OrderView> {
      await markDelivered(playerId, eq(orders.id, orderId));
      return getOrder(orderId, { playerId });
    },

    /** 買う人の画面で、カードの入力が済んだ。通知が届く前に画面を閉じても、続きだと分かるようにする。 */
    async markSubmitted(userId: string, orderId: string): Promise<void> {
      await db
        .update(orders)
        .set({ submittedAt: new Date() })
        .where(
          and(
            ...[eq(orders.id, orderId), eq(orders.userId, userId), eq(orders.status, 'created')],
            isNull(orders.submittedAt),
          ),
        );
    },

    /**
     * 同じ商品をもう一度買う前に見せる、まだゲームに届いていない購入。
     * 支払ったあとで画面を閉じた人が、買えていないと思って二重に払うのを防ぐ。
     */
    async listUndelivered(
      userId: string,
      gameId: string,
      productKey: string,
      origin: string,
    ): Promise<UndeliveredOrder[]> {
      const { isTest } = await requireVisit(context, { gameId, origin, userId });
      const rows = await db
        .select({ order: orders, version: productVersions })
        .from(orders)
        .innerJoin(players, eq(players.id, orders.playerId))
        .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
        .innerJoin(products, eq(products.id, productVersions.productId))
        .where(
          and(
            ...[eq(players.gameId, gameId), eq(players.userId, userId)],
            ...[eq(players.isTest, isTest), eq(products.key, productKey)],
            or(
              and(inArray(orders.status, DELIVERED), isNull(orders.deliveredAt)),
              and(
                eq(orders.status, 'created'),
                gte(orders.submittedAt, new Date(Date.now() - PENDING_MS)),
              ),
            ),
          ),
        )
        .orderBy(asc(orders.createdAt), asc(orders.id));
      return Promise.all(
        rows.map(async ({ order, version }) => ({
          ...{ id: order.id, draws: order.draws, amount: order.amount, currency: order.currency },
          createdAt: order.createdAt.toISOString(),
          received:
            order.status === 'created'
              ? null
              : await receivedItems(order.id, version.definition.kind),
        })),
      );
    },

    /** 確認画面を出す前に、商品の内容と、もう持っているかを調べる。売るのを止めた商品も、持っている人には使わせる。 */
    async getProduct(
      userId: string,
      gameId: string,
      productKey: string,
      origin: string,
    ): Promise<{ product: ProductView; owned: boolean }> {
      const { isTest } = await requireVisit(context, { gameId, origin, userId });
      const { version } = await findProduct(db, gameId, productKey);
      const names = await loadItemNames(db, gameId, definitionItemIds(version.definition));
      const player = await db.query.players.findFirst({
        where: and(
          eq(players.gameId, gameId),
          eq(players.userId, userId),
          eq(players.isTest, isTest),
        ),
      });
      return {
        product: toProductView(context, productKey, version, names),
        owned: player !== undefined && (await ownsUnlock(db, player.id, version.definition)),
      };
    },

    /**
     * 「買いたい」を記録する。お金は動かない。
     * 受け取るのは商品の ID と引く回数だけで、価格はここで商品の設定から決まる。
     */
    async createOrder(
      userId: string,
      { gameId, origin, product: productKey, draws, otherCard, hold }: CreateOrderInput,
      idempotencyKey: string,
      { ip, country = null, lang = 'ja', browser = null }: Client = {},
    ): Promise<OrderView> {
      await requireUnderLimit(context, 'orders', { userId, ip });
      const create = async (tx: Transaction) => {
        await requireActiveGame(tx, gameId);
        const { isTest } = await requireVisit({ ...context, db: tx }, { gameId, origin, userId });
        const { id: playerId } = await requirePlayer(tx, { userId, gameId, isTest });
        await lockPlayer(tx, playerId);

        const [previous] = await tx
          .select({ order: orders, productKey: products.key })
          .from(orders)
          .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
          .innerJoin(products, eq(products.id, productVersions.productId))
          .where(and(eq(orders.userId, userId), eq(orders.idempotencyKey, idempotencyKey)));
        if (previous) {
          const { order } = previous;
          const same =
            order.playerId === playerId &&
            previous.productKey === productKey &&
            order.draws === (draws ?? null) &&
            (isTest || (order.isFromHold ? 'open' : (order.holdSize ?? undefined)) === hold);
          if (!same)
            throw new ServiceError('conflict', {
              ja: '同じ冪等キーが、別の内容に使われています',
              en: 'The same idempotency key was used for a different request',
            });
          return order.id;
        }

        const version = await requireActive(tx, gameId, productKey);
        const amount = quote(context, version.definition, draws);
        const isFromHold = !isTest && hold === 'open';
        const holdSize = !isTest && typeof hold === 'number' ? hold : null;
        if (!isTest) {
          await requirePurchasesOpen(tx, context, userId);
          await requireCountry(tx, country, version.definition.kind);
          await requireForSale(tx, gameId);
          await requireProven(tx, context, gameId, version.productId);
        }
        if (await ownsUnlock(tx, playerId, version.definition)) {
          throw new ServiceError('already_owned', {
            ja: 'すでに持っています',
            en: 'You already own this',
          });
        }
        if (await isUnlock(tx, version.definition)) {
          const choice = await chooseCard(tx, context, userId, { browser, isOther: otherCard });
          const open = await reuseOpenOrder(tx, playerId, version, {
            ...{ ...choice, holdSize, isFromHold },
          });
          if (open) return open;
        }
        // 使い回す注文は、もう数えてある。二重に数えないように、その後で見る。
        if (!isTest) {
          if (holdSize !== null) requireSize(context, holdSize, amount);
          if (isFromHold)
            await requireHold(tx, context, playerId, { amount, mark: markFrom(browser) });
          // 枠の額が、今月の残りに収まるときだけ開ける。
          await requireBuyer(tx, context, userId, { amount: holdSize ?? amount });
          const isAdded = isFromHold && (await isHoldUsed(tx, context, playerId));
          await requireRoom(tx, context, { userId, amount, isAdded });
        }
        const created = one(
          await tx
            .insert(orders)
            .values({
              ...{ isTest, userId, playerId, productVersionId: version.id },
              ...{ country: isTest ? null : country, language: lang },
              ...{ amount, draws: draws ?? null, currency: version.currency, idempotencyKey },
              ...{ holdSize, isFromHold },
            })
            .returning(),
        );
        return created.id;
      };
      const orderId = await db
        .transaction(create)
        .catch(async (error: unknown) => {
          // 開いたままの画面を数えたせいなら、閉じてから数え直す。
          if (!(error instanceof MonthlyLimitError)) throw error;
          const { amount } = error;
          if (!(await closeLeftOpen(context, { userId, amount }))) throw error;
          return db.transaction(create);
        })
        .catch((error: unknown) => tellIfFull(context, error));
      return getOrder(orderId, { userId });
    },

    /**
     * 支払いを始める。呼べるのは、ログインして本人と確かめた人だけ。
     * ゲームのトークンでは呼べないので、ゲームが勝手に課金することはできない。
     * テスト購入は、ここで支払いから付与までが終わる。
     */
    async startCheckout(
      userId: string,
      orderId: string,
      { ip, country, browser = null }: Client = {},
      /** 残したカードではなく、別のカードで払う。 */
      { otherCard = false }: StartCheckoutInput = {},
    ): Promise<CheckoutView> {
      await limitNewCheckout(userId, orderId, ip);
      const start = async (tx: Transaction) => {
        await lockMember(tx, userId);
        const { order, version, gameId } = await lockOwnOrder(tx, userId, orderId);
        // 応答が届かずに送り直されたとき。付与まで、もう終わっている。
        if (order.isTest && order.status === 'paid') return null;
        if (order.isFromHold && DELIVERED.includes(order.status)) return null;
        if (order.status !== 'created') {
          throw new ServiceError('conflict', {
            ja: 'この注文の支払いは、もう始められません',
            en: 'Payment can no longer be started for this order',
          });
        }
        if (!canStillPay(order)) {
          throw new ServiceError('conflict', {
            ja: '支払いの期限が切れました。もう一度購入してください',
            en: 'The time to pay has run out. Please buy it again',
          });
        }
        const choice = await chooseCard(tx, context, userId, { browser, isOther: otherCard });
        // 残したカードの支払いの画面を、ほかのブラウザに渡さない。残すかを選ぶ画面も、払ったブラウザが分からなくなる。
        // 番号を入れると選んだ人に、残したカードの画面も渡さない。
        const isSwitched = otherCard && order.cardUse === 'saved';
        const isMarked = order.cardUse || (order.holdSize !== null && order.checkoutStartedAt);
        if (isSwitched || (isMarked && order.browserMark !== choice.mark)) {
          throw new ServiceError('conflict', {
            ja: 'この注文の支払いは、始めたブラウザで続けてください。または、もう一度購入してください',
            en: 'Continue paying in the browser where you started, or buy it again',
          });
        }
        const { developerId } = await requireActiveGame(tx, gameId);
        if (order.isTest) {
          await fulfill(tx, context, order, null);
          return null;
        }
        const { amount, currency, holdSize, isFromHold } = order;
        // 印を渡せないブラウザでは、続けて買うときに、同じ人のブラウザか分からない。
        if (holdSize !== null && choice.mark === null) throw holdClosed();
        // 注文したあとで別の国に移っても、いまの国で決める。
        const from = country === undefined ? order.country : country;
        await requirePurchasesOpen(tx, context, userId);
        await requireCountry(tx, from, version.definition.kind);
        await requireBuyer(tx, context, userId, { amount: holdSize ?? amount, orderId });
        const isAdded = isFromHold && (await isHoldUsed(tx, context, order.playerId));
        await requireRoom(tx, context, { userId, amount, orderId, isAdded });
        await requireProven(tx, context, gameId, version.productId);
        const holdId = isFromHold ? await lockForHold(tx, context, order, developerId) : null;
        const alert = await requireSeller(tx, context.sellerRules, gameId, {
          userId,
          amount,
          orderId,
        });
        const { kind } = version.definition;
        const attempt = { userId, gameId, orderId, amount, currency, kind };
        const decision = await purchaseGuard(attempt);
        if (!decision.allowed) throw new ServiceError('purchase_not_allowed', decision.reason);
        if (isFromHold) {
          const bought = await buyFromHold(
            tx,
            context,
            { ...order, country: from },
            {
              ...{ holdId, mark: choice.mark },
            },
          );
          const { result } = bought;
          // 断るときは、取り消したことを残す。画面は、注文からわけを読む。
          const end =
            result === 'bought'
              ? {}
              : {
                  status: 'canceled' as const,
                  refusedReason: result === 'refused' ? bought.refused : null,
                };
          await tx
            .update(orders)
            .set({ country: from, ...end })
            .where(eq(orders.id, orderId));
          return { ...bought, alerts: alert ? [alert, ...bought.alerts] : bought.alerts };
        }

        // 先に決済手段を記録する。通知が応答より早く届いても、どこの支払いかを照合できる。
        const provider = order.provider ? findProvider(providers, order.provider) : providers[0];
        const expiresAt = deadlineOf(order);
        // 頼み直すときに中身が変わると断られるので、初めに決めた扱いを使い続ける。
        const card = order.checkoutStartedAt
          ? order
          : { cardUse: choice.use, savedCustomer: choice.customer, browserMark: choice.mark };
        const { cardUse, savedCustomer, browserMark } = card;
        await tx
          .update(orders)
          .set({
            ...{ provider: provider.name, checkoutStartedAt: new Date() },
            // 注文を使い回すことがあるので、支払いを始めた国を残す。
            country: from,
            checkoutExpiresAt: expiresAt,
            ...{ cardUse, savedCustomer, browserMark },
          })
          .where(eq(orders.id, orderId));
        return {
          ...{ alert, provider, expiresAt, developerId },
          description: holdSize === null ? version.name : holdName(order, version.name),
          order: { ...order, cardUse, savedCustomer },
          savedCard: cardUse === 'saved' ? ('shown' as const) : choice.why,
        };
      };
      const started = await db
        .transaction(start)
        .catch(async (error: unknown) => {
          // 開いたまま払われていない画面のせいなら、閉じてから数え直す。
          if (!(error instanceof SellerLimitError)) throw error;
          await closeIdle(context, error, { id: orderId, userId });
          // 同時に来たほかの人が先に閉じていることもあるので、何も閉じなくても数え直す。
          return db.transaction(start);
        })
        .catch((error: unknown) => tellIfFull(context, error));
      if (!started) return { orderId, action: { type: 'none' }, savedCard: null };
      if ('result' in started) {
        for (const alert of started.alerts) await onOperatorAlert(alert);
        if (started.result === 'closed') throw holdClosed();
        return { orderId, action: { type: 'none' }, savedCard: null };
      }
      const { alert, order, provider, expiresAt, developerId, description, savedCard } = started;
      if (alert) await onOperatorAlert(alert);
      if (order.checkoutAction) return { orderId, action: order.checkoutAction, savedCard };

      // 外部への通信の間は、行のロックを持たない。
      const { currency } = order;
      const amount = order.holdSize ?? order.amount;
      const checkout = await provider.createCheckout({
        ...{ orderId, developerId, amount, currency, description, expiresAt },
        locale: order.language,
        card: cardUseOf(context, order),
      });
      const [saved] = await db
        .update(orders)
        .set({
          providerReference: checkout.reference,
          checkoutAction: checkout.action,
          checkoutExpiresAt: checkout.expiresAt,
        })
        .where(eq(orders.id, orderId))
        .returning();
      if (saved?.status === 'canceled') {
        // 画面を作っている間に取り消された。渡さずに閉じる。
        await closeCheckout(context, saved);
        throw new ServiceError('conflict', {
          ja: 'この注文の支払いは、もう始められません',
          en: 'Payment can no longer be started for this order',
        });
      }
      return { orderId, action: checkout.action, savedCard };
    },

    async cancelOrder(userId: string, orderId: string): Promise<OrderView> {
      const canceled = await db.transaction(async (tx) => {
        const { order } = await lockOwnOrder(tx, userId, orderId);
        if (order.status === 'canceled') return null;
        if (order.status !== 'created') {
          throw new ServiceError('conflict', {
            ja: '支払いが済んだ注文は取り消せません',
            en: 'An order that has been paid cannot be canceled',
          });
        }
        await tx.update(orders).set({ status: 'canceled' }).where(eq(orders.id, orderId));
        return order;
      });
      // 閉じられなくても、取り消しは済んでいる。後で closeStoppedCheckouts がもう一度閉じる。
      const isClosed = !canceled || (await closeCheckout(context, canceled).catch(() => false));
      if (!isClosed) askFor('checkouts', new Date(Date.now() + 60_000));
      return getOrder(orderId, { userId });
    },

    /**
     * 運営が全額を返金する。テスト購入は、その場で終わる。
     * ほかは返金すると決めるだけで、決済会社には振込のプログラムが頼む。権利と台帳は、通知が届いてから変わる。
     * 何度押しても、2人が同時に押しても、依頼と記録は1つにまとまる。
     */
    async requestRefund(orderId: string, by: OperatorAction, cause?: RefundCause): Promise<void> {
      await db.transaction(async (tx) => {
        const members = await lockWithOthers(tx, orderId);
        const order = members.find(({ id }) => id === orderId);
        if (!order) throw notFound('注文');
        if (!canReturn(order)) {
          throw new ServiceError('conflict', {
            ja: '支払い済みの注文だけを返金できます',
            en: 'Only paid orders can be refunded',
          });
        }
        const isClaimed = await claimByOperator(tx, order, by, cause);
        if (isClaimed && order.isTest) await reverse(tx, order, null);
        else if (isClaimed) await matchReturned(tx, context, members);
      });
    },

    /**
     * 決済会社からの返金が届かず、ほかの方法で返したことを記録する。お金を送るのは、この仕組みの外で済ませておく。
     * 品を消し、開発者の取り分から引く。返し方のほかは、口座の番号などを書かれないように、何も受け取らない。
     */
    async recordOtherRefund(
      orderId: string,
      method: RefundMethod,
      by: Pick<OperatorAction, 'operatorId'>,
    ): Promise<void> {
      await db.transaction(async (tx) => {
        const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update');
        if (!order) throw notFound('注文');
        if (order.status === 'refunded') {
          throw new ServiceError('conflict', {
            ja: 'すでに返金が済んでいます。お金を送った後なら、二重に返金しています。買った人に相談してください',
            en: 'This has already been refunded. If you have already sent money, it was paid back twice. Please talk to the buyer',
          });
        }
        if (!canRefundOtherwise(order)) {
          throw new ServiceError('conflict', {
            ja: 'ほかの方法で返金したと記録できるのは、決済会社に依頼しても返金できず、結果待ちでもない注文だけです',
            en: 'Only an order whose refund failed at the payment company, and is not waiting for a result, can be recorded as paid back another way',
          });
        }
        await reverse(tx, order, null, method);
        await chargeRefundFee(tx, context, order);
        await postOrder(tx, 'refund', orderId);
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'order.refunded_otherwise', subjectId: orderId },
          detail: { amount: order.amount, method },
        });
      });
    },

    /** 動かないとして返金したのが間違いだったとき、開発者の取り分を戻す。買った人への返金は変えない。 */
    async restoreRefundedShare(orderId: string, by: OperatorAction): Promise<void> {
      await db.transaction(async (tx) => {
        if (!(await restoreShare(tx, orderId))) throw notFound('取り分を引いた返金');
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'order.share_restored', subjectId: orderId },
          detail: { reason: by.reason },
        });
      });
    },
  };
}

const markFrom = (browser: string | null) => (browser === null ? null : browserMarkOf(browser));

/** 選べる額の枠で、品の額が収まるか。 */
function requireSize({ holdRule }: CoreContext, size: number, amount: number): void {
  if (holdRule?.sizes.includes(size) && size >= amount) return;
  throw new ServiceError('invalid_request', {
    ja: 'この額の枠は選べません。支払い方を選び直してください',
    en: 'This amount is not available. Please choose how to pay again',
  });
}

/** 支払いの画面に出す、枠の名前。頼み直しても同じになるように、変わらないものだけで作る。 */
const holdName = ({ holdSize, language }: Order, product: string) => {
  const size = holdSize ?? 0;
  return language === 'ja'
    ? `${size.toLocaleString('ja-JP')}円の枠（${product}ほか。使った分だけのお支払い）`
    : `JPY ${size.toLocaleString('en')} balance (${product} and more; you pay only for what you use)`;
};

/** 注文を、同じ支払いのほかの注文と一緒に押さえる。決済会社の知らせと同じ、番号の順に押さえる。 */
async function lockWithOthers(tx: Transaction, orderId: string) {
  const [found] = await tx.select().from(orders).where(eq(orders.id, orderId));
  const isMember = found?.holdId ? eq(orders.holdId, found.holdId) : eq(orders.id, orderId);
  return tx.select().from(orders).where(isMember).orderBy(asc(orders.id)).for('update');
}

/**
 * 支払い前の同じ注文があれば使い回し、二重払いを防ぐ。内容が変わった注文と、期限の切れた注文は取り消す。
 * ほかのブラウザで開いた画面や、カードの扱いが変わった画面も、使い回さない。
 */
async function reuseOpenOrder(
  tx: Transaction,
  playerId: string,
  version: { id: string; productId: string },
  {
    use,
    customer,
    mark,
    holdSize,
    isFromHold,
  }: CardChoice & Pick<typeof orders.$inferSelect, 'holdSize' | 'isFromHold'>,
): Promise<string | undefined> {
  const open = await tx
    .select({
      id: orders.id,
      versionId: orders.productVersionId,
      checkoutAction: orders.checkoutAction,
      checkoutExpiresAt: orders.checkoutExpiresAt,
      checkoutStartedAt: orders.checkoutStartedAt,
      ...{ use: orders.cardUse, customer: orders.savedCustomer, mark: orders.browserMark },
      ...{ holdSize: orders.holdSize, isFromHold: orders.isFromHold },
    })
    .from(orders)
    .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
    .where(
      and(
        eq(orders.playerId, playerId),
        eq(orders.status, 'created'),
        eq(productVersions.productId, version.productId),
      ),
    )
    .for('update', { of: orders });
  const isSame = (o: (typeof open)[number]) =>
    o.use === use &&
    o.customer === customer &&
    ((use === null && holdSize === null) || o.mark === mark);
  const reusable = open.find(
    (o) =>
      o.versionId === version.id &&
      // 支払い方を選び直したら、新しい注文にする。
      o.holdSize === holdSize &&
      o.isFromHold === isFromHold &&
      canStillPay(o) &&
      (!o.checkoutStartedAt || isSame(o)),
  );
  const outdated = open.filter((o) => o !== reusable).map((o) => o.id);
  if (outdated.length > 0) {
    await tx.update(orders).set({ status: 'canceled' }).where(inArray(orders.id, outdated));
    askToCloseCheckouts();
  }
  return reusable?.id;
}

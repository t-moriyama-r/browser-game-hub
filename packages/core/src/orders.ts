import { and, asc, eq, gte, inArray, isNull, or } from 'drizzle-orm';
import type {
  CheckoutView,
  CoinOrderView,
  CreateOrderInput,
  OrderView,
  PayMethod,
  ProductView,
  UndeliveredOrder,
} from '@game-api/contracts';
import { schema, type ProductDefinition, type Transaction } from '@game-api/db';
import type { PaymentProvider } from '@game-api/payments';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import { loadItemNames, toProductView } from './catalog.ts';
import { getCoinOrder, requireRoom } from './coins.ts';
import { requireProven } from './checks.ts';
import type { CoreContext, PurchaseAttempt } from './context.ts';
import { ServiceError, notFound, one } from './errors.ts';
import { fulfill, reverse } from './fulfillment.ts';
import { lockPlayer } from './items.ts';
import { lockMember, requireBuyer } from './members.ts';
import { requireUnderLimit } from './limits.ts';
import { requireVisit } from './origins.ts';
import { requireActiveGame, requirePlayer } from './players.ts';
import { quote } from './pricing.ts';
import { findProduct, requireActive } from './products.ts';
import { askRefund, claimRefund, restoreShare, type RefundCause } from './refunds.ts';
import { requireForSale, requireSeller } from './sellers.ts';
import { definitionItemIds, isUnlock, ownsUnlock } from './unlocks.ts';

const {
  coinWallets,
  gachaDraws,
  games,
  itemGrants,
  items,
  orders,
  players,
  products,
  productVersions,
} = schema;

/** 注文を見られる立場。どれか1つを必ず指定させ、条件の付け忘れで他人の注文が見えないようにする。 */
export type OrderViewer = { playerId: string } | { userId: string } | { gameId: string };

/** 依頼の送り元。回数の上限を数えるためだけに使う。 */
export interface Client {
  ip?: string | null | undefined;
}

/** 入力が済んだのに支払いの通知が来ない注文を、「確かめている途中」として見せる長さ。 */
const PENDING_MS = 24 * 60 * 60 * 1000;

export function findProvider(providers: PaymentProvider[], name: string | null): PaymentProvider {
  const provider = providers.find((p) => p.name === name);
  if (!provider) throw new Error(`payment provider is not configured: ${name}`);
  return provider;
}

export function orderService(context: CoreContext) {
  const { db, providers, coins: coinSettings, purchaseGuard, onOperatorAlert } = context;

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
    const { id, draws, amount, currency, payWith, coins, status, isTest } = order;
    return {
      ...{ kind: 'product', id, gameId, playerId },
      product: toProductView(context, productKey, version, names),
      ...{ draws, amount, currency, payWith, coins, status, isTest },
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
          ...[eq(orders.playerId, playerId), eq(orders.status, 'paid')],
          ...[isNull(orders.deliveredAt), ...which],
        ),
      );

  /** 自分の注文を、ほかの処理が触れない状態で取り出す。コインを買う注文には、商品がない。 */
  async function lockOwnOrder(tx: Transaction, userId: string, orderId: string) {
    const [row] = await tx
      .select({ order: orders, version: productVersions, playedIn: players, wallet: coinWallets })
      .from(orders)
      .leftJoin(players, eq(players.id, orders.playerId))
      .leftJoin(productVersions, eq(productVersions.id, orders.productVersionId))
      .leftJoin(coinWallets, eq(coinWallets.id, orders.walletId))
      .where(and(eq(orders.id, orderId), eq(orders.userId, userId)))
      .for('update', { of: orders });
    if (!row) throw notFound('注文');
    const { order, version, playedIn, wallet } = row;
    return { order, version, gameId: playedIn?.gameId ?? wallet?.gameId ?? null };
  }

  /** 決済会社の画面を新しく作るときだけ数える。開き直しや、コインでの支払いは数えない。 */
  async function limitNewCheckout(userId: string, orderId: string, ip: Client['ip']) {
    const [row] = await db
      .select({ order: orders, gameId: players.gameId })
      .from(orders)
      .leftJoin(players, eq(players.id, orders.playerId))
      .where(and(eq(orders.id, orderId), eq(orders.userId, userId)));
    if (!row || row.order.isTest || row.order.payWith === 'coin' || row.order.checkoutAction)
      return;
    await requireUnderLimit(context, 'checkouts', { userId, gameId: row.gameId, ip });
  }

  /** 購入画面に出す。商品の注文も、コインを買う注文も見られる。 */
  async function getOwnOrder(userId: string, orderId: string): Promise<OrderView | CoinOrderView> {
    const order = await db.query.orders.findFirst({
      where: and(eq(orders.id, orderId), eq(orders.userId, userId)),
    });
    if (!order) throw notFound('注文');
    return order.kind === 'coins'
      ? getCoinOrder(db, userId, orderId)
      : getOrder(orderId, { userId });
  }

  return {
    getOrder,
    getOwnOrder,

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
              and(eq(orders.status, 'paid'), isNull(orders.deliveredAt)),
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
            order.status === 'paid' ? await receivedItems(order.id, version.definition.kind) : null,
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
     * 「買いたい」を記録する。お金もコインも動かない。
     * 受け取るのは商品の ID、引く回数、払い方だけで、価格はここで商品の設定から決まる。
     */
    async createOrder(
      userId: string,
      { gameId, origin, product: productKey, draws, payWith }: CreateOrderInput,
      idempotencyKey: string,
      { ip }: Client = {},
    ): Promise<OrderView> {
      await requireUnderLimit(context, 'orders', { userId, ip });
      const orderId = await db.transaction(async (tx) => {
        await requireActiveGame(tx, gameId);
        const { isTest } = await requireVisit({ ...context, db: tx }, { gameId, origin, userId });
        const { id: playerId } = await requirePlayer(tx, { userId, gameId, isTest });
        await lockPlayer(tx, playerId);

        const [previous] = await tx
          .select({ order: orders, productKey: products.key })
          .from(orders)
          .leftJoin(productVersions, eq(productVersions.id, orders.productVersionId))
          .leftJoin(products, eq(products.id, productVersions.productId))
          .where(and(eq(orders.userId, userId), eq(orders.idempotencyKey, idempotencyKey)));
        if (previous) {
          const { order } = previous;
          const same =
            order.playerId === playerId &&
            previous.productKey === productKey &&
            order.draws === (draws ?? null) &&
            (payWith === undefined || order.payWith === payWith);
          if (!same) throw new ServiceError('conflict', '同じ冪等キーが、別の内容に使われています');
          return order.id;
        }

        const version = await requireActive(tx, gameId, productKey);
        const price = quote(context, version.definition, { draws, payWith });
        if (!isTest) {
          await requireForSale(tx, gameId);
          await requireProven(tx, context, gameId, version.productId);
          await requireBuyer(tx, context, userId, price.payWith === 'direct' ? price : null);
        }
        if (await ownsUnlock(tx, playerId, version.definition)) {
          throw new ServiceError('already_owned', 'すでに持っています');
        }
        if (await isUnlock(tx, version.definition)) {
          const open = await reuseOpenOrder(tx, playerId, version, price.payWith);
          if (open) return open;
        }
        const created = one(
          await tx
            .insert(orders)
            .values({
              ...{ kind: 'product', isTest, userId, playerId, productVersionId: version.id },
              ...{ ...price, draws: draws ?? null, currency: version.currency, idempotencyKey },
            })
            .returning(),
        );
        return created.id;
      });
      return getOrder(orderId, { userId });
    },

    /**
     * 支払いを始める。呼べるのは、ログインして本人と確かめた人だけ。
     * ゲームのトークンでは呼べないので、ゲームが勝手に課金することも、コインを使うこともできない。
     * コインで払う注文とテスト購入は、ここで支払いから付与までが終わる。
     */
    async startCheckout(
      userId: string,
      orderId: string,
      { ip }: Client = {},
    ): Promise<CheckoutView> {
      await limitNewCheckout(userId, orderId, ip);
      const started = await db.transaction(async (tx) => {
        await lockMember(tx, userId);
        const { order, version, gameId } = await lockOwnOrder(tx, userId, orderId);
        const instant = order.payWith === 'coin' || order.isTest;
        // 応答が届かずに送り直されたとき。付与まで、もう終わっている。
        if (instant && order.status === 'paid') return null;
        if (order.status !== 'created') {
          throw new ServiceError('conflict', 'この注文は、もう支払いを始められません');
        }
        if (gameId) await requireActiveGame(tx, gameId);
        if (coinSettings && order.walletId && order.coins) {
          await requireRoom(tx, coinSettings, order.walletId, order.coins);
        }
        if (order.isTest) {
          await fulfill(tx, context, order, null);
          return null;
        }
        const { amount, currency, payWith } = order;
        await requireBuyer(tx, context, userId, payWith === 'direct' ? { amount, orderId } : null);
        if (gameId && version) await requireProven(tx, context, gameId, version.productId);
        const alert = gameId ? await requireSeller(tx, gameId, { amount, orderId }) : null;
        const kind: PurchaseAttempt['kind'] = version?.definition.kind ?? 'coins';
        const attempt = { userId, gameId, orderId, amount, currency, kind, payWith };
        const decision = await purchaseGuard(attempt);
        if (!decision.allowed) throw new ServiceError('purchase_not_allowed', decision.reason);

        if (payWith === 'coin') {
          await fulfill(tx, context, order, null);
          return { alert, payment: null };
        }
        // 先に決済手段を記録する。通知が応答より早く届いても、どこの支払いかを照合できる。
        const provider = order.provider ? findProvider(providers, order.provider) : providers[0];
        const checkoutStartedAt = new Date();
        await tx
          .update(orders)
          .set({ provider: provider.name, checkoutStartedAt })
          .where(eq(orders.id, orderId));
        const description = version?.name ?? `コイン ${order.coins}枚`;
        return { alert, payment: { order, provider, description } };
      });
      if (started?.alert) await onOperatorAlert(started.alert);
      if (!started?.payment) return { orderId, action: { type: 'none' } };
      const { order, provider, description } = started.payment;
      if (order.checkoutAction) {
        if (!canStillPay(order)) {
          throw new ServiceError('conflict', '支払いの期限が切れました。もう一度購入してください');
        }
        return { orderId, action: order.checkoutAction };
      }

      // 外部への通信の間は、行のロックを持たない。
      const { amount, currency } = order;
      const checkout = await provider.createCheckout({ orderId, amount, currency, description });
      await db
        .update(orders)
        .set({
          providerReference: checkout.reference,
          checkoutAction: checkout.action,
          checkoutExpiresAt: checkout.expiresAt,
        })
        .where(eq(orders.id, orderId));
      return { orderId, action: checkout.action };
    },

    async cancelOrder(userId: string, orderId: string): Promise<OrderView | CoinOrderView> {
      await db.transaction(async (tx) => {
        const { order } = await lockOwnOrder(tx, userId, orderId);
        if (order.status === 'canceled') return;
        if (order.status !== 'created') {
          throw new ServiceError('conflict', '支払いが済んだ注文は取り消せません');
        }
        await tx.update(orders).set({ status: 'canceled' }).where(eq(orders.id, orderId));
      });
      return getOwnOrder(userId, orderId);
    },

    /**
     * 運営が全額を返金する。コインで払った注文は、その場でコインを戻して終わる。
     * 都度払いは決済会社に依頼し、権利と台帳は通知が届いてから変わる。
     * 何度押しても、2人が同時に押しても、依頼と記録は1つにまとまる。
     * cause を書かなければ、前に頼んだときのわけか、運営の判断とする。
     */
    async requestRefund(orderId: string, by: OperatorAction, cause?: RefundCause): Promise<void> {
      const direct = await db.transaction(async (tx) => {
        const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update');
        if (!order) throw notFound('注文');
        if (order.status !== 'paid') {
          throw new ServiceError('conflict', '支払い済みの注文だけを返金できます');
        }
        const instant = order.payWith === 'coin' || order.isTest;
        const refundCause = cause ?? order.refundCause ?? 'operator';
        if (!instant && !(await claimRefund(tx, order, refundCause))) return null;
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'order.refund_requested', subjectId: orderId },
          detail: { amount: order.amount, payWith: order.payWith, reason: by.reason },
        });
        if (!instant) return order;
        await reverse(tx, context, order, null);
        return null;
      });
      if (direct) await askRefund(context, findProvider(providers, direct.provider), direct);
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

/** 決済会社の支払い画面が、まだ使えるか。開いてすぐ切れないように、少し手前で区切る。 */
function canStillPay({ checkoutExpiresAt }: Pick<typeof orders.$inferSelect, 'checkoutExpiresAt'>) {
  return !checkoutExpiresAt || checkoutExpiresAt.getTime() > Date.now() + 5 * 60_000;
}

/** 支払い前の同じ注文があれば使い回し、二重払いを防ぐ。内容や払い方が変わった注文と、期限の切れた注文は取り消す。 */
async function reuseOpenOrder(
  tx: Transaction,
  playerId: string,
  version: { id: string; productId: string },
  payWith: PayMethod,
): Promise<string | undefined> {
  const open = await tx
    .select({
      id: orders.id,
      versionId: orders.productVersionId,
      payWith: orders.payWith,
      checkoutExpiresAt: orders.checkoutExpiresAt,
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
  const reusable = open.find(
    (o) => o.versionId === version.id && o.payWith === payWith && canStillPay(o),
  );
  const outdated = open.filter((o) => o !== reusable).map((o) => o.id);
  if (outdated.length > 0) {
    await tx.update(orders).set({ status: 'canceled' }).where(inArray(orders.id, outdated));
  }
  return reusable?.id;
}

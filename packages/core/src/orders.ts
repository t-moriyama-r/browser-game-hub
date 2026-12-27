import { and, asc, eq, inArray } from 'drizzle-orm';
import type {
  CheckoutView,
  CoinOrderView,
  CreateOrderInput,
  OrderView,
  PayMethod,
  ProductView,
} from '@game-api/contracts';
import { schema, type Database, type ProductDefinition, type Transaction } from '@game-api/db';
import type { PaymentProvider } from '@game-api/payments';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import { latestVersion, loadItemNames, toProductView } from './catalog.ts';
import { getCoinOrder, requireRoom } from './coins.ts';
import type { CoreContext, PurchaseAttempt } from './context.ts';
import { ServiceError, notFound, one } from './errors.ts';
import { fulfill, reverse } from './fulfillment.ts';
import { lockPlayer } from './items.ts';
import { lockMember, requireBuyer } from './members.ts';
import { requireUnderLimit } from './limits.ts';
import { requireVisit } from './origins.ts';
import { requireActiveGame, requirePlayer } from './players.ts';
import { quote } from './pricing.ts';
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

    /** 確認画面を出す前に、商品の内容と、もう持っているかを調べる。 */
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

        const { version } = await findProduct(tx, gameId, productKey);
        const price = quote(context, version.definition, { draws, payWith });
        if (!isTest) {
          await requireForSale(tx, gameId);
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
     */
    async requestRefund(orderId: string, by: OperatorAction): Promise<void> {
      const direct = await db.transaction(async (tx) => {
        const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update');
        if (!order) throw notFound('注文');
        if (order.status !== 'paid') {
          throw new ServiceError('conflict', '支払い済みの注文だけを返金できます');
        }
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'order.refund_requested', subjectId: orderId },
          detail: { amount: order.amount, payWith: order.payWith, reason: by.reason },
        });
        if (order.payWith === 'direct' && !order.isTest) return order;
        await reverse(tx, context, order, null);
        return null;
      });
      if (!direct) return;
      if (!direct.paymentId) throw new Error(`order ${orderId} has no payment`);
      const { amount, currency, paymentId } = direct;
      const provider = findProvider(providers, direct.provider);
      await provider.refund({ orderId, paymentId, amount, currency });
    },
  };
}

async function findProduct(db: Database | Transaction, gameId: string, key: string) {
  const product = await db.query.products.findFirst({
    where: and(eq(products.gameId, gameId), eq(products.key, key), eq(products.active, true)),
  });
  const version = product && (await latestVersion(db, product.id));
  if (!version) throw await unknownProduct(db, gameId, key);
  return { version };
}

/** 直し方が分かるように、いま使える ID を並べる。人にも、コードを書く AI にも役に立つ。 */
async function unknownProduct(db: Database | Transaction, gameId: string, key: string) {
  const active = await db
    .select({ key: products.key })
    .from(products)
    .where(and(eq(products.gameId, gameId), eq(products.active, true)))
    .orderBy(asc(products.key))
    .limit(50);
  const ids = active.map((p) => p.key);
  const known = ids.length > 0 ? `登録済みの ID は ${ids.join('、')} です` : 'まだ商品がありません';
  return new ServiceError('not_found', `商品の ID「${key}」がありません。${known}`, {
    products: ids,
  });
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

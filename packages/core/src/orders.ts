import { and, asc, eq, inArray } from 'drizzle-orm';
import type { CheckoutView, CreateOrderInput, OrderView, ProductView } from '@hub/contracts';
import { schema, type Database, type ProductDefinition, type Transaction } from '@hub/db';
import type { PaymentProvider } from '@hub/payments';
import { latestVersion, loadItemNames, toProductView } from './catalog.ts';
import type { CoreContext } from './context.ts';
import { HubError, notFound, one } from './errors.ts';
import { lockPlayer, ownedItemIds } from './items.ts';
import { ensurePlayer, requireActiveGame } from './players.ts';

const { gachaDraws, games, itemGrants, items, orders, players, products, productVersions } = schema;

/** 注文を見られる立場。どれか1つを必ず指定させ、条件の付け忘れで他人の注文が見えないようにする。 */
export type OrderViewer = { playerId: string } | { userId: string } | { developerId: string };

export function findProvider(providers: PaymentProvider[], name: string | null): PaymentProvider {
  const provider = providers.find((p) => p.name === name);
  if (!provider) throw new Error(`payment provider is not configured: ${name}`);
  return provider;
}

export function orderService({ db, providers, purchaseGuard }: CoreContext) {
  async function getOrder(orderId: string, viewer: OrderViewer): Promise<OrderView> {
    const allowed =
      'playerId' in viewer
        ? eq(players.id, viewer.playerId)
        : 'userId' in viewer
          ? eq(players.hubUserId, viewer.userId)
          : eq(games.developerId, viewer.developerId);
    const [row] = await db
      .select({
        order: orders,
        version: productVersions,
        productKey: products.key,
        gameId: games.id,
      })
      .from(orders)
      .innerJoin(players, eq(players.id, orders.playerId))
      .innerJoin(games, eq(games.id, players.gameId))
      .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
      .innerJoin(products, eq(products.id, productVersions.productId))
      .where(and(eq(orders.id, orderId), allowed));
    if (!row) throw notFound('注文');

    const { order, version, productKey, gameId } = row;
    const names = await loadItemNames(db, gameId, definitionItemIds(version.definition));
    return {
      id: order.id,
      gameId,
      playerId: order.playerId,
      product: toProductView(productKey, version, names),
      draws: order.draws,
      amount: order.amount,
      currency: order.currency,
      status: order.status,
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

  /** 自分の注文を、ほかの処理が触れない状態で取り出す。 */
  async function lockOwnOrder(tx: Transaction, userId: string, orderId: string) {
    const [row] = await tx
      .select({ order: orders, version: productVersions, game: games })
      .from(orders)
      .innerJoin(players, eq(players.id, orders.playerId))
      .innerJoin(games, eq(games.id, players.gameId))
      .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
      .where(and(eq(orders.id, orderId), eq(players.hubUserId, userId)))
      .for('update', { of: orders });
    if (!row) throw notFound('注文');
    return row;
  }

  return {
    getOrder,

    /** 確認画面を出す前に、商品の内容と、もう持っているかを調べる。 */
    async getProduct(
      userId: string,
      gameId: string,
      productKey: string,
    ): Promise<{ product: ProductView; owned: boolean }> {
      const { version } = await findProduct(db, gameId, productKey);
      const names = await loadItemNames(db, gameId, definitionItemIds(version.definition));
      const player = await db.query.players.findFirst({
        where: and(eq(players.gameId, gameId), eq(players.hubUserId, userId)),
      });
      return {
        product: toProductView(productKey, version, names),
        owned: player !== undefined && (await ownsUnlock(db, player.id, version.definition)),
      };
    },

    /**
     * 「買いたい」を記録する。お金は動かない。
     * 受け取るのは商品の ID と引く回数だけで、価格はここで商品の設定から決まる。
     */
    async createOrder(
      userId: string,
      { gameId, product: productKey, draws }: CreateOrderInput,
      idempotencyKey: string,
    ): Promise<OrderView> {
      const orderId = await db.transaction(async (tx) => {
        await requireActiveGame(tx, gameId);
        const { id: playerId } = await ensurePlayer(tx, userId, gameId);
        await lockPlayer(tx, playerId);

        const [previous] = await tx
          .select({ id: orders.id, productKey: products.key, draws: orders.draws })
          .from(orders)
          .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
          .innerJoin(products, eq(products.id, productVersions.productId))
          .where(and(eq(orders.playerId, playerId), eq(orders.idempotencyKey, idempotencyKey)));
        if (previous) {
          if (previous.productKey !== productKey || previous.draws !== (draws ?? null)) {
            throw new HubError('conflict', '同じ冪等キーが、別の内容に使われています');
          }
          return previous.id;
        }

        const { version } = await findProduct(tx, gameId, productKey);
        const amount = priceOf(version.definition, draws);
        if (await ownsUnlock(tx, playerId, version.definition)) {
          throw new HubError('already_owned', 'すでに持っています');
        }
        if (await isUnlock(tx, version.definition)) {
          const open = await reuseOpenOrder(tx, playerId, version);
          if (open) return open;
        }
        const created = one(
          await tx
            .insert(orders)
            .values({
              ...{ playerId, productVersionId: version.id, draws: draws ?? null, idempotencyKey },
              ...{ amount, currency: version.currency },
            })
            .returning(),
        );
        return created.id;
      });
      return getOrder(orderId, { userId });
    },

    /**
     * 支払いを始める。呼べるのは、ハブで本人と確かめた人だけ。
     * ゲームのトークンでは呼べないので、ゲームが勝手に課金することはできない。
     */
    async startCheckout(userId: string, orderId: string): Promise<CheckoutView> {
      const started = await db.transaction(async (tx) => {
        const { order, version, game } = await lockOwnOrder(tx, userId, orderId);
        if (order.status !== 'created') {
          throw new HubError('conflict', 'この注文は、もう支払いを始められません');
        }
        await requireActiveGame(tx, game.id);
        const decision = await purchaseGuard({
          userId,
          gameId: game.id,
          orderId,
          amount: order.amount,
          currency: order.currency,
          kind: version.definition.kind,
        });
        if (!decision.allowed) throw new HubError('purchase_not_allowed', decision.reason);

        // 先に決済手段を記録する。通知が応答より早く届いても、どこの支払いかを照合できる。
        const provider = order.provider ? findProvider(providers, order.provider) : providers[0];
        if (!order.provider) {
          await tx.update(orders).set({ provider: provider.name }).where(eq(orders.id, orderId));
        }
        return { order, provider, description: version.name };
      });
      const { order, provider, description } = started;
      if (order.checkoutAction) return { orderId, action: order.checkoutAction };

      // 外部への通信の間は、行のロックを持たない。
      const { amount, currency } = order;
      const checkout = await provider.createCheckout({ orderId, amount, currency, description });
      await db
        .update(orders)
        .set({ providerReference: checkout.reference, checkoutAction: checkout.action })
        .where(eq(orders.id, orderId));
      return { orderId, action: checkout.action };
    },

    async cancelOrder(userId: string, orderId: string): Promise<OrderView> {
      await db.transaction(async (tx) => {
        const { order } = await lockOwnOrder(tx, userId, orderId);
        if (order.status === 'canceled') return;
        if (order.status !== 'created') {
          throw new HubError('conflict', '支払いが済んだ注文は取り消せません');
        }
        await tx.update(orders).set({ status: 'canceled' }).where(eq(orders.id, orderId));
      });
      return getOrder(orderId, { userId });
    },

    /** 運営が全額の返金を依頼する。権利と台帳は、決済会社の通知が届いてから変わる。 */
    async requestRefund(orderId: string): Promise<void> {
      const order = await db.query.orders.findFirst({ where: eq(orders.id, orderId) });
      if (!order) throw notFound('注文');
      if (order.status !== 'paid') {
        throw new HubError('conflict', '支払い済みの注文だけを返金できます');
      }
      if (!order.providerReference) throw new Error(`order ${orderId} has no provider reference`);
      const { amount, currency, providerReference: reference } = order;
      await findProvider(providers, order.provider).refund({
        orderId,
        reference,
        amount,
        currency,
      });
    },
  };
}

const definitionItemIds = (definition: ProductDefinition) =>
  (definition.kind === 'grant' ? definition.grants : definition.odds).map((e) => e.itemId);

/** 一度だけ買えばよい商品か。減らない品だけが必ず付くものを指す。 */
async function isUnlock(
  tx: Database | Transaction,
  definition: ProductDefinition,
): Promise<boolean> {
  if (definition.kind !== 'grant') return false;
  const consumables = await tx
    .select({ id: items.id })
    .from(items)
    .where(and(inArray(items.id, definitionItemIds(definition)), eq(items.consumable, true)));
  return consumables.length === 0;
}

export async function ownsUnlock(
  db: Database | Transaction,
  playerId: string,
  definition: ProductDefinition,
): Promise<boolean> {
  if (!(await isUnlock(db, definition))) return false;
  const owned = await ownedItemIds(db, playerId);
  return definitionItemIds(definition).every((id) => owned.has(id));
}

async function findProduct(db: Database | Transaction, gameId: string, key: string) {
  const product = await db.query.products.findFirst({
    where: and(eq(products.gameId, gameId), eq(products.key, key), eq(products.active, true)),
  });
  const version = product && (await latestVersion(db, product.id));
  if (!version) throw notFound('商品');
  return { version };
}

function priceOf(definition: ProductDefinition, draws: number | undefined): number {
  if (definition.kind === 'grant') {
    if (draws !== undefined) {
      throw new HubError('invalid_request', '回数を選べるのはガチャだけです');
    }
    return definition.amount;
  }
  const option = definition.options.find((o) => o.draws === draws);
  if (!option) throw new HubError('invalid_request', '引く回数を、商品の設定から選んでください');
  return option.amount;
}

/** 支払い前の同じ注文があれば使い回し、二重払いを防ぐ。内容が古くなった注文は取り消す。 */
async function reuseOpenOrder(
  tx: Transaction,
  playerId: string,
  version: { id: string; productId: string },
): Promise<string | undefined> {
  const open = await tx
    .select({ id: orders.id, versionId: orders.productVersionId })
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
  const outdated = open.filter((o) => o.versionId !== version.id).map((o) => o.id);
  if (outdated.length > 0) {
    await tx.update(orders).set({ status: 'canceled' }).where(inArray(orders.id, outdated));
  }
  return open.find((o) => o.versionId === version.id)?.id;
}

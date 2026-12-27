import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';
import type { CoinOrderView, CoinsView, CreateCoinOrderInput } from '@game-api/contracts';
import { schema, type Database, type Transaction } from '@game-api/db';
import type { CoinSettings, CoreContext } from './context.ts';
import { ServiceError, notFound, one } from './errors.ts';
import { requireUnderLimit } from './limits.ts';
import { accounts } from './ledger.ts';
import { requireBuyer } from './members.ts';
import { requireVisit } from './origins.ts';
import { requireActiveGame } from './players.ts';

const { coinLots, coinUses, coinWallets, orders, players } = schema;

type Order = typeof orders.$inferSelect;

export function coinService(context: CoreContext) {
  const { db, coins: settings } = context;

  function requireCoins(): CoinSettings {
    if (!settings) throw new ServiceError('not_found', 'コインを使わない設定です');
    return settings;
  }

  /** ゲームごとに分ける設定なら、どのゲームのコインかを必ず指定させる。 */
  function walletGame({ scope }: CoinSettings, gameId: string | undefined): string | null {
    if (scope === 'shared') return null;
    if (!gameId) throw new ServiceError('invalid_request', 'gameId を指定してください');
    return gameId;
  }

  /** ゲームから開いた購入画面なら、そのゲームが手元のものかを見る。マイページから買うコインは、必ず本物。 */
  async function isTestVisit(
    userId: string,
    gameId: string | undefined,
    origin: string | undefined,
  ) {
    if (origin === undefined) return false;
    if (!gameId) throw new ServiceError('invalid_request', 'gameId を指定してください');
    return (await requireVisit(context, { gameId, origin, userId })).isTest;
  }

  return {
    async getCoins(userId: string, gameId?: string, origin?: string): Promise<CoinsView> {
      const rules = requireCoins();
      const { yenPerCoin, packs, validMonths, maxBalance } = rules;
      const owner = { userId, gameId: walletGame(rules, gameId) };
      const wallet = await findWallet(db, {
        ...owner,
        isTest: await isTestVisit(userId, gameId, origin),
      });
      const lots = wallet ? await usableLots(db, wallet.id) : [];
      return {
        balance: sumRemaining(lots),
        lots: lots.map((l) => ({ coins: l.remaining, expiresAt: l.expiresAt.toISOString() })),
        packs: packs.map((coins) => ({ coins, price: coins * yenPerCoin })),
        ...{ validMonths, maxBalance },
      };
    },

    /** コインを買う注文を作る。支払いは、商品と同じ startCheckout で始める。 */
    async createCoinOrder(
      userId: string,
      { coins, gameId, origin }: CreateCoinOrderInput,
      idempotencyKey: string,
      { ip }: { ip?: string | null } = {},
    ): Promise<CoinOrderView> {
      const rules = requireCoins();
      if (!rules.packs.includes(coins)) {
        throw new ServiceError('invalid_request', '買う枚数を、売っている中から選んでください');
      }
      const scopedGame = walletGame(rules, gameId);
      const isTest = await isTestVisit(userId, gameId, origin);
      const amount = coins * rules.yenPerCoin;
      await requireUnderLimit(context, 'orders', { userId, ip });
      const orderId = await db.transaction(async (tx) => {
        if (!isTest) await requireBuyer(tx, context, userId, { amount });
        if (scopedGame) await requireActiveGame(tx, scopedGame);
        const wallet = await lockWallet(tx, { userId, gameId: scopedGame, isTest });
        const previous = await tx.query.orders.findFirst({
          where: and(eq(orders.userId, userId), eq(orders.idempotencyKey, idempotencyKey)),
        });
        if (previous) {
          const same =
            previous.kind === 'coins' &&
            previous.coins === coins &&
            previous.walletId === wallet.id;
          if (!same) throw new ServiceError('conflict', '同じ冪等キーが、別の内容に使われています');
          return previous.id;
        }
        await requireRoom(tx, rules, wallet.id, coins);
        const created = one(
          await tx
            .insert(orders)
            .values({
              ...{ kind: 'coins', isTest, userId, walletId: wallet.id, payWith: 'direct' },
              ...{ coins, amount, currency: 'JPY', idempotencyKey },
            })
            .returning(),
        );
        return created.id;
      });
      return getCoinOrder(db, userId, orderId);
    },
  };
}

export async function getCoinOrder(
  db: Database,
  userId: string,
  orderId: string,
): Promise<CoinOrderView> {
  const [row] = await db
    .select({ order: orders, expiresAt: coinLots.expiresAt })
    .from(orders)
    .leftJoin(coinLots, eq(coinLots.orderId, orders.id))
    .where(and(eq(orders.id, orderId), eq(orders.userId, userId), eq(orders.kind, 'coins')));
  if (!row) throw notFound('注文');
  const { id, amount, currency, status, isTest, createdAt } = row.order;
  return {
    ...{ kind: 'coins', id, coins: requireCount(row.order), amount, currency, status, isTest },
    createdAt: createdAt.toISOString(),
    expiresAt: row.expiresAt?.toISOString() ?? null,
  };
}

/** 持てる上限を超えるなら断る。支払いが済んだコインは、上限を超えても必ず付ける。 */
export async function requireRoom(
  tx: Transaction,
  { maxBalance }: CoinSettings,
  walletId: string,
  coins: number,
): Promise<void> {
  const balance = sumRemaining(await usableLots(tx, walletId));
  if (balance + coins > maxBalance) {
    throw new ServiceError('coin_limit', `持てるコインは${maxBalance}枚までです`, { balance });
  }
}

/** 買ったコインを付ける。支払いの確定と同じトランザクションで呼ぶ。 */
export async function addLot(
  tx: Transaction,
  settings: CoinSettings,
  order: Order,
): Promise<Map<string, number>> {
  if (!order.walletId) throw new Error(`order ${order.id} has no wallet`);
  const coins = requireCount(order);
  // 月の足し算は日本の暦で行う。8月31日に買えば、2月の末日まで。
  const expiresAt = sql`(${new Date().toISOString()}::timestamptz at time zone 'Asia/Tokyo'
    + make_interval(months => ${settings.validMonths})) at time zone 'Asia/Tokyo'`;
  await tx.insert(coinLots).values({
    ...{ walletId: order.walletId, orderId: order.id, coins, remaining: coins },
    ...{ yenPerCoin: order.amount / coins, expiresAt },
  });
  return new Map([[accounts.coins, -order.amount]]);
}

/** コインで払う。期限の近いものから減らす。足りなければ何も変えずに断る。 */
export async function spend(
  tx: Transaction,
  settings: CoinSettings,
  order: Order,
  gameId: string,
): Promise<Map<string, number>> {
  const needed = requireCount(order);
  const wallet = await lockWallet(tx, walletOf(settings, order, gameId));
  const lots = await usableLots(tx, wallet.id);
  const balance = sumRemaining(lots);
  if (balance < needed) {
    throw new ServiceError('insufficient_coins', 'コインが足りません', { needed, balance });
  }
  if (lots.some((lot) => lot.yenPerCoin * needed !== order.amount)) {
    throw new Error('yenPerCoin must not change while coins are outstanding');
  }
  let left = needed;
  for (const lot of lots) {
    if (left === 0) break;
    const used = Math.min(left, lot.remaining);
    await tx
      .update(coinLots)
      .set({ remaining: lot.remaining - used })
      .where(eq(coinLots.id, lot.id));
    await tx.insert(coinUses).values({ orderId: order.id, lotId: lot.id, coins: used });
    left -= used;
  }
  return new Map([[accounts.coins, order.amount]]);
}

/**
 * コインで買った品の返金。使ったコインを、元の期限のまま戻す。
 * 支払いが取り消されたコインの分は、revokeLot がゲームの売上から引き終えているので、戻しも記録もしない。
 */
export async function restore(
  tx: Transaction,
  settings: CoinSettings,
  order: Order,
  gameId: string,
): Promise<Map<string, number>> {
  await lockWallet(tx, walletOf(settings, order, gameId));
  const uses = await tx
    .select({ use: coinUses, lot: coinLots })
    .from(coinUses)
    .innerJoin(coinLots, eq(coinLots.id, coinUses.lotId))
    .where(and(eq(coinUses.orderId, order.id), isNull(coinUses.refundedAt)));
  let returned = 0;
  for (const { use, lot } of uses) {
    if (lot.revokedAt) continue;
    await tx
      .update(coinLots)
      .set({ remaining: lot.remaining + use.coins })
      .where(eq(coinLots.id, lot.id));
    returned += use.coins * lot.yenPerCoin;
  }
  await tx.update(coinUses).set({ refundedAt: new Date() }).where(eq(coinUses.orderId, order.id));
  return new Map([
    [accounts.game(gameId), returned],
    [accounts.coins, -returned],
  ]);
}

/**
 * コインの購入の返金やチャージバック。残りのコインを止め、使われた分はゲームの売上から戻す。
 * 使って手に入れた品は残し、運営の確認に回す。
 */
export async function revokeLot(
  tx: Transaction,
  order: Order,
): Promise<{ amounts: Map<string, number>; used: boolean }> {
  if (!order.walletId) throw new Error(`order ${order.id} has no wallet`);
  await tx
    .select()
    .from(coinWallets)
    .where(eq(coinWallets.id, order.walletId))
    .for('no key update');
  const lot = one(
    await tx
      .update(coinLots)
      .set({ revokedAt: new Date() })
      .where(eq(coinLots.orderId, order.id))
      .returning(),
  );
  const uses = await tx
    .select({ gameId: players.gameId, coins: sql`sum(${coinUses.coins})`.mapWith(Number) })
    .from(coinUses)
    .innerJoin(orders, eq(orders.id, coinUses.orderId))
    .innerJoin(players, eq(players.id, orders.playerId))
    .where(and(eq(coinUses.lotId, lot.id), isNull(coinUses.refundedAt)))
    .groupBy(players.gameId);
  const amounts = new Map([[accounts.coins, lot.remaining * lot.yenPerCoin]]);
  for (const { gameId, coins } of uses) amounts.set(accounts.game(gameId), coins * lot.yenPerCoin);
  return { amounts, used: uses.length > 0 };
}

interface WalletOwner {
  userId: string;
  gameId: string | null;
  isTest: boolean;
}

const walletOf = ({ scope }: CoinSettings, order: Order, gameId: string): WalletOwner => ({
  ...{ userId: order.userId, isTest: order.isTest },
  gameId: scope === 'shared' ? null : gameId,
});

function findWallet(db: Database | Transaction, { userId, gameId, isTest }: WalletOwner) {
  return db.query.coinWallets.findFirst({
    where: and(
      ...[eq(coinWallets.userId, userId), eq(coinWallets.isTest, isTest)],
      gameId === null ? isNull(coinWallets.gameId) : eq(coinWallets.gameId, gameId),
    ),
  });
}

async function lockWallet(tx: Transaction, owner: WalletOwner) {
  await tx.insert(coinWallets).values(owner).onConflictDoNothing();
  const wallet = await findWallet(tx, owner);
  if (!wallet) throw new Error('wallet was not created');
  return one(
    await tx.select().from(coinWallets).where(eq(coinWallets.id, wallet.id)).for('no key update'),
  );
}

function usableLots(db: Database | Transaction, walletId: string) {
  return db
    .select()
    .from(coinLots)
    .where(
      and(
        eq(coinLots.walletId, walletId),
        gt(coinLots.remaining, 0),
        gt(coinLots.expiresAt, new Date()),
        isNull(coinLots.revokedAt),
        isNull(coinLots.suspendedAt),
      ),
    )
    .orderBy(asc(coinLots.expiresAt), asc(coinLots.createdAt), asc(coinLots.id));
}

const sumRemaining = (lots: { remaining: number }[]) =>
  lots.reduce((total, lot) => total + lot.remaining, 0);

function requireCount({ id, coins }: Order): number {
  if (coins === null) throw new Error(`order ${id} has no coin count`);
  return coins;
}

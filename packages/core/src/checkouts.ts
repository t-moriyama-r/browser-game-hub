import { and, eq, gt, inArray, isNotNull, ne, type SQL } from 'drizzle-orm';
import { schema, type Database, type Transaction } from '@game-api/db';
import type { PaymentProvider } from '@game-api/payments';
import { requireProven } from './checks.ts';
import type { CoreContext } from './context.ts';
import { ServiceError } from './errors.ts';
import { requireUnblocked } from './members.ts';
import { requireActiveGame } from './players.ts';
import { requireForSale } from './sellers.ts';

const { orders, players, products, productVersions } = schema;

type Order = typeof orders.$inferSelect;
type Deadline = Pick<Order, 'checkoutAction' | 'checkoutExpiresAt'>;

const MINUTE = 60_000;
/** 支払いの画面を使える長さ。初めの14分は、通信が切れても、同じ期限のまま頼み直せる。 */
const LIFETIME_MS = 45 * MINUTE;
/** 画面を新しく作るときに、決済会社が求める残り時間。Stripe は30分より短い期限を断る。 */
const START_MS = 31 * MINUTE;
/** 開いてすぐ切れないように、少し手前で区切る。 */
const REOPEN_MS = 5 * MINUTE;
/** 期限のまぎわに払った分の通知を待つ時間。 */
const SETTLE_MS = 10 * MINUTE;

/** 支払いの画面の期限。1つの注文では、初めに決めた時刻をずっと使う。 */
export const deadlineOf = ({ checkoutExpiresAt }: Deadline) =>
  checkoutExpiresAt ?? new Date(Date.now() + LIFETIME_MS);

/** この注文の支払いを、続きから始められるか。 */
export function canStillPay({ checkoutAction, checkoutExpiresAt }: Deadline): boolean {
  const left = checkoutAction ? REOPEN_MS : START_MS;
  return !checkoutExpiresAt || checkoutExpiresAt.getTime() > Date.now() + left;
}

/**
 * まだ払われるかもしれない注文。取り消した注文も、決済会社の画面が閉じるまでは払える。
 * 上限を数えるときに入れないと、画面を開いたまま待つだけで、後から上限を超えて払える。
 */
export const mayBePaid = (exceptOrderId?: string): SQL | undefined =>
  and(
    ...[eq(orders.isTest, false), inArray(orders.status, ['created', 'canceled'])],
    gt(orders.checkoutExpiresAt, new Date(Date.now() - SETTLE_MS)),
    exceptOrderId ? ne(orders.id, exceptOrderId) : undefined,
  );

/** 取り消した注文の、決済会社の画面を閉じる。閉じられたら、もう払われないので上限にも数えない。 */
export async function closeCheckout(
  { db }: Pick<CoreContext, 'db'>,
  provider: PaymentProvider,
  { id, providerReference }: Pick<Order, 'id' | 'providerReference'>,
): Promise<void> {
  if (!providerReference || !(await provider.expireCheckout(providerReference))) return;
  await db
    .update(orders)
    .set({ checkoutExpiresAt: null })
    .where(and(eq(orders.id, id), eq(orders.status, 'canceled')));
}

/** 会員の購入か、ゲームの販売が止まっているか。 */
export const isStopped = (
  db: Database | Transaction,
  { userId, gameId }: { userId: string; gameId: string },
): Promise<boolean> =>
  refuses(async () => {
    await requireUnblocked(db, userId);
    await requireActiveGame(db, gameId);
    await requireForSale(db, gameId);
  });

async function refuses(check: () => Promise<void>): Promise<boolean> {
  try {
    await check();
    return false;
  } catch (error) {
    if (error instanceof ServiceError) return true;
    throw error;
  }
}

export function checkoutService(context: CoreContext) {
  const { db, providers } = context;

  return {
    /**
     * 売れなくなった注文の支払いの画面を閉じる。会員、ゲーム、品のどれかが止まったか、注文を取り消したとき。
     * 止める操作はいくつもあるので、開いている画面のほうから見る。1分おきに呼ぶ。
     */
    async closeStoppedCheckouts(): Promise<void> {
      const open = await db
        .select({
          ...{ order: orders, gameId: players.gameId },
          ...{ productId: products.id, active: products.active },
        })
        .from(orders)
        .innerJoin(players, eq(players.id, orders.playerId))
        .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
        .innerJoin(products, eq(products.id, productVersions.productId))
        .where(
          and(
            ...[eq(orders.isTest, false), inArray(orders.status, ['created', 'canceled'])],
            ...[gt(orders.checkoutExpiresAt, new Date()), isNotNull(orders.providerReference)],
          ),
        );
      const errors: unknown[] = [];
      for (const { order, gameId, productId, active } of open) {
        // 1つの注文でつまずいても、残りは閉じる。
        try {
          const stopped =
            order.status === 'canceled' ||
            !active ||
            (await isStopped(db, { userId: order.userId, gameId })) ||
            (await refuses(() => requireProven(db, context, gameId, productId)));
          if (!stopped) continue;
          // 先に取り消す。閉じる前に払われたときは、取り消したあとの支払いとして運営に出る。
          await db
            .update(orders)
            .set({ status: 'canceled' })
            .where(and(eq(orders.id, order.id), eq(orders.status, 'created')));
          const provider = providers.find(({ name }) => name === order.provider);
          if (provider) await closeCheckout(context, provider, order);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 0) throw new AggregateError(errors, '閉じられない支払いの画面があります');
    },
  };
}

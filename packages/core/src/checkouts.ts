import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, ne, or, type SQL } from 'drizzle-orm';
import { schema, type Database, type ProductDefinition, type Transaction } from '@game-api/db';
import { requireProven } from './checks.ts';
import type { CoreContext } from './context.ts';
import { requireCountry } from './countries.ts';
import { ServiceError } from './errors.ts';
import { isOverMonthlyLimit, requireUnblocked } from './members.ts';
import { requireActiveGame } from './players.ts';
import { requireForSale, sellingTogether, type SellerLimitError } from './sellers.ts';
import { requirePurchasesOpen } from './stops.ts';

const { games, orders, players, products, productVersions } = schema;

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

/** 支払いの結果を、まだ待っている注文。やめて画面を閉じたものは、期限が過ぎたら待たない。 */
export const isAwaited = (): SQL | undefined => {
  const now = Date.now();
  return and(
    eq(orders.status, 'created'),
    or(
      gt(orders.checkoutExpiresAt, new Date(now - SETTLE_MS)),
      // まだ支払いの画面を開いていない。
      and(
        isNull(orders.checkoutExpiresAt),
        gt(orders.createdAt, new Date(now - LIFETIME_MS - SETTLE_MS)),
      ),
    ),
  );
};

/**
 * 決済会社の画面を閉じ、注文を取り消す。閉じられたら、もう払われないので上限にも数えない。
 * 払い終えていて閉じられなければ、何も変えずに false を返す。
 */
export const closeCheckout = async (
  context: Pick<CoreContext, 'db' | 'providers'>,
  order: Order,
): Promise<boolean> => (await closeRow(context, order)) !== 'open';

/** already は、ほかの処理が先に閉じていたこと。 */
async function closeRow(
  { db, providers }: Pick<CoreContext, 'db' | 'providers'>,
  { id, provider: name, providerReference }: Order,
): Promise<'closed' | 'already' | 'open'> {
  const provider = providers.find((p) => p.name === name);
  if (!provider || !providerReference) return 'open';
  if (!(await provider.expireCheckout(providerReference))) return 'open';
  const closed = await db
    .update(orders)
    .set({ status: 'canceled', checkoutExpiresAt: null })
    .where(
      and(
        ...[eq(orders.id, id), inArray(orders.status, ['created', 'canceled'])],
        isNotNull(orders.checkoutExpiresAt),
      ),
    )
    .returning({ id: orders.id });
  return closed.length > 0 ? 'closed' : 'already';
}

/**
 * 会員が開いたままにした支払いの画面を閉じる。1つでも閉じたら true。
 * 小窓を×で閉じると、こちらには何も届かない。払わない画面のせいで、上限に当たって買えなくなるのを防ぐ。
 */
export async function closeLeftOpen(
  context: CoreContext,
  { userId, amount }: { userId: string; amount: number },
): Promise<boolean> {
  // すべて閉じても買えないなら、払っている途中かもしれない画面には触らない。
  if (await isOverMonthlyLimit(context.db, context, { userId, amount })) return false;
  const open = await context.db
    .select()
    .from(orders)
    .where(and(eq(orders.userId, userId), mayBePaid(), isNotNull(orders.providerReference)));
  const closed = await Promise.all(
    // 閉じられない画面は、数えたままにする。
    open.map((order) => closeCheckout(context, order).catch(() => false)),
  );
  return closed.includes(true);
}

/**
 * 開発者の月の上限で買えないとき、開いたまま払われていない支払いの画面を、空く額が足りるまで閉じる。
 * 本人の画面を先に、あとは古い順にする。すべて閉じても足りないなら、どの画面にも触らない。
 */
export async function closeIdle(
  context: CoreContext,
  { developerId, over, ownOver }: SellerLimitError,
  { id: orderId, userId }: { id: string; userId: string },
): Promise<void> {
  // 同じ口座の人の分も合わせて数えるので、閉じるときも合わせて探す。
  const sellers = await sellingTogether(context.db, developerId);
  const now = Date.now();
  const idleMs = (context.sellerRules.idleMinutes ?? 10) * MINUTE;
  // 始めた時刻は開き直すと新しくなるので、変わらない期限のほうから数える。
  const isOld = lt(orders.checkoutExpiresAt, new Date(now + LIFETIME_MS - idleMs));
  const idle = await context.db
    .select({ order: orders })
    .from(orders)
    .innerJoin(players, eq(players.id, orders.playerId))
    .innerJoin(games, eq(games.id, players.gameId))
    .where(
      and(
        ...[inArray(games.developerId, sellers), mayBePaid(orderId)],
        isNotNull(orders.providerReference),
        // 取り消した画面と、本人が開いたほかの画面は、待たずに閉じてよい。
        or(eq(orders.status, 'canceled'), eq(orders.userId, userId), isOld),
        or(isNull(orders.submittedAt), lt(orders.submittedAt, new Date(now - idleMs))),
      ),
    )
    .orderBy(asc(orders.checkoutExpiresAt));
  const sum = (list: Order[]) => list.reduce((total, { amount }) => total + amount, 0);
  const [own, others] = [true, false].map((isOwn) =>
    idle.flatMap(({ order }) => ((order.userId === userId) === isOwn ? order : [])),
  ) as [Order[], Order[]];
  if (sum(own) < ownOver || sum([...own, ...others]) < over) return;

  /** 足りる分だけをまとめて閉じる。ほかの人が先に閉じていた分は、その人が使うので、次の画面を閉じる。 */
  const free = async (list: Order[], need: number) => {
    let [freed, stuck] = [0, 0];
    for (let rest = list; freed < need && rest.length > 0;) {
      let picked = 0;
      const batch = rest.filter((order) => {
        const isNeeded = freed + picked < need;
        if (isNeeded) picked += order.amount;
        return isNeeded;
      });
      const results = await Promise.all(
        batch.map((order) => closeRow(context, order).catch(() => 'open' as const)),
      );
      const total = (result: string) => sum(batch.filter((_, i) => results[i] === result));
      freed += total('closed');
      stuck += total('open');
      rest = rest.slice(batch.length);
    }
    return { freed, stuck };
  };
  const mine = await free(own, Math.max(ownOver, over));
  // 本人の画面が閉じられず、どのみち買えないなら、ほかの人の画面には触らない。
  if (sum(own) - mine.stuck < ownOver) return;
  await free(others, over - mine.freed);
}

/** 1件の購入。誰が、どの国から、何を買うか。 */
export interface Sale {
  userId: string;
  gameId: string;
  productId: string;
  country: string | null;
  kind: ProductDefinition['kind'];
}

/** サービス全体、国、会員の購入、ゲームの販売、品のどれかが止まっているか。支払いを始めるときに断るのと同じ決まりを使う。 */
export async function isStopped(
  db: Database | Transaction,
  context: CoreContext,
  { userId, gameId, productId, country, kind }: Sale,
): Promise<boolean> {
  try {
    await requirePurchasesOpen(db, context, userId);
    await requireCountry(db, country, kind);
    await requireUnblocked(db, userId);
    await requireActiveGame(db, gameId);
    await requireForSale(db, gameId);
    await requireProven(db, context, gameId, productId);
  } catch (error) {
    if (error instanceof ServiceError) return true;
    throw error;
  }
  const product = await db.query.products.findFirst({ where: eq(products.id, productId) });
  return !product?.active;
}

export function checkoutService(context: CoreContext) {
  const { db } = context;

  return {
    /**
     * 売れなくなった注文の支払いの画面を閉じる。サービス全体、国、会員、ゲーム、品のどれかが止まったか、注文を取り消したとき。
     * 止める操作はいくつもあるので、開いている画面のほうから見る。止める操作があったときと、見回りのときに動かす。
     */
    async closeStoppedCheckouts(): Promise<void> {
      const open = await db
        .select({
          ...{ order: orders, gameId: players.gameId, productId: productVersions.productId },
          definition: productVersions.definition,
        })
        .from(orders)
        .innerJoin(players, eq(players.id, orders.playerId))
        .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
        .where(
          and(
            ...[eq(orders.isTest, false), inArray(orders.status, ['created', 'canceled'])],
            ...[gt(orders.checkoutExpiresAt, new Date()), isNotNull(orders.providerReference)],
          ),
        );
      const errors: unknown[] = [];
      for (const { order, gameId, productId, definition } of open) {
        // 1つの注文でつまずいても、残りは閉じる。
        try {
          const { id, userId, status, country } = order;
          if (status !== 'canceled') {
            if (
              !(await isStopped(db, context, {
                ...{ userId, gameId, productId, country },
                kind: definition.kind,
              }))
            )
              continue;
            // 先に取り消す。閉じる前に払われたときは、取り消したあとの支払いとして運営に出る。
            await db
              .update(orders)
              .set({ status: 'canceled' })
              .where(and(eq(orders.id, id), eq(orders.status, 'created')));
          }
          await closeCheckout(context, order);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 0) throw new AggregateError(errors, '閉じられない支払いの画面があります');
    },
  };
}

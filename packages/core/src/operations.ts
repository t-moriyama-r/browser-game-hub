import { and, asc, desc, eq, ilike, inArray, isNotNull, isNull, or, type SQL } from 'drizzle-orm';
import type {
  OperatorGameView,
  OperatorLogView,
  OperatorMemberView,
  OperatorOrderView,
  OperatorPayoutView,
  TodoView,
} from '@game-api/contracts';
import { schema } from '@game-api/db';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import type { CoreContext } from './context.ts';
import { notFound } from './errors.ts';
import { UUID } from './ids.ts';

const {
  auditLogs,
  developers,
  games,
  orders,
  payoutAccounts,
  payouts,
  players,
  productVersions,
  providerEvents,
  users,
} = schema;

const PAGE = 50;

/** 運営の画面が読むもの。変える操作は、それぞれの処理の側にある。 */
export function operationService({ db }: CoreContext) {
  const listOrders = async (where: SQL | undefined): Promise<OperatorOrderView[]> => {
    const rows = await db
      .select({ order: orders, product: productVersions.name, game: games })
      .from(orders)
      .leftJoin(productVersions, eq(productVersions.id, orders.productVersionId))
      .leftJoin(players, eq(players.id, orders.playerId))
      .leftJoin(games, eq(games.id, players.gameId))
      .where(where)
      .orderBy(desc(orders.createdAt), desc(orders.id))
      .limit(PAGE);
    return rows.map(({ order, product, game }) => ({
      ...{ id: order.id, name: product ?? `コイン ${order.coins}枚`, gameName: game?.name ?? null },
      ...{ amount: order.amount, currency: order.currency, status: order.status },
      ...{ isTest: order.isTest, memberId: order.userId, paymentId: order.paymentId },
      createdAt: order.createdAt.toISOString(),
    }));
  };

  const listPayouts = async (where?: SQL): Promise<OperatorPayoutView[]> => {
    const rows = await db
      .select({ payout: payouts, developerName: developers.name, account: payoutAccounts.status })
      .from(payouts)
      .innerJoin(developers, eq(developers.id, payouts.developerId))
      .leftJoin(payoutAccounts, eq(payoutAccounts.developerId, payouts.developerId))
      .where(where)
      .orderBy(desc(payouts.createdAt), desc(payouts.id))
      .limit(PAGE);
    return rows.map(({ payout, developerName, account }) => ({
      ...{ id: payout.id, developerName, gross: payout.gross, amount: payout.amount },
      ...{ currency: payout.currency, status: payout.status, account: account ?? 'none' },
      ...{ createdAt: payout.createdAt.toISOString() },
      paidAt: payout.paidAt?.toISOString() ?? null,
    }));
  };

  return {
    /** 人が決めるまで進まないものを、古い順に1つの一覧にする。 */
    async listTodos(): Promise<TodoView[]> {
      const events = await db
        .select({ event: providerEvents, order: orders })
        .from(providerEvents)
        .leftJoin(
          orders,
          and(
            eq(orders.provider, providerEvents.provider),
            eq(orders.paymentId, providerEvents.paymentId),
          ),
        )
        .where(
          and(
            isNull(providerEvents.reviewedAt),
            or(
              eq(providerEvents.status, 'needs_review'),
              // 申し立ては、結果が出るまで残す。
              and(eq(providerEvents.type, 'payment.disputed'), eq(orders.status, 'disputed')),
            ),
          ),
        );
      const stopped = await db.query.games.findMany({ where: isNotNull(games.salesStoppedAt) });
      const waiting = await listPayouts(inArray(payouts.status, ['draft', 'failed']));
      const todos: TodoView[] = [
        ...events.map(({ event, order }) => ({
          kind: event.status === 'needs_review' ? ('payment' as const) : ('dispute' as const),
          ...{ id: event.eventId, provider: event.provider, reason: event.reason ?? event.type },
          ...{ orderId: order?.id ?? null, amount: order?.amount ?? event.amount },
          at: event.receivedAt.toISOString(),
        })),
        ...stopped.map((game) => ({
          ...{ kind: 'sales_stopped' as const, id: game.id, gameName: game.name },
          reason: game.salesStoppedReason ?? '',
          at: (game.salesStoppedAt ?? game.createdAt).toISOString(),
        })),
        ...waiting.map((payout) => ({
          ...{ kind: 'payout' as const, id: payout.id, amount: payout.amount },
          ...{ developerName: payout.developerName, failed: payout.status === 'failed' },
          at: payout.createdAt,
        })),
      ];
      return todos.sort((a, b) => a.at.localeCompare(b.at));
    },

    /** 確認待ちの支払いを、確かめたことにする。お金も品も動かさない。 */
    async markReviewed(provider: string, eventId: string, by: OperatorAction): Promise<void> {
      await db.transaction(async (tx) => {
        const updated = await tx
          .update(providerEvents)
          .set({ reviewedAt: new Date() })
          .where(
            and(
              ...[eq(providerEvents.provider, provider), eq(providerEvents.eventId, eventId)],
              ...[eq(providerEvents.status, 'needs_review'), isNull(providerEvents.reviewedAt)],
            ),
          )
          .returning();
        if (updated.length === 0) throw notFound('確認待ちの支払い');
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'payment.reviewed' },
          detail: { provider, eventId, reason: by.reason },
        });
      });
    },

    /** 注文の番号、決済会社の番号、会員の番号かメールアドレスで探す。空なら新しい順。 */
    async findOrders(query: string): Promise<OperatorOrderView[]> {
      if (query === '') return listOrders(undefined);
      if (UUID.test(query)) return listOrders(or(eq(orders.id, query), eq(orders.userId, query)));
      if (!query.includes('@')) return listOrders(eq(orders.paymentId, query));
      const member = await db.query.users.findFirst({
        where: eq(users.email, query.toLowerCase()),
      });
      return member ? listOrders(eq(orders.userId, member.id)) : [];
    },

    async findGames(query: string): Promise<OperatorGameView[]> {
      const rows = await db
        .select({ game: games, developer: developers, account: payoutAccounts.status })
        .from(games)
        .innerJoin(developers, eq(developers.id, games.developerId))
        .leftJoin(payoutAccounts, eq(payoutAccounts.developerId, developers.id))
        .where(
          UUID.test(query)
            ? or(eq(games.id, query), eq(developers.id, query))
            : or(ilike(games.name, contains(query)), ilike(developers.name, contains(query))),
        )
        .orderBy(desc(games.createdAt), asc(games.id))
        .limit(PAGE);
      return rows.map(({ game, developer, account }) => ({
        ...{ id: game.id, name: game.name, status: game.status },
        ...{ developerId: developer.id, developerName: developer.name },
        ...{ seller: account ?? 'none', monthlySalesLimit: developer.monthlySalesLimit },
        salesStoppedReason: game.salesStoppedAt ? (game.salesStoppedReason ?? '') : null,
      }));
    },

    /** 会員の番号かメールアドレスで、ちょうど合う1人だけを探す。一覧は出さない。 */
    async findMember(query: string): Promise<OperatorMemberView | null> {
      const user = await db.query.users.findFirst({
        where: UUID.test(query) ? eq(users.id, query) : eq(users.email, query.toLowerCase()),
      });
      if (!user) return null;
      return {
        ...{ id: user.id, email: user.email && mask(user.email), status: user.status },
        ...{ purchasesBlocked: user.purchasesBlockedAt !== null },
        ...{ createdAt: user.createdAt.toISOString(), deleted: user.deletedAt !== null },
      };
    },

    /** 隠してあるメールアドレスを開く。誰が、なぜ見たかを残す。 */
    revealEmail: (userId: string, by: OperatorAction): Promise<string> =>
      db.transaction(async (tx) => {
        const user = await tx.query.users.findFirst({ where: eq(users.id, userId) });
        if (!user?.email) throw notFound('会員のメールアドレス');
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'member.email_viewed', subjectId: userId },
          detail: { reason: by.reason },
        });
        return user.email;
      }),

    listAllPayouts: () => listPayouts(),

    async listAllLogs(): Promise<OperatorLogView[]> {
      const rows = await db
        .select()
        .from(auditLogs)
        .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
        .limit(PAGE * 4);
      return rows.map(
        ({ id, actor, action, detail, createdAt, gameId, developerId, subjectId }) => ({
          ...{ id, actor, action, detail, target: subjectId ?? gameId ?? developerId },
          createdAt: createdAt.toISOString(),
        }),
      );
    },
  };
}

/** 入力の % と _ を、ただの文字として探す。 */
const contains = (query: string) => `%${query.replace(/[\\%_]/g, '\\$&')}%`;

function mask(email: string): string {
  const at = email.lastIndexOf('@');
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

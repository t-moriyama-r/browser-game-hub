import {
  and,
  asc,
  desc,
  eq,
  ilike,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { isForbidden, MAX_SEEN_REPORTS } from '@game-api/contracts';
import type {
  OperatorGameView,
  OperatorLogView,
  OperatorMemberView,
  OperatorOrderView,
  OperatorPayoutView,
  PayoutRunView,
  TodoView,
} from '@game-api/contracts';
import { listFlags } from './flags.ts';
import { listHolds } from './holds.ts';
import { schema } from '@game-api/db';
import { stuckAlerts } from './alerts.ts';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import { isBankHeld, type BankNames } from './banks.ts';
import { latestVersion } from './catalog.ts';
import { describe, namesAndCount } from './check-records.ts';
import { foundIn, hasUnseenPrize, seenOf } from './checks.ts';
import type { CoreContext } from './context.ts';
import { notFound } from './errors.ts';
import { hasOpenDispute, isPartlyReturned, isReturnable } from './order-state.ts';
import { UUID } from './ids.ts';
import { isForOldAddress } from './mails.ts';
import { RESULT_TYPES } from './payment-events.ts';
import { canRefundOtherwise, refundState } from './refunds.ts';
import { askFor } from './errands.ts';
import { watchOf } from './file-watch.ts';
import { waitsForFiles } from './old-files.ts';
import { listedReason } from './site-list.ts';

const {
  apiKeys,
  auditLogs,
  developers,
  gameOrigins,
  games,
  itemReports,
  mails,
  operators,
  orders,
  payoutAccounts,
  payouts,
  players,
  productChecks,
  products,
  productVersions,
  providerEvents,
  users,
  stoppedCards,
} = schema;

const PAGE = 50;
/** 毎日動く振込の処理が、これより長く動いていなければ知らせる。動く時刻は、日によって少しずれる。 */
const LATE_RUN = 26 * 60 * 60 * 1000;
/** 1つの品の、起きたことごとに出す、買った人の一言の数。 */
const MAX_NOTES = 5;

const peopleIn = (rows: { report: { userId: string } }[]) =>
  new Set(rows.map(({ report }) => report.userId)).size;

const isFirm = (verdict: string | null) => verdict === 'works' || verdict === 'broken';

/** 販売を止めた理由。ページが危険なサイトの一覧に載っていれば、いま載っているページも書く。 */
const whyStopped = (game: typeof schema.games.$inferSelect): string => {
  const { salesStoppedReason: reason, salesStoppedBy: by, listedSite } = game;
  if (!listedSite)
    return by === 'unsafe_site' ? `${reason ?? ''}（いまは一覧に載っていません）` : (reason ?? '');
  const listed = listedReason(listedSite);
  return by === 'unsafe_site' ? listed : [reason, listed].filter(Boolean).join('。');
};

/** 運営の画面が読むもの。変える操作は、それぞれの処理の側にある。 */
export function operationService({ db }: CoreContext, { bankNames }: { bankNames: BankNames }) {
  const listOrders = async (where: SQL | undefined): Promise<OperatorOrderView[]> => {
    const rows = await db
      .select({
        ...{ order: orders, name: productVersions.name, gameName: games.name },
        cardStoppedBy: sql<string | null>`(
          select c.order_id from ${stoppedCards} c
          where c.order_id = ${orders.id} or c.mark = ${orders.cardMark}
          order by c.order_id = ${orders.id} desc, c.created_at limit 1)`,
        isDisputed: hasOpenDispute,
      })
      .from(orders)
      .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
      .innerJoin(players, eq(players.id, orders.playerId))
      .innerJoin(games, eq(games.id, players.gameId))
      .where(where)
      .orderBy(desc(orders.createdAt), desc(orders.id))
      .limit(PAGE);
    return rows.map(({ order, name, gameName, cardStoppedBy, isDisputed }) => ({
      cardStoppedBy,
      ...{ id: order.id, name, gameName },
      ...{ amount: order.amount, currency: order.currency, status: order.status },
      ...{ isTest: order.isTest, memberId: order.userId, paymentId: order.paymentId },
      ...{ country: order.country, cardCountry: order.cardCountry, refused: order.refusedReason },
      refund: refundState(order, isDisputed),
      canRefundOtherwise: canRefundOtherwise(order),
      ...{ refundMethod: order.refundMethod, returnedAmount: order.returnedAmount },
      canRestore: order.refundCause === 'broken',
      createdAt: order.createdAt.toISOString(),
    }));
  };

  const listPayouts = async (where?: SQL): Promise<OperatorPayoutView[]> => {
    const rows = await db
      .select({
        ...{ payout: payouts, developerName: developers.name },
        ...{ account: payoutAccounts },
        // 替わったあとの口座に、まだ1回も振り込み終えていないか。
        hasNewBank: sql<boolean>`${payoutAccounts.bankChangedAt} is not null and not exists (
          select 1 from payouts p
          where p.developer_id = ${payouts.developerId}
            and p.status = 'paid' and p.bank_id = ${payoutAccounts.bankId})`,
        hasStopped: sql<boolean>`exists (
          select 1 from payout_items i
          join ledger_entries e on e.id = i.entry_id
          join games g on g.id::text = split_part(e.account, ':', 2)
          where i.payout_id = ${payouts.id} and g.sales_stopped_at is not null)`,
      })
      .from(payouts)
      .innerJoin(developers, eq(developers.id, payouts.developerId))
      .leftJoin(payoutAccounts, eq(payoutAccounts.developerId, payouts.developerId))
      .where(where)
      .orderBy(desc(payouts.createdAt), desc(payouts.id))
      .limit(PAGE);
    return rows.map(({ payout, developerName, account, hasStopped, hasNewBank }) => ({
      ...{ id: payout.id, developerName, gross: payout.gross, amount: payout.amount },
      ...{ fee: payout.fee, refundFees: payout.refundFees },
      ...{ currency: payout.currency, status: payout.status, account: account?.status ?? 'none' },
      hasStopped,
      bank: account && isBankHeld(account) ? 'held' : hasNewBank ? 'changed' : null,
      bankChangedAt: account?.bankChangedAt?.toISOString() ?? null,
      ...{ createdAt: payout.createdAt.toISOString() },
      ...{ paidAt: payout.paidAt?.toISOString() ?? null, note: payout.note },
    }));
  };

  const siteUrlOf = async (gameId: string) => {
    const site = await db.query.gameOrigins.findFirst({
      where: and(eq(gameOrigins.gameId, gameId), isNotNull(gameOrigins.verifiedAt)),
    });
    return site?.url ?? null;
  };

  /** いま止めている中身で「動かない」と決めて返金し、開発者の取り分から引いてある分。 */
  const refundedFor = async ({
    productId,
    status,
    contentHash,
  }: typeof productChecks.$inferSelect) => {
    if (status !== 'stopped' || !contentHash) return null;
    const rows = await db
      .select({ amount: orders.amount })
      .from(itemReports)
      .innerJoin(orders, eq(orders.id, itemReports.orderId))
      .where(
        and(
          ...[eq(itemReports.productId, productId), eq(itemReports.status, 'refunded')],
          ...[eq(itemReports.contentHash, contentHash), eq(orders.refundCause, 'broken')],
        ),
      );
    const amount = rows.reduce((sum, row) => sum + row.amount, 0);
    return rows.length > 0 ? { count: rows.length, amount } : null;
  };

  /** 自動では決められなかった品。 */
  const listChecks = async (): Promise<TodoView[]> => {
    const rows = await db
      .select({ row: productChecks, product: products, gameName: games.name })
      .from(productChecks)
      .innerJoin(products, eq(products.id, productChecks.productId))
      .innerJoin(games, eq(games.id, products.gameId))
      .where(isNotNull(productChecks.reviewSince));
    return Promise.all(
      rows.map(async ({ row, product, gameName }) => {
        const now = await describe(db, product.gameId, product.id, row.hint);
        return {
          ...{ kind: 'check' as const, id: product.id, gameName, name: await nameOf(product) },
          ...{ cause: row.reviewCause ?? '', reason: row.reason, evidence: row.evidence },
          selling:
            row.status === 'passed' && !(await waitsForFiles(db, product.gameId, product.id)),
          siteUrl: await siteUrlOf(product.gameId),
          // 使えないと分かってから、まだ使えると確かめていない景品。
          prizes: namesAndCount(
            now?.product.items.filter(({ id }) => row.unproven.includes(id)) ?? [],
          ),
          servers: row.outside?.hosts ?? [],
          hasUnseenPrize: now !== null && hasUnseenPrize(row, await watchOf(db, product.id), now),
          found: isForbidden(row.reason)
            ? row.item
            : isForbidden(row.reviewCause)
              ? foundIn(row.suspects)
              : null,
          until: row.status === 'passed' ? (row.reviewBy?.toISOString() ?? null) : null,
          seen: seenOf(row, now?.promise),
          refunded: await refundedFor(row),
          at: (row.reviewSince ?? new Date()).toISOString(),
        };
      }),
    );
  };

  /** 買った人からの「使えない」のうち、人が決めるもの。返金の済んだ注文は、もう出さない。 */
  const listReports = async (): Promise<TodoView[]> => {
    const rows = await db
      .select({
        ...{ report: itemReports, order: orders, product: products },
        ...{ gameName: games.name, status: productChecks.status },
        reason: productChecks.reason,
      })
      .from(itemReports)
      .innerJoin(orders, eq(orders.id, itemReports.orderId))
      .innerJoin(products, eq(products.id, itemReports.productId))
      .innerJoin(games, eq(games.id, products.gameId))
      .leftJoin(productChecks, eq(productChecks.productId, products.id))
      .where(and(eq(itemReports.status, 'person'), isReturnable))
      .orderBy(asc(itemReports.createdAt), asc(itemReports.orderId));
    const groups = [...Map.groupBy(rows, ({ product }) => product.id).values()];
    return Promise.all(
      groups.flatMap((group) => {
        // 古い順に見せる。残りは、片付けたあとに出る。
        const all = group.slice(0, MAX_SEEN_REPORTS);
        const [first] = all;
        if (!first) return [];
        // 人数は、出し切れない分も数える。
        const symptoms = [...Map.groupBy(group, ({ report }) => report.symptom)];
        // 1つの起きたことが多くても、ほかの一言が隠れないようにする。
        const noted = symptoms
          .flatMap(([, own]) => own.filter(({ report }) => report.comment).slice(-MAX_NOTES))
          .sort((a, b) => b.report.createdAt.getTime() - a.report.createdAt.getTime());
        const { product, gameName, status, reason, report } = first;
        return (async () => ({
          ...{ kind: 'report' as const, id: product.id, gameName, name: await nameOf(product) },
          people: peopleIn(group),
          symptoms: symptoms.map(([symptom, own]) => ({ symptom, people: peopleIn(own) })),
          amount: all.reduce((sum, { order }) => sum + restOf(order), 0),
          selling:
            status === 'passed' &&
            product.active &&
            !(await waitsForFiles(db, product.gameId, product.id)),
          reason: status === 'stopped' ? reason : null,
          siteUrl: await siteUrlOf(product.gameId),
          verdict: all.map((row) => row.report.verdict).findLast(isFirm) ?? null,
          causes: [...new Set(all.flatMap(({ report: { cause } }) => cause ?? []))],
          notes: noted.map(({ report: { symptom, comment } }) => ({ symptom, comment })),
          hidden: group.filter(({ report }) => report.comment).length - noted.length,
          seen: all.map(({ report }) => report.orderId),
          later: group.length - all.length,
          at: report.createdAt.toISOString(),
        }))();
      }),
    );
  };

  /** 品は渡したが、返金が要りそうな注文。返金すると消える。 */
  const listDoubtful = async (): Promise<TodoView[]> => {
    const rows = await db
      .select({ order: orders, gameName: games.name })
      .from(orders)
      .innerJoin(players, eq(players.id, orders.playerId))
      .innerJoin(games, eq(games.id, players.gameId))
      .where(
        and(
          ...[or(eq(orders.status, 'paid'), isPartlyReturned), eq(orders.isTest, false)],
          ...[isNotNull(orders.reviewReason), isNull(orders.reviewedAt)],
          // 返金を頼んだあとは、手続きが遅れたか、承認が要るときだけ、返金のほうに出る。
          isNull(orders.refundRequestedAt),
        ),
      );
    return rows.map(({ order, gameName }) => ({
      ...{ kind: 'order' as const, id: order.id, gameName },
      ...{ reason: order.reviewReason ?? '', amount: restOf(order) },
      at: (order.paidAt ?? order.createdAt).toISOString(),
    }));
  };

  const nameOf = async ({ id, key }: typeof products.$inferSelect) =>
    (await latestVersion(db, id))?.name ?? key;

  return {
    /** 人が決めるまで進まないものを、古い順に1つの一覧にする。 */
    async listTodos(): Promise<TodoView[]> {
      const events = await db
        // 何品か買った支払いでも、知らせは1つなので、1行にする。
        .selectDistinctOn([providerEvents.provider, providerEvents.eventId], {
          event: providerEvents,
          order: orders,
        })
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
              // 申し立ては、結果が出るまで残す。重ねて届いた通知は出さない。
              and(
                eq(providerEvents.type, 'payment.disputed'),
                eq(providerEvents.status, 'applied'),
                // 一部だけに負けたあとは、まだ続いている分だけを残す。
                or(eq(orders.status, 'disputed'), and(isPartlyReturned, isUndecided)),
              ),
            ),
          ),
        )
        .orderBy(asc(providerEvents.provider), asc(providerEvents.eventId), asc(orders.id));
      // 二重の支払いは、注文に残した支払いの番号と違うので、注文の番号で探す。
      const named = events.flatMap(({ event, order }) =>
        !order && event.orderId && UUID.test(event.orderId) ? [event.orderId] : [],
      );
      const disputeIds = events.flatMap(({ event }) => event.disputeId ?? []);
      const results = await db
        .select({ disputeId: providerEvents.disputeId })
        .from(providerEvents)
        .where(
          and(
            inArray(providerEvents.disputeId, disputeIds),
            inArray(providerEvents.type, RESULT_TYPES),
          ),
        );
      const decided = new Set(results.map(({ disputeId }) => disputeId));
      const known = new Map(
        (await db.query.orders.findMany({ where: inArray(orders.id, named) })).map((order) => [
          order.id,
          order,
        ]),
      );
      const stopped = await db.query.games.findMany({ where: isNotNull(games.salesStoppedAt) });
      // 承認してあっても、待つだけでは進まない振込。
      const waiting = await listPayouts(
        or(
          inArray(payouts.status, ['draft', 'failed']),
          and(
            eq(payouts.status, 'approved'),
            inArray(payouts.note, ['amount', 'too_big', 'earlier']),
          ),
        ),
      );
      const waitsFor = await db.query.payouts.findMany({
        columns: { id: true, waitsFor: true },
        where: and(eq(payouts.status, 'approved'), eq(payouts.note, 'earlier')),
      });
      const firsts = await db.query.payouts.findMany({
        where: and(
          // 次の回までに済んだものは出さない。
          ne(payouts.status, 'paid'),
          inArray(
            payouts.id,
            waitsFor.flatMap((one) => one.waitsFor ?? []),
          ),
        ),
      });
      const firstOf = (id: string) =>
        firsts
          .filter((one) => waitsFor.find((w) => w.id === id)?.waitsFor?.includes(one.id))
          .map(({ id, amount, createdAt, status }) => ({
            ...{
              id,
              amount,
              createdAt: createdAt.toISOString(),
              isApproved: status === 'approved',
            },
          }));
      const refunds = await db
        .select({ order: orders, isDisputed: hasOpenDispute })
        .from(orders)
        .where(
          and(or(eq(orders.status, 'paid'), isPartlyReturned), isNotNull(orders.refundRequestedAt)),
        );
      const unsent = await db
        .select({ mail: mails, blockedAt: users.mailBlockedAt })
        .from(mails)
        .innerJoin(users, eq(users.id, mails.userId))
        .where(and(eq(mails.status, 'failed'), isNull(mails.reviewedAt)));
      const stuck = await stuckAlerts(db);
      const run = await db.query.payoutRuns.findFirst();
      const isLate = run && Date.now() - run.checkedAt.getTime() > LATE_RUN;
      const checks = await listChecks();
      const reports = await listReports();
      const flags = await listFlags(db, siteUrlOf);
      const holds = await listHolds(db);
      const banks = await db
        .select({
          account: payoutAccounts,
          developerName: developers.name,
          deletedAt: users.deletedAt,
        })
        .from(payoutAccounts)
        .innerJoin(developers, eq(developers.id, payoutAccounts.developerId))
        .innerJoin(users, eq(users.id, developers.userId))
        .where(inArray(payoutAccounts.bankChange, ['requested', 'held', 'reopened']));
      const todos: TodoView[] = [
        ...(stuck
          ? [
              {
                ...{ kind: 'alerts' as const, id: 'alerts', count: stuck.total },
                at: stuck.since.toISOString(),
              },
            ]
          : []),
        ...(run && isLate
          ? [{ kind: 'late_run' as const, id: 'late_run', at: run.checkedAt.toISOString() }]
          : []),
        ...checks,
        ...reports,
        ...flags,
        ...holds,
        ...(await Promise.all(
          banks.map(async ({ account, developerName, deletedAt }) => {
            const {
              name: verified,
              holder,
              account: number,
            } = await bankNames(account.developerId);
            return {
              ...{ kind: 'bank' as const, id: account.developerId, developerName },
              state:
                account.bankChange === 'held' || account.bankChange === 'reopened'
                  ? account.bankChange
                  : ('requested' as const),
              ...{ verified, asked: account.bankHolder, holder, account: number },
              hasLeft: deletedAt !== null,
              at: (account.bankChangeSince ?? account.updatedAt).toISOString(),
            };
          }),
        )),
        ...events.map(({ event, order }) => ({
          kind: event.status === 'needs_review' ? ('payment' as const) : ('dispute' as const),
          ...{ id: event.eventId, provider: event.provider, reason: event.reason ?? event.type },
          orderId: order?.id ?? known.get(event.orderId ?? '')?.id ?? null,
          // 注文と額が違うこともあるので、届いた額のほうを見せる。
          amount: event.amount ?? order?.amount ?? null,
          isDecided: event.disputeId !== null && decided.has(event.disputeId),
          respondBy: event.respondBy?.toISOString() ?? null,
          // 過ぎた期限は、結果を待つだけなので、急ぐものとしては並べない。
          until:
            event.respondBy && event.respondBy > new Date() ? event.respondBy.toISOString() : null,
          at: event.receivedAt.toISOString(),
        })),
        ...(await listDoubtful()),
        ...stopped.map((game) => ({
          ...{ kind: 'sales_stopped' as const, id: game.id, gameName: game.name },
          reason: whyStopped(game),
          at: (game.salesStoppedAt ?? game.createdAt).toISOString(),
        })),
        ...waiting.map((payout) => ({
          ...{ kind: 'payout' as const, id: payout.id, amount: payout.amount },
          developerName: payout.developerName,
          state:
            payout.status === 'approved'
              ? payout.note === 'earlier'
                ? ('earlier' as const)
                : ('stuck' as const)
              : payout.status === 'failed'
                ? payout.status
                : ('draft' as const),
          first: firstOf(payout.id),
          at: payout.createdAt,
        })),
        ...refundTodos(refunds),
        ...unsent.map(({ mail, blockedAt }) => ({
          ...{ kind: 'mail' as const, id: mail.id, letter: mail.letter.kind },
          memberId: mail.userId,
          canRetry: blockedAt === null && !isForOldAddress(mail.letter),
          at: (mail.finishedAt ?? mail.createdAt).toISOString(),
        })),
      ];
      // 期限のあるものを先に、あとは古い順に出す。
      const order = (todo: TodoView) =>
        'until' in todo && todo.until ? `0${todo.until}` : `1${todo.at}`;
      const sorted = todos.sort((a, b) => order(a).localeCompare(order(b)));
      // 同じ品の「品の確認」と「使えない」は、続けて出す。片方だけ片付けて終わらないように。
      const checked = new Set(checks.map(({ id }) => id));
      const isJoined = (todo: TodoView) => todo.kind === 'report' && checked.has(todo.id);
      return sorted
        .filter((todo) => !isJoined(todo))
        .flatMap((todo) => [
          todo,
          ...(todo.kind === 'check'
            ? sorted.filter((other) => isJoined(other) && other.id === todo.id)
            : []),
        ]);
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

    /** 印の付いた注文を、返金しなくてよいと確かめたことにする。お金も品も動かさない。 */
    async markOrderReviewed(orderId: string, by: OperatorAction): Promise<void> {
      await db.transaction(async (tx) => {
        const updated = await tx
          .update(orders)
          .set({ reviewedAt: new Date() })
          .where(
            and(
              ...[eq(orders.id, orderId), eq(orders.status, 'paid')],
              ...[isNotNull(orders.reviewReason), isNull(orders.reviewedAt)],
            ),
          )
          .returning();
        const [order] = updated;
        if (!order) throw notFound('確認待ちの注文');
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'order.reviewed', subjectId: orderId },
          detail: { cause: order.reviewReason, reason: by.reason },
        });
      });
    },

    /** 送れなかったメールを、もう一度送るか、確かめたことにする。 */
    async settleMail(
      mailId: string,
      action: 'mail.retried' | 'mail.reviewed',
      by: OperatorAction,
    ): Promise<void> {
      await db.transaction(async (tx) => {
        const updated = await tx
          .update(mails)
          .set(
            action === 'mail.retried'
              ? { status: 'waiting', attempts: 0, nextAttemptAt: new Date(), finishedAt: null }
              : { reviewedAt: new Date() },
          )
          .where(and(eq(mails.id, mailId), eq(mails.status, 'failed'), isNull(mails.reviewedAt)))
          .returning();
        const [mail] = updated;
        if (!mail) throw notFound('送れなかったメール');
        if (action === 'mail.retried') askFor('mails');
        await record(tx, {
          ...{ actor: operatorActor(by), action, subjectId: mail.userId },
          detail: { letter: mail.letter.kind, reason: by.reason },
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
        .select({
          ...{ game: games, developer: developers, account: payoutAccounts.status },
          sameBank: sql<string[]>`array(
            select d.name from developers d
            where d.id <> ${developers.id} and exists (
              select from developer_banks a join developer_banks b using (provider, fingerprint)
              where a.developer_id = ${developers.id} and b.developer_id = d.id)
            order by d.name limit 11)`,
        })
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
      return rows.map(({ game, developer, account, sameBank }) => ({
        sameBank,
        ...{ id: game.id, name: game.name, status: game.status },
        ...{ developerId: developer.id, developerName: developer.name },
        ...{ seller: account ?? 'none', monthlySalesLimit: developer.monthlySalesLimit },
        closed: developer.closedAt !== null,
        salesStoppedReason: game.salesStoppedAt ? whyStopped(game) : null,
      }));
    },

    /** 会員の番号かメールアドレスで、ちょうど合う1人だけを探す。一覧は出さない。 */
    async findMember(query: string): Promise<OperatorMemberView | null> {
      const user = await db.query.users.findFirst({
        where: UUID.test(query) ? eq(users.id, query) : eq(users.email, query.toLowerCase()),
      });
      if (!user) return null;
      const sellingGames = await db
        .select({ id: games.id, name: games.name })
        .from(games)
        .innerJoin(developers, eq(developers.id, games.developerId))
        .where(
          and(
            ...[eq(developers.userId, user.id), eq(games.status, 'active')],
            ...[isNull(games.salesStoppedAt), isNull(developers.closedAt)],
          ),
        )
        .orderBy(games.name);
      return {
        ...{
          id: user.id,
          email: user.email && mask(user.email),
          status: user.status,
          sellingGames,
        },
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

    /** 振込のプログラムが、最後に確かめたときの結果。 */
    async lastPayoutRun(): Promise<PayoutRunView | null> {
      const run = await db.query.payoutRuns.findFirst();
      return run ? { checkedAt: run.checkedAt.toISOString(), isStopped: run.isStopped } : null;
    },

    async listAllLogs(): Promise<OperatorLogView[]> {
      const rows = await db
        .select({ log: auditLogs, gameName: games.name, developerName: developers.name })
        .from(auditLogs)
        .leftJoin(games, eq(games.id, auditLogs.gameId))
        .leftJoin(developers, eq(developers.id, auditLogs.developerId))
        .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
        .limit(PAGE * 4);
      const actors = rows.map(({ log }) => parseActor(log.actor));
      const idsOf = (kind: string) => actors.filter((a) => a.kind === kind).map(({ id }) => id);
      const names = new Map(
        [
          ...(await db
            .select({ id: operators.id, name: operators.name })
            .from(operators)
            .where(inArray(operators.id, idsOf('operator')))),
          ...(await db
            .select({ id: developers.id, name: developers.name })
            .from(developers)
            .where(inArray(developers.id, idsOf('developer')))),
          ...(await db
            .select({ id: apiKeys.id, name: apiKeys.hint })
            .from(apiKeys)
            .where(inArray(apiKeys.id, idsOf('key')))),
        ].map(({ id, name }) => [id, name]),
      );
      return rows.map(({ log, gameName, developerName }) => {
        const { id, action, detail, createdAt, gameId, developerId, subjectId } = log;
        const { kind, id: actorId } = parseActor(log.actor);
        return {
          ...{ id, action, detail, gameName, developerName },
          by: { kind, name: names.get(actorId) ?? null },
          target: subjectId ?? gameId ?? developerId,
          createdAt: createdAt.toISOString(),
        };
      });
    },
  };
}

function parseActor(actor: string) {
  const [kind = '', id = ''] = actor.split(':');
  return { kind: kind as OperatorLogView['by']['kind'], id };
}

/** まだ買った人に戻っていない額。 */
const restOf = ({ amount, returnedAmount }: typeof orders.$inferSelect) =>
  amount - (returnedAmount ?? 0);

/** この申し立ての結果が、まだ届いていないか。 */
const isUndecided = sql`not exists (select 1 from provider_events r
  where r.provider = provider_events.provider and r.payment_id = provider_events.payment_id
    and r.type in ('payment.dispute_won', 'payment.dispute_lost')
    and r.dispute_id is not distinct from provider_events.dispute_id)`;

/** 運営が何かをしないと進まない返金。承認を待つ分は、まとめて1つにする。 */
function refundTodos(
  refunds: { order: typeof orders.$inferSelect; isDisputed: boolean }[],
): TodoView[] {
  const at = ({ order }: (typeof refunds)[number]) =>
    (order.refundRequestedAt ?? order.createdAt).toISOString();
  // 何品か買った支払いでは、承認は支払いごとに1つで、額もどの品にも同じ合計が書いてある。
  const waiting = [
    ...new Map(
      refunds
        .filter(({ order }) => refundState(order) === 'signature')
        .toSorted((a, b) => at(b).localeCompare(at(a)))
        .map((one) => [one.order.holdId ?? one.order.id, one]),
    ).values(),
  ];
  const oldest = waiting.map(at).sort()[0];
  return [
    ...refunds.flatMap((one) => {
      const { order, isDisputed } = one;
      const state = refundState(order, isDisputed);
      return state === 'overdue' ||
        state === 'stalled' ||
        state === 'dispute' ||
        state === 'rest' ||
        state === 'by_hand'
        ? [
            {
              ...{ kind: 'refund' as const, id: order.id, state, at: at(one) },
              amount: restOf(order),
            },
          ]
        : [];
    }),
    ...(oldest
      ? [
          {
            ...{ kind: 'refund_approval' as const, id: 'refund_approval', count: waiting.length },
            amount: waiting.reduce((sum, { order }) => sum + (order.refundWait?.amount ?? 0), 0),
            at: oldest,
          },
        ]
      : []),
  ];
}

/** 入力の % と _ を、ただの文字として探す。 */
const contains = (query: string) => `%${query.replace(/[\\%_]/g, '\\$&')}%`;

function mask(email: string): string {
  const at = email.lastIndexOf('@');
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

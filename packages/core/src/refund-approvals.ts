import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import {
  refundListText,
  REFUNDS_PER_APPROVAL,
  writeRefundStatement,
  type RefundList,
  type SignedRefunds,
  type WaitingRefundView,
} from '@game-api/contracts';
import { schema, type Database, type Transaction } from '@game-api/db';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import type { CoreContext } from './context.ts';
import { ServiceError } from './errors.ts';

const { games, orders, players, productVersions, refundApprovals } = schema;

/** 返金の一覧を承認するときに、パスキーで署名してもらう文。 */
export const refundStatementOf = (list: RefundList): string =>
  writeRefundStatement(list, createHash('sha256').update(refundListText(list)).digest('hex'));

/** 承認すれば、上限を待たずに次の回で返せるもの。 */
const isWaiting = and(
  ...[eq(orders.status, 'paid'), isNotNull(orders.refundRequestedAt)],
  ...[
    isNull(orders.refundSentAt),
    sql`${orders.refundWait} ->> 'why' in ('signature', 'next_day')`,
  ],
);

/** 上限のために待っている返金。待っているわけと額は、振込のプログラムが書いたもの。 */
export function refundApprovalService({ db }: Pick<CoreContext, 'db'>) {
  const waiting = (on: Database | Transaction) =>
    on
      .select({ order: orders, gameName: games.name, name: productVersions.name })
      .from(orders)
      .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
      .innerJoin(players, eq(players.id, orders.playerId))
      .innerJoin(games, eq(games.id, players.gameId))
      .where(isWaiting)
      .orderBy(asc(orders.refundRequestedAt), asc(orders.id));

  return {
    /** 承認を待っている返金を、古い順に、1回に承認できる数まで。 */
    async listWaitingRefunds(): Promise<WaitingRefundView[]> {
      // 何品か買った支払いでは、決済会社に頼む返金も、承認も、支払いごとに1つになる。
      const byPayment = Map.groupBy(await waiting(db), ({ order }) => order.holdId ?? order.id);
      return [...byPayment]
        .flatMap(([payment, [first, ...others]]) =>
          first?.order.refundWait && first.order.refundRequestedAt
            ? [
                {
                  ...{ order: payment, gameName: first.gameName },
                  name: [first, ...others].map(({ name }) => name).join('、'),
                  amount: first.order.refundWait.amount,
                  refunded: first.order.refundWait.refunded,
                  loss: first.order.refundWait.loss,
                  requestedAt: first.order.refundRequestedAt.toISOString(),
                },
              ]
            : [],
        )
        .slice(0, REFUNDS_PER_APPROVAL);
    },

    /**
     * 運営の承認を残す。返金は、振込のプログラムが署名を確かめてから、次の回に頼む。
     * 署名が決めた人のものかは、振込のプログラムだけが確かめられる。
     */
    async approveRefunds(by: OperatorAction, { list, ...signed }: SignedRefunds): Promise<void> {
      const changed = () =>
        new ServiceError('conflict', {
          ja: '待っている返金の内容が変わっています。画面を読み込み直し、もう一度承認してください',
          en: 'The waiting refunds have changed. Reload the page and approve them again',
        });
      if (signed.statement !== refundStatementOf(list)) throw changed();
      const ids = list.map(({ order }) => order);
      if (new Set(ids).size !== ids.length) throw changed();
      await db.transaction(async (tx) => {
        const mine = or(inArray(orders.id, ids), inArray(orders.holdId, ids));
        const found = await tx
          .select()
          .from(orders)
          .where(and(mine, isWaiting))
          .orderBy(asc(orders.id))
          .for('update');
        const waits = Map.groupBy(found, ({ id, holdId }) => holdId ?? id);
        for (const { order, refunded, amount, loss } of list) {
          const own = waits.get(order) ?? [];
          const isSame = own.every(
            ({ refundWait: wait }) =>
              wait?.amount === amount && wait.refunded === refunded && wait.loss === loss,
          );
          if (own.length === 0 || !isSame) throw changed();
        }
        await tx.insert(refundApprovals).values({ ...signed, list, operatorId: by.operatorId });
        const approved = found.map(({ id }) => id);
        await tx.update(orders).set({ refundWait: null }).where(inArray(orders.id, approved));
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'refund.approved' },
          detail: {
            ...{ count: list.length, amount: list.reduce((sum, { amount }) => sum + amount, 0) },
            reason: by.reason,
          },
        });
      });
    },
  };
}

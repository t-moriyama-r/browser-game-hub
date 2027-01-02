import { createHash } from 'node:crypto';
import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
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

/** 承認すれば、上限を待たずに次の回で返せるもの。 */
const WAITING = ['signature', 'next_day'];

/** 返金の一覧を承認するときに、パスキーで署名してもらう文。 */
export const refundStatementOf = (list: RefundList): string =>
  writeRefundStatement(list, createHash('sha256').update(refundListText(list)).digest('hex'));

/** 上限のために待っている返金。待っているわけと額は、振込のプログラムが書いたもの。 */
export function refundApprovalService({ db }: Pick<CoreContext, 'db'>) {
  const waiting = (on: Database | Transaction) =>
    on
      .select({ order: orders, gameName: games.name, name: productVersions.name })
      .from(orders)
      .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
      .innerJoin(players, eq(players.id, orders.playerId))
      .innerJoin(games, eq(games.id, players.gameId))
      .where(
        and(
          ...[eq(orders.status, 'paid'), isNotNull(orders.refundRequestedAt)],
          ...[
            isNull(orders.refundSentAt),
            sql`${orders.refundWait} ->> 'why' in ('signature', 'next_day')`,
          ],
        ),
      )
      .orderBy(asc(orders.refundRequestedAt), asc(orders.id))
      .limit(REFUNDS_PER_APPROVAL);

  return {
    /** 承認を待っている返金を、古い順に、1回に承認できる数まで。 */
    async listWaitingRefunds(): Promise<WaitingRefundView[]> {
      return (await waiting(db)).flatMap(({ order, gameName, name }) =>
        order.refundWait && order.refundRequestedAt
          ? [
              {
                ...{ order: order.id, gameName, name },
                ...{ amount: order.refundWait.amount, refunded: order.refundWait.refunded },
                loss: order.refundWait.loss,
                requestedAt: order.refundRequestedAt.toISOString(),
              },
            ]
          : [],
      );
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
        const found = await tx.select().from(orders).where(inArray(orders.id, ids)).for('update');
        const waits = new Map(
          found.map(({ id, status, refundWait }) => [id, { status, refundWait }]),
        );
        for (const { order, refunded, amount, loss } of list) {
          const { status, refundWait: wait } = waits.get(order) ?? {};
          const isSame =
            wait?.amount === amount && wait.refunded === refunded && wait.loss === loss;
          if (status !== 'paid' || !WAITING.includes(wait?.why ?? '') || !isSame) throw changed();
        }
        await tx.insert(refundApprovals).values({ ...signed, list, operatorId: by.operatorId });
        await tx.update(orders).set({ refundWait: null }).where(inArray(orders.id, ids));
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

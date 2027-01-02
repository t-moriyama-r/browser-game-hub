import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import type { PayoutNote, SignedRefunds, SignedStatement } from '@game-api/contracts';
import {
  schema,
  type Database,
  type PayoutNumbers,
  type RefundWait,
  type Transaction,
} from '@game-api/db';
import { post } from './mails.ts';
import { paymentKey } from './order-state.ts';
import { refuseRefund } from './refunds.ts';
import { returnedOf } from './shared-refunds.ts';

const {
  developers,
  itemReports,
  orders,
  payoutAccounts,
  payoutApprovals,
  payoutRuns,
  payouts,
  refundApprovals,
  users,
} = schema;

/** 注文に付いた、台帳の1行。額は、開発者の取り分が増える向きを正にする。 */
export interface LedgerRow {
  /** 決済会社に、支払いと一緒に渡した番号。1件の支払いに注文が何件か付いていれば、どの注文の行でも同じになる。 */
  order: string;
  /** 行が付いているゲームの開発者。ゲームがなければ空。 */
  developer: string;
  /** undo は、済んだはずの返金が買った人に届かず、売上に戻った分。restore は、間違いの返金を開発者に戻した分。 */
  kind: 'sale' | 'refund' | 'undo' | 'restore';
  /** 売上の行の額。手数料の行では 0。 */
  amount: number;
  /** 返金しても戻らない、決済の手数料。引く向きを正にする。 */
  fee: number;
  /** どの振込に入っているか。 */
  payoutId: string | null;
  /** その振込を作った時刻。先に作った振込から送る。 */
  payoutAt: Date | null;
}

/** 承認が済んで、まだ結果の出ていない振込。 */
export interface ApprovedPayout {
  id: string;
  developerId: string;
  attempt: number;
  amount: number;
  /** 最後の振込から引いた、振込の実費。 */
  fee: number;
  signed: SignedStatement | null;
}

/** 返金すると決めて、まだ決済会社に頼んでいない支払い。 */
export interface RefundRequest {
  /** 決済会社に、支払いと一緒に渡した番号。何品か返すと決めていれば、1つの依頼にまとめる。 */
  order: string;
  /** いちばん新しく決めた品の、決めた時刻。 */
  requestedAt: Date;
  /** この支払いで、合わせていくら返し終えた形にするか(円)。同じ依頼が2回届いても、二重には返さない。null なら全額。 */
  total: number | null;
  /** 今回頼む注文と、その額。返すのは、この合計まで。total に、会社で失敗したばかりの分が混じっていても、決めていない分は返さない。 */
  items: { order: string; amount: number }[];
  /** 人を待たずに決めた返金。動かないと確かめた品と、不正利用の警告。 */
  isAutomatic: boolean;
}

/** 振込のプログラムが見る、データベースの中身。どれも、サーバーが書き換えられる値として扱うこと。 */
export interface PayoutWork {
  payouts: ApprovedPayout[];
  /** まだ振り込んでいない注文と、これから振り込む注文の、すべての行。 */
  rows: LedgerRow[];
  refunds: RefundRequest[];
  /** 返金の一覧への承認。新しい順。 */
  refundApprovals: SignedRefunds[];
}

/** 読む承認の数。古い承認にある返金は、もう済んでいるか、承認し直してある。 */
const APPROVALS = 50;

/** 1つの時点の中身を、まとめて読む。会社に問い合わせる間は、データベースにつないだままにしない。 */
export function readPayoutWork(db: Database, provider: string): Promise<PayoutWork> {
  return db.transaction(
    async (tx) => {
      const approved = await tx
        .select({ payout: payouts, approval: payoutApprovals })
        .from(payouts)
        .leftJoin(
          payoutApprovals,
          and(
            eq(payoutApprovals.payoutId, payouts.id),
            eq(payoutApprovals.attempt, payouts.attempt),
          ),
        )
        .where(and(eq(payouts.status, 'approved'), eq(payouts.provider, provider)))
        .orderBy(payouts.createdAt, payouts.id);
      const { rows } = await tx.execute<{
        order: string;
        developer: string | null;
        kind: string;
        is_fee: boolean;
        amount: string;
        payout: string | null;
        payout_at: string | null;
      }>(sql`
        with open_payments as (
          select distinct ${paymentKey()} as id
          from ledger_entries e
          join ledger_transactions t on t.id = e.transaction_id
          join orders on orders.id = t.order_id
          left join payout_items i on i.entry_id = e.id
          left join payouts p on p.id = i.payout_id
          where e.account like 'game:%'
            and (i.entry_id is null or p.status <> 'paid')
        )
        select open_payments.id as "order", g.developer_id as developer, t.kind,
          split_part(e.account, ':', 3) = 'refund-fees' as is_fee, e.amount, i.payout_id as payout,
          p.created_at as payout_at
        from open_payments
        -- 番号が注文のものか枠のものかで分けて探す。1つの条件にまとめると、注文をすべて読んでしまう。
        join lateral (
          select id from orders where id = open_payments.id and hold_id is null
          union all
          select id from orders where hold_id = open_payments.id
        ) as mine on true
        join ledger_transactions t on t.order_id = mine.id
        join ledger_entries e on e.transaction_id = t.id and e.account like 'game:%'
        left join games g on g.id::text = split_part(e.account, ':', 2)
        left join payout_items i on i.entry_id = e.id
        left join payouts p on p.id = i.payout_id
        order by t.created_at, e.id`);
      const refunds = await tx
        .select({ order: orders, isReported: itemReports.automatic })
        .from(orders)
        .leftJoin(itemReports, eq(itemReports.orderId, orders.id))
        .where(
          and(
            ...[eq(orders.status, 'paid'), eq(orders.isTest, false), eq(orders.provider, provider)],
            ...[isNotNull(orders.refundRequestedAt), isNull(orders.refundSentAt)],
          ),
        );
      const approvals = await tx
        .select()
        .from(refundApprovals)
        .orderBy(desc(refundApprovals.createdAt))
        .limit(APPROVALS);
      return {
        payouts: approved.map(({ payout, approval }) => {
          const { id, developerId, attempt, amount, fee } = payout;
          return { id, developerId, attempt, amount, fee, signed: approval };
        }),
        rows: rows.map((row) => ({
          ...{ order: row.order, developer: row.developer ?? '', kind: kindOf(row.kind) },
          amount: row.is_fee ? 0 : 0 - Number(row.amount),
          fee: row.is_fee ? Number(row.amount) : 0,
          payoutId: row.payout,
          payoutAt: row.payout_at === null ? null : new Date(row.payout_at),
        })),
        refunds: await requestsOf(tx, refunds),
        refundApprovals: approvals,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

/** 返金すると決めた注文を、支払いごとに1つの依頼にまとめる。 */
async function requestsOf(
  tx: Transaction,
  rows: { order: typeof orders.$inferSelect; isReported: boolean | null }[],
): Promise<RefundRequest[]> {
  const holdIds = rows.flatMap(({ order }) => order.holdId ?? []);
  const members = Map.groupBy(
    await tx.select().from(orders).where(inArray(orders.holdId, holdIds)),
    ({ holdId }) => holdId,
  );
  const shared = [...members.values()].filter(({ length }) => length > 1).flat();
  const returned = await returnedOf(
    tx,
    shared.map(({ id }) => id),
  );
  return [...Map.groupBy(rows, ({ order }) => order.holdId ?? order.id)].map(([key, own]) => {
    const all = members.get(key) ?? [];
    // 頼んだあとで、済んだ知らせを待っている品も入れる。入れないと、その分を返し終えた形より少なくなる。
    const total = all.reduce((sum, { id, status, amount, refundRequestedAt }) => {
      const isAsked = status === 'paid' && refundRequestedAt !== null;
      return sum + (isAsked ? amount : (returned.get(id)?.refunded ?? 0));
    }, 0);
    return {
      order: key,
      requestedAt: new Date(
        Math.max(...own.map(({ order }) => order.refundRequestedAt?.getTime() ?? 0)),
      ),
      total: all.length > 1 ? total : null,
      items: own.map(({ order: { id, amount } }) => ({ order: id, amount })),
      isAutomatic: own.every(
        ({ order, isReported }) => isReported === true || order.refundCause === 'warning',
      ),
    };
  });
}

function kindOf(kind: string): LedgerRow['kind'] {
  if (kind === 'sale') return 'sale';
  if (kind === 'refund_failed') return 'undo';
  return kind === 'refund_restore' ? 'restore' : 'refund';
}

/** 1つの返金について、振込のプログラムがしたこと。refused は、決済会社が受け付けなかった。 */
export type RefundNews = Pick<RefundRequest, 'order' | 'requestedAt' | 'items'> &
  (
    | { type: 'refused' }
    /** 頼んだ時刻も残し、結果の知らせがどれだけ遅れているかを見る。 */
    | { type: 'sent'; at: Date }
    | { type: 'wait'; wait: RefundWait }
  );

/** 返金を頼んだ結果を書く。読んだあとで返金が済んだか、頼み直された注文には触らない。 */
export async function writeRefunds(db: Database, news: RefundNews[]): Promise<void> {
  for (const one of news)
    await db.transaction(async (tx) => {
      // 依頼を読んだあとで返すと決めた品は、次の回に頼む。
      const mine = and(
        ...[eq(orders.status, 'paid'), isNull(orders.refundSentAt)],
        inArray(
          orders.id,
          one.items.map(({ order }) => order),
        ),
        lte(orders.refundRequestedAt, one.requestedAt),
      );
      const asked = await tx
        .select()
        .from(orders)
        .where(mine)
        .orderBy(asc(orders.id))
        .for('update');
      if (one.type === 'refused') {
        for (const { id } of asked) await refuseRefund(tx, id);
        return;
      }
      const values =
        one.type === 'wait' ? { refundWait: one.wait } : { refundSentAt: one.at, refundWait: null };
      const ids = asked.map(({ id }) => id);
      await tx.update(orders).set(values).where(inArray(orders.id, ids));
    });
}

/** 1つの振込について、運営の画面に出すこと。 */
export interface PayoutNews {
  payoutId: string;
  attempt: number;
  note: PayoutNote | null;
  /** 次に承認してもらう文に載せる数。 */
  expected?: PayoutNumbers;
  /** 先に送る振込の番号。 */
  after?: string[] | undefined;
  /** もう一度承認してもらうために、失敗にする。 */
  fails?: boolean;
}

/** 動いた結果を、運営の画面のために書く。ここに書いた値は、次に動いたときの判定には使わない。 */
export async function writePayoutRun(
  db: Database,
  { checkedAt, isStopped, news }: { checkedAt: Date; isStopped: boolean; news: PayoutNews[] },
): Promise<void> {
  await db.transaction(async (tx) => {
    const run = { checkedAt, isStopped };
    await tx
      .insert(payoutRuns)
      .values({ id: 1, ...run })
      .onConflictDoUpdate({ target: payoutRuns.id, set: run });
    for (const { payoutId, attempt, note, after, expected, fails = false } of news) {
      const [payout] = await tx
        .update(payouts)
        .set({
          ...{ note, waitsFor: after ?? null },
          ...(expected ? { expected } : {}),
          ...(fails ? { status: 'failed' as const } : {}),
        })
        .where(
          and(
            ...[eq(payouts.id, payoutId), eq(payouts.attempt, attempt)],
            // 結果の知らせが先に届いていれば、触らない。
            inArray(payouts.status, ['approved']),
          ),
        )
        .returning();
      if (!payout || note !== 'bank') continue;
      // 使えないのがいまの口座なら、本人に替えてもらう。退会した人には送らない。
      const [current] = await tx
        .select({ userId: developers.userId })
        .from(payoutAccounts)
        .innerJoin(developers, eq(developers.id, payoutAccounts.developerId))
        .innerJoin(users, eq(users.id, developers.userId))
        .where(
          and(
            eq(payoutAccounts.developerId, payout.developerId),
            sql`${payoutAccounts.bankId} is not distinct from ${payout.bankId}`,
            sql`${users.deletedAt} is null`,
          ),
        );
      if (!current) continue;
      const { amount, gross, fee, refundFees } = payout;
      const letter = { kind: 'payout_failed', amount, gross, fee, refundFees } as const;
      await post(tx, current.userId, letter, `payout_failed:${payoutId}:${attempt}`);
    }
  });
}

import { and, countDistinct, eq, isNull, lt, sql, type SQL } from 'drizzle-orm';
import { schema, type Transaction } from '@game-api/db';
import type { CoreContext } from './context.ts';

/** 台帳と、注文か振込の控えが合わないもの。 */
export interface LedgerGap {
  kind: 'order' | 'payout';
  id: string;
}

const { orders, payoutApprovals, payoutRuns, payouts } = schema;

/** 振込のプログラムは1日に1回動く。これより長く動いていなければ、止まっているとみなす。 */
const IDLE = 2 * 24 * 60 * 60_000;
/** 知らせに書く、種類ごとの番号の数。残りは件数だけを書く。 */
const MAX_IDS = 5;

/** 1つの取引の合計は、必ず 0 になる。行のない取引は、書きかけか、消されたもの。 */
const unbalanced = sql`
  select case when t.order_id is null then 'payout' else 'order' end as kind,
    coalesce(t.order_id, t.payout_id) as id
  from ledger_transactions t
  left join ledger_entries e on e.transaction_id = t.id
  group by t.id
  having count(e.id) = 0 or sum(e.amount) <> 0`;

/**
 * 注文ごとに、あるはずの額と、台帳の額を、口座ごとに引き算する。どれかが 0 にならなければ食い違い。
 * ほかの人や、ほかの会社の口座に入ったものは、あるはずのない口座として残る。
 */
const wrongOrders = sql`
  with o as (
    select orders.*, players.game_id,
      -- ほかの方法で返したときは、決済会社から受け取ったお金が残っている。
      -- 一部だけの申し立てに負けた注文では、引いた残りが売上のままになる。
      case when status in ('paid', 'disputed') then amount
        when status = 'refunded' then amount - coalesce(returned_amount, amount) else 0 end as sold,
      -- 間違いだったと認めた返金では、開発者の分を戻し、サービスの損にしてある。
      status = 'refunded' and refund_cause is not distinct from 'mistake' as is_restored,
      -- 動かなかった品の返金では、手数料を開発者が持つ。率は変わるので、注文の額までに収まるかだけを見る。
      status = 'refunded' and refund_cause is not distinct from 'broken' as has_fee
    from orders
    join players on players.id = orders.player_id
  ), expected as (
    select id, 'provider:' || provider as account,
      case when refund_method is null then sold else amount end as amount from o where not is_test
    union all
    select id, 'service:other-refunds', -amount from o where refund_method is not null
    union all
    select id, 'game:' || game_id || ':unallocated',
      -case when is_restored then amount else sold end from o where not is_test
    union all
    select id, 'service:mistakes', amount - sold from o where not is_test and is_restored
    union all
    select id, 'count:sale', 1 from o where not is_test and paid_at is not null
  ), actual as (
    select t.order_id as id, e.account, e.amount
    from ledger_transactions t
    join ledger_entries e on e.transaction_id = t.id
    join o on o.id = t.order_id
    where not (o.has_fee and e.account in ('service:refund-fees', 'game:' || o.game_id || ':refund-fees'))
    union all
    select order_id, 'count:sale', 1 from ledger_transactions where kind = 'sale'
  )
  select distinct 'order' as kind, id from (
    select id, account, amount from expected
    union all
    select id, account, -amount from actual
    union all
    select o.id, 'fee', 1 from o
      join ledger_transactions t on t.order_id = o.id
      join ledger_entries e on e.transaction_id = t.id
      where o.has_fee and e.account = 'game:' || o.game_id || ':refund-fees'
      group by o.id, o.amount
      having sum(e.amount) not between 0 and o.amount
  ) d
  group by id, account
  having sum(amount) <> 0`;

/** 振込ごとに、中に入れた売上から決まる額と、控えの額と、台帳の額を、口座ごとに引き算する。 */
const wrongPayouts = sql`
  with items as (
    select i.payout_id as id, e.account, e.amount, g.developer_id,
      e.account = 'game:' || g.id || ':refund-fees' as is_fee
    from payout_items i
    join ledger_entries e on e.id = i.entry_id
    -- 番号の等号がないと、行とゲームの総当たりになる。
    left join games g on g.id::text = split_part(e.account, ':', 2)
      and e.account in ('game:' || g.id || ':unallocated', 'game:' || g.id || ':refund-fees')
  ), expected as (
    select id, 'settlement' as kind, account, -amount as amount from items
    union all
    select id, 'settlement', 'developer:' || developer_id || ':payable', -amount from payouts
    union all
    select id, 'settlement', 'service:revenue', amount + fee + refund_fees - gross from payouts
    union all
    select id, 'settlement', 'service:payout-fees', -fee from payouts
    union all
    select id, 'payout', 'developer:' || developer_id || ':payable', amount from payouts
      where status = 'paid'
    union all
    select id, 'payout', 'payout-provider:' || provider, -amount from payouts
      where status = 'paid'
    union all
    select id, 'total', 'gross', gross from payouts
    union all
    select id, 'total', 'refund_fees', refund_fees from payouts
  ), actual (id, kind, account, amount) as (
    -- 戻された振込は、振り込んだ分と打ち消し合う。
    select t.payout_id as id, case t.kind when 'payout_returned' then 'payout' else t.kind end,
      e.account, e.amount
    from ledger_transactions t
    join ledger_entries e on e.transaction_id = t.id
    where t.payout_id is not null
    union all
    select id, 'total', case when is_fee then 'refund_fees' else 'gross' end,
      case when is_fee then amount else -amount end
    from items
  )
  select distinct 'payout' as kind, id from (
    select id, kind, account, amount from expected
    union all
    select id, kind, account, -amount from actual
    union all
    -- ほかの開発者の売上が入っている。
    select items.id, 'owner', '', 1 from items
      join payouts on payouts.id = items.id
      where items.developer_id is distinct from payouts.developer_id
  ) d
  group by id, kind, account
  having sum(amount) <> 0`;

export function ledgerAuditService({ db, onOperatorAlert }: CoreContext) {
  const find = async (tx: Transaction, query: SQL) =>
    (await tx.execute<{ kind: LedgerGap['kind']; id: string }>(query)).rows;

  /** 振込のプログラムは別に動くので、止まっていることに、こちらからも気づけるようにする。 */
  async function noticeIdlePayouts(): Promise<void> {
    const since = new Date(Date.now() - IDLE);
    const [run] = await db.select().from(payoutRuns);
    if (run && run.checkedAt >= since) return;
    const refunds = await db.$count(
      orders,
      and(
        ...[eq(orders.status, 'paid'), eq(orders.isTest, false), isNull(orders.refundSentAt)],
        lt(orders.refundRequestedAt, since),
      ),
    );
    const [approved] = await db
      .select({ count: countDistinct(payouts.id) })
      .from(payouts)
      .innerJoin(payoutApprovals, eq(payoutApprovals.payoutId, payouts.id))
      .where(and(eq(payouts.status, 'approved'), lt(payoutApprovals.createdAt, since)));
    const count = approved?.count ?? 0;
    if (refunds + count === 0) return;
    const checkedAt = run?.checkedAt.toISOString() ?? null;
    await onOperatorAlert({ kind: 'payouts_idle', refunds, payouts: count, checkedAt });
  }

  return {
    /**
     * 台帳と、注文と振込の控えを突き合わせ、合わなければ運営に知らせる。1日1回動かす。
     * 見つけるだけで、何も直さない。直し方は、わけによって違うので、人が決める。
     */
    async auditLedger(): Promise<LedgerGap[]> {
      // 3つの確認を、同じ時点の中身で行う。
      const found = await db.transaction(
        async (tx) => [
          ...(await find(tx, unbalanced)),
          ...(await find(tx, wrongOrders)),
          ...(await find(tx, wrongPayouts)),
        ],
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
      );
      const idsOf = (kind: LedgerGap['kind']) =>
        [...new Set(found.filter((gap) => gap.kind === kind).map(({ id }) => id))].sort();
      const [wrong, unpaid] = [idsOf('order'), idsOf('payout')];
      if (wrong.length + unpaid.length > 0) {
        const brief = (ids: string[]) => ({ count: ids.length, ids: ids.slice(0, MAX_IDS) });
        await onOperatorAlert({
          ...{ kind: 'ledger_mismatch', orders: brief(wrong), payouts: brief(unpaid) },
        });
      }
      await noticeIdlePayouts();
      return [
        ...wrong.map((id) => ({ kind: 'order' as const, id })),
        ...unpaid.map((id) => ({ kind: 'payout' as const, id })),
      ];
    },
  };
}

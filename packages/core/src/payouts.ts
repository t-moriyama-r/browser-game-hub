import {
  and,
  asc,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  like,
  lt,
  min,
  ne,
  notExists,
  or,
  sql,
} from 'drizzle-orm';
import {
  writeStatement,
  type PayoutStatement,
  type PayoutView,
  type SignedStatement,
} from '@game-api/contracts';
import {
  schema,
  type Database,
  type OperatorAlert,
  type PayoutNumbers,
  type Transaction,
} from '@game-api/db';
import type { PayoutEvent, PayoutProvider } from '@game-api/payments';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import { monthStart } from './calendar.ts';
import type { CoreContext, PayoutRules } from './context.ts';
import { ServiceError, notFound, one } from './errors.ts';
import { hasOpenHolds, isHeld } from './holds.ts';
import { accounts, postEntries } from './ledger.ts';
import { post } from './mails.ts';
import { canWait, hasOpenDispute, isPartlyReturned, paymentKey } from './order-state.ts';
import { requestKey } from './payout-statement.ts';
import {
  closingPayout,
  developerShare,
  termsFor,
  unpaidShare,
  unsettledEntries,
} from './settlement.ts';
import { isBankHeld, refreshAccount } from './banks.ts';

const {
  developers,
  games,
  itemReports,
  ledgerEntries,
  ledgerTransactions,
  orders,
  payoutAccounts,
  payoutApprovals,
  payoutItems,
  payouts,
  providerEvents,
  users,
} = schema;

export type Payout = typeof payouts.$inferSelect;

/**
 * 開発者への精算と、運営の承認。送るのは、ここではなく振込のプログラム。
 * 金額は台帳の行から出し、どの行がどの振込に入ったかを残す。1つの行は1回しか振り込まれない。
 */
export function payoutService(
  context: CoreContext,
  { holdSales }: { holdSales: (options: { all: boolean }) => Promise<number> },
  {
    postAlert,
    alsoTell,
  }: {
    postAlert: (alert: OperatorAlert, tx: Transaction) => Promise<void>;
    alsoTell: (alert: OperatorAlert) => Promise<void>;
  },
) {
  const { db, payoutProviders, payoutRules } = context;

  /**
   * 1人分の精算。保留、申し立て、「使えない」の確認、返金の途中の注文は待ち、返金は元の売上と一緒に差し引く。
   * 取り分が最低入金額に届かなければ何も残さないので、次の精算に自然に繰り越される。
   * 販売をやめた人には、待っている注文がなくなったところで、届かなくても残りを振り込む。
   */
  async function settle(
    tx: Transaction,
    { developerId, country }: { developerId: string; country: string },
    until: Date,
  ): Promise<Payout | null> {
    const [developer] = await tx
      .select()
      .from(developers)
      .where(eq(developers.id, developerId))
      .for('no key update');
    const rows = await unsettledEntries(
      ...([tx, developerId, lt(orders.paidAt, until), ne(orders.status, 'disputed')] as const),
      ...isSettled(tx),
    );
    const { gross, refundFees, unpaid: share } = unpaidShare(payoutRules, rows);
    const terms = termsFor(payoutRules, country);
    if (share < terms.minimum) {
      if (!developer?.closedAt) return null;
      const all = await unsettledEntries(tx, developerId);
      if (all.length > rows.length) return null;
    }
    const { amount, fee } = closingPayout(terms, share);
    if (amount === 0) return null;

    const payout = one(
      await tx
        .insert(payouts)
        .values({ developerId, gross, amount, fee, refundFees, currency: 'JPY' })
        .returning(),
    );
    await tx
      .insert(payoutItems)
      .values(rows.map(({ id }) => ({ entryId: id, payoutId: payout.id })));
    const accountOf = ({ gameId, isFee }: (typeof rows)[number]) =>
      isFee ? accounts.gameRefundFees(gameId) : accounts.game(gameId);
    const byAccount = Map.groupBy(rows, accountOf);
    await postEntries(
      tx,
      { kind: 'settlement', payoutId: payout.id },
      new Map([
        ...[...byAccount].map(
          ([account, own]) => [account, -own.reduce((sum, r) => sum + r.amount, 0)] as const,
        ),
        [accounts.developer(developerId), -amount],
        [accounts.revenue, share + refundFees - gross],
        [accounts.payoutFees, -fee],
      ]),
    );
    return payout;
  }

  /**
   * 承認の前に、口座が替わっていないかを会社に聞く。替わっていれば、見てもらうまで承認させない。
   * 返すのは、確かめた送り先。
   */
  async function checkBank(
    developerId: string,
    shown: string | null,
  ): Promise<{
    provider: string;
    to: Pick<PayoutStatement, 'account' | 'bankId' | 'holder' | 'last4'>;
  }> {
    const [account] = await db
      .select({
        ...{ name: payoutAccounts.provider, reference: payoutAccounts.reference },
        leftAt: users.deletedAt,
      })
      .from(payoutAccounts)
      .innerJoin(developers, eq(developers.id, payoutAccounts.developerId))
      .innerJoin(users, eq(users.id, developers.userId))
      .where(eq(payoutAccounts.developerId, developerId));
    if (!account) throw notReady();
    const { name, reference } = account;
    const provider = findProvider(payoutProviders, name);
    const found = await refreshAccount(context, provider, reference, 'system');
    const latest = await db.query.payoutAccounts.findFirst({
      where: eq(payoutAccounts.reference, reference),
    });
    if (found?.hasNewBank || shown !== (latest?.bankChangedAt?.toISOString() ?? null)) {
      throw new ServiceError('conflict', {
        ja: '振込先が変わっています。画面を読み込み直し、確認してから承認してください',
        en: 'The bank account has changed. Reload the page and check it before approving',
      });
    }
    if (latest && isBankHeld(latest)) throw unconfirmedBank();
    if (latest?.status !== 'ready') throw notReady();
    // 行き先を決めずに送ると、そのあとで入った口座へ届くことがある。
    if (found?.bank && found.bank.id === latest.bankId) {
      const { id: bankId, holder, last4 } = found.bank;
      return { provider: name, to: { account: reference, bankId, holder: holder ?? '', last4 } };
    }
    throw new ServiceError(
      'conflict',
      account.leftAt
        ? {
            ja: '振込先の口座が登録されていません。退会した人なので、口座の登録は依頼できません',
            en: 'There is no bank account to pay out to, and the developer has left, so none can be added',
          }
        : {
            ja: '振込先の口座が登録されていません。開発者が登録してから承認してください',
            en: 'There is no bank account to pay out to. Ask the developer to add one first',
          },
    );
  }

  /** 運営に承認してもらう文を作る。まだ何も残さない。 */
  async function writePayout(
    payoutId: string,
    shown: string | null,
  ): Promise<{ provider: string; statement: PayoutStatement }> {
    const payout = await db.query.payouts.findFirst({ where: eq(payouts.id, payoutId) });
    if (!payout) throw notFound('振込');
    requireWaiting(payout);
    const { developerId, amount } = payout;
    const { provider, to } = await checkBank(developerId, shown);
    // やり直しの途中で会社を替えると、二重に送ってしまう。
    if (payout.provider && payout.provider !== provider) {
      throw new ServiceError('conflict', {
        ja: '前に依頼した会社と、現在の振込先の会社が違います',
        en: 'The payout company differs from the one used before',
      });
    }
    // 前に振込のプログラムが数え直していれば、その数を見てもらう。
    const numbers = payout.expected ?? (await numbersOf(db, payoutRules, payout));
    const about = { payoutId, attempt: payout.attempt + 1, developerId, amount };
    return { provider, statement: { ...about, ...numbers, ...to } };
  }

  async function lockPayout(tx: Transaction, payoutId: string): Promise<Payout> {
    const [payout] = await tx.select().from(payouts).where(eq(payouts.id, payoutId)).for('update');
    if (!payout) throw notFound('振込');
    return payout;
  }

  /** 開発者の行を押さえて、いまの上限を読む。運営が手で決めた額は、自動では動かさないので null。 */
  async function lockSalesLimit(tx: Transaction, developerId: string) {
    const [developer] = await tx
      .select()
      .from(developers)
      .where(eq(developers.id, developerId))
      .for('no key update');
    if (!developer || developer.isSalesLimitByHand) return null;
    const { monthlySalesLimit: limit, closedAt } = developer;
    return limit === null ? null : { limit, closedAt };
  }

  async function changeSalesLimit(
    tx: Transaction,
    { id: payoutId, developerId }: Payout,
    { before, limit, reason }: { before: number; limit: number; reason: string },
  ): Promise<void> {
    await tx
      .update(developers)
      .set({ monthlySalesLimit: limit })
      .where(eq(developers.id, developerId));
    await tx
      .update(payouts)
      .set({ raisedLimitFrom: limit > before ? before : null })
      .where(eq(payouts.id, payoutId));
    await record(tx, {
      ...{ actor: 'system', action: 'developer.sales_limit_changed', developerId },
      detail: { limit, before, payoutId, reason },
    });
  }

  /**
   * 最低入金額に届いた振込が問題なく終わるたびに、月の上限を1段ずつ上げる。最後の段の先は、運営が決める。
   * 販売をやめた人への少ない振込では上げない。わずかに売ってやめ、再開することを繰り返せてしまう。
   * 止めたゲームか、申し立てか、振込の保留が残っているときと、売上の月からあとに申し立てか警告が届いていたときも上げない。
   */
  async function raiseSalesLimit(tx: Transaction, payout: Payout): Promise<void> {
    const { developerId } = payout;
    const now = await lockSalesLimit(tx, developerId);
    if (!now || now.closedAt) return;
    const next = context.sellerRules.monthlySalesSteps.find((step) => step > now.limit);
    if (next === undefined) return;
    const account = await tx.query.payoutAccounts.findFirst({
      where: eq(payoutAccounts.developerId, developerId),
    });
    if (!account || payout.amount < termsFor(payoutRules, account.country).minimum) return;
    const stopped = await tx.$count(
      games,
      and(eq(games.developerId, developerId), isNotNull(games.salesStoppedAt)),
    );
    if (stopped > 0 || (await hasOpenHolds(tx, developerId))) return;
    if (await hasReports(tx, payout)) return;
    await changeSalesLimit(tx, payout, {
      ...{ before: now.limit, limit: next },
      reason: '最低入金額に届いた振込が、問題なく終わった',
    });
  }

  /**
   * 結果の出ていない申し立てがあるか、この振込でいちばん古い売上の月からあとに、申し立てか不正利用の警告が1件でも届いたか。
   * 申し立ては遅れて届くので、どの月の売上への分かは問わない。勝った申し立ても数える。
   */
  async function hasReports(
    tx: Transaction,
    { id: payoutId, developerId }: Payout,
  ): Promise<boolean> {
    const [sold] = await tx
      .select({ first: min(orders.paidAt) })
      .from(payoutItems)
      .innerJoin(ledgerEntries, eq(ledgerEntries.id, payoutItems.entryId))
      .innerJoin(ledgerTransactions, eq(ledgerTransactions.id, ledgerEntries.transactionId))
      .innerJoin(orders, eq(orders.id, ledgerTransactions.orderId))
      .where(and(eq(payoutItems.payoutId, payoutId), eq(ledgerTransactions.kind, 'sale')));
    if (!sold?.first) return true;
    const reported = await tx.$count(
      orders,
      and(
        inArray(
          orders.playerId,
          tx
            .select({ id: schema.players.id })
            .from(schema.players)
            .innerJoin(games, eq(games.id, schema.players.gameId))
            .where(eq(games.developerId, developerId)),
        ),
        or(
          eq(orders.status, 'disputed'),
          exists(
            tx
              .select({ id: providerEvents.eventId })
              .from(providerEvents)
              .where(
                and(
                  eq(providerEvents.provider, orders.provider),
                  eq(providerEvents.paymentId, orders.paymentId),
                  inArray(providerEvents.type, [
                    ...(['payment.disputed', 'payment.fraud_warning'] as const),
                    // 申し立ての知らせが抜けて、結果だけが届くこともある。
                    ...(['payment.dispute_won', 'payment.dispute_lost'] as const),
                  ]),
                  gte(providerEvents.receivedAt, monthStart(sold.first)),
                ),
              ),
          ),
        ),
      ),
    );
    return reported > 0;
  }

  /** 銀行から戻された振込で上げた分だけ、上限を1段下げる。上げていないか、もう下げていれば触らない。 */
  async function lowerSalesLimit(tx: Transaction, payout: Payout): Promise<void> {
    const now = await lockSalesLimit(tx, payout.developerId);
    const { raisedLimitFrom } = payout;
    if (!now || raisedLimitFrom === null) return;
    // 段の設定を変えて、下の段がなくなっていれば、上げる前の額に戻す。
    const lower =
      context.sellerRules.monthlySalesSteps.findLast((step) => step < now.limit) ?? raisedLimitFrom;
    if (lower >= now.limit) return;
    await changeSalesLimit(tx, payout, {
      ...{ before: now.limit, limit: lower },
      reason: '上限を上げるきっかけになった振込が、銀行から戻された',
    });
  }

  async function applyResult(
    tx: Transaction,
    provider: string,
    event: Exclude<PayoutEvent, { type: 'account.updated' }>,
  ): Promise<{ isNew: boolean; alert?: OperatorAlert }> {
    const payout = await lockPayout(tx, event.payoutId);
    // 銀行が受け取ったあとで、口座が閉じているなどのわけで、戻ってくることがある。
    const isReturned = payout.status === 'paid' && event.type === 'payout.failed';
    // 同じ通知が2回届いても、1回だけ数える。
    if ((payout.status !== 'approved' && !isReturned) || payout.provider !== provider) {
      return { isNew: false };
    }
    // 「戻された」が「済んだ」より先に片付いたら、ふつうの失敗として扱う。あとから来る「済んだ」は数えない。
    // お金は動かしていないので台帳は合い、「要対応」にも失敗として出る。
    // 頼み直したあとに、前の依頼の結果がまた届いても、いまの依頼の結果にはしない。
    if (event.key !== requestKey(payout)) return { isNew: false };
    const { id: payoutId, developerId, amount, gross, fee, refundFees, attempt } = payout;
    /** 開発者に払う分を、振込の会社に預けたお金から出す。戻されたら、逆に動かす。 */
    const move = (kind: 'payout' | 'payout_returned', sent: number) =>
      postEntries(
        tx,
        { kind, payoutId, attempt },
        new Map([
          [accounts.developer(developerId), sent],
          [accounts.payoutProvider(provider), -sent],
        ]),
      );
    const notify = async (kind: 'payout_paid' | 'payout_failed' | 'payout_returned') => {
      const developer = one(
        await tx.select().from(developers).where(eq(developers.id, developerId)),
      );
      // やり直しのたびに、結果を1通ずつ知らせる。
      await post(
        tx,
        developer.userId,
        { kind, amount, gross, fee, refundFees },
        `${kind}:${payoutId}:${attempt}`,
      );
    };
    if (event.type === 'payout.failed') {
      await tx
        .update(payouts)
        .set({ status: 'failed', paidAt: null })
        .where(eq(payouts.id, payoutId));
      if (isReturned) {
        await move('payout_returned', -amount);
        await lowerSalesLimit(tx, payout);
      }
      await notify(isReturned ? 'payout_returned' : 'payout_failed');
      if (!isReturned) return { isNew: true };
      // 台帳と一緒に書くので、戻したのに知らせが残らない、ということがない。
      const alert: OperatorAlert = { kind: 'payout_returned', payoutId, developerId, amount };
      await postAlert(alert, tx);
      return { isNew: true, alert };
    }
    await tx
      .update(payouts)
      .set({ status: 'paid', paidAt: new Date() })
      .where(eq(payouts.id, payoutId));
    await move('payout', amount);
    await raiseSalesLimit(tx, payout);
    await notify('payout_paid');
    return { isNew: true };
  }

  return {
    /**
     * 振り込む額を決める。月末に1回動かし、前の月までに売れた分を対象にする。
     * 売上の翌月末まで待つのは、申し立てと返金が先に届くようにするため。何度動かしても、二重にはならない。
     */
    async settlePayouts(now = new Date()): Promise<Payout[]> {
      const until = payoutPeriod(now);
      const ready = await db
        .select({ developerId: payoutAccounts.developerId, country: payoutAccounts.country })
        .from(payoutAccounts)
        .where(eq(payoutAccounts.status, 'ready'))
        .orderBy(asc(payoutAccounts.developerId));
      // 止め忘れた分を、振込に入れないようにする。
      await holdSales({ all: true });
      const created: Payout[] = [];
      for (const account of ready) {
        // 1人の分でつまずいても、ほかの人への振込は止めない。
        try {
          const payout = await db.transaction((tx) => settle(tx, account, until));
          if (payout) created.push(payout);
        } catch (error) {
          const { developerId } = account;
          await context.onOperatorAlert({
            ...{ kind: 'settlement_failed', developerId },
            reason: causeOf(error),
          });
        }
      }
      return created;
    },

    /** 運営が署名する文。shown は、画面で見せた、口座が替わった時刻。 */
    preparePayout: async (
      payoutId: string,
      shown: { bankChangedAt: string | null },
    ): Promise<string> =>
      writeStatement((await writePayout(payoutId, shown.bankChangedAt)).statement),

    /**
     * 運営の承認を残す。ここでは送らず、振込のプログラムが確かめてから送る。失敗した振込も、もう一度承認してもらう。
     * 署名が決めた人のものかは、振込のプログラムだけが確かめられる。
     */
    async approvePayout(
      payoutId: string,
      by: OperatorAction,
      shown: { bankChangedAt: string | null },
      signed: SignedStatement,
    ): Promise<void> {
      // 署名してもらう間に、金額や口座が変わっていないか。
      const { provider, statement } = await writePayout(payoutId, shown.bankChangedAt);
      if (signed.statement !== writeStatement(statement)) throw changed();
      const { attempt, developerId, amount, account, bankId } = statement;
      await db.transaction(async (tx) => {
        const payout = await lockPayout(tx, payoutId);
        requireWaiting(payout);
        if (payout.attempt + 1 !== attempt) throw changed();
        const action = payout.status === 'draft' ? 'payout.approved' : 'payout.retried';
        await record(tx, {
          ...{ actor: operatorActor(by), action, developerId, subjectId: payoutId },
          detail: { amount, attempt, reason: by.reason },
        });
        await tx
          .insert(payoutApprovals)
          .values({ ...signed, payoutId, attempt, operatorId: by.operatorId });
        await tx
          .update(payouts)
          .set({ status: 'approved', attempt, provider, reference: account, bankId, note: null })
          .where(eq(payouts.id, payoutId));
      });
    },

    async listPayouts(developerId: string): Promise<PayoutView[]> {
      const rows = await db.query.payouts.findMany({
        where: eq(payouts.developerId, developerId),
        orderBy: desc(payouts.createdAt),
      });
      return rows.map(({ createdAt, paidAt, ...payout }) => {
        const { id, gross, amount, fee, refundFees, currency, status } = payout;
        return {
          ...{ id, gross, amount, fee, refundFees, currency, status },
          ...{ createdAt: createdAt.toISOString(), paidAt: paidAt?.toISOString() ?? null },
        };
      });
    },

    /** 振込の会社からの通知を1つ片付ける。署名は確かめてあるものを渡す。false なら、もう済んでいる。 */
    async applyPayoutEvent(this: void, name: string, event: PayoutEvent): Promise<boolean> {
      if (event.type !== 'account.updated') {
        const { isNew, alert } = await db.transaction((tx) => applyResult(tx, name, event));
        if (alert) await alsoTell(alert);
        return isNew;
      }
      const provider = findProvider(payoutProviders, name);
      return (await refreshAccount(context, provider, event.reference, 'system')) !== null;
    },
  };
}

/**
 * 精算の区切り。これより前に売れた分を、振込の対象にする。
 * 月の最後の日に1つ進み、次の月の最後の日の前まで変わらない。月末に動かせなくても、次の日に動かせば同じ分になる。
 */
export function payoutPeriod(now = new Date()): Date {
  const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  return monthStart(tomorrow, -1);
}

/** つまずいたわけ。文には値が入っていることがあるので、決まりの名前か、エラーの種類だけにする。 */
function causeOf(error: unknown): string {
  const { cause } = error as { cause?: { constraint?: unknown; code?: unknown } };
  const name = cause?.constraint ?? cause?.code;
  return typeof name === 'string' ? name : error instanceof Error ? error.name : 'unknown';
}

const unconfirmedBank = () =>
  new ServiceError('conflict', {
    ja: '振込先が本人のものか、まだ確認していません。「要対応」で決めてから承認してください',
    en: 'The bank account has not been confirmed yet. Decide it in the to-do list first',
  });

const notReady = () =>
  new ServiceError('conflict', {
    ja: '振込先の確認が済んでいない開発者には振り込めません',
    en: 'Payouts cannot be sent to a developer whose bank account is not confirmed',
  });

const changed = () =>
  new ServiceError('conflict', {
    ja: '振込の内容が変わっています。画面を読み込み直し、もう一度承認してください',
    en: 'The payout has changed. Reload the page and approve it again',
  });

/** 承認を待っている振込か。 */
function requireWaiting({ status }: Payout): void {
  if (status === 'paid')
    throw new ServiceError('conflict', {
      ja: 'すでに振り込んでいます',
      en: 'This has already been paid out',
    });
  if (status === 'approved')
    throw new ServiceError('conflict', {
      ja: 'すでに承認されています。結果を待ってください',
      en: 'This has already been approved. Please wait for the result',
    });
}

/**
 * この開発者にもう振り込んだか、これから振り込む売上のうち、あとから返金されて、まだ引いていない分の取り分。
 * 会社の記録ではなく台帳から数えるので、少しずれることがある。大きくずれれば、もう一度承認してもらうことになる。
 */
async function shortageOf(
  db: Database,
  rules: PayoutRules,
  { id, developerId }: Payout,
): Promise<number> {
  const { rows } = await db.execute<{ gap: string }>(sql`
    select coalesce(sum(gap), 0) as gap from (
      select greatest(0,
        - coalesce(sum(e.amount) filter (where t.kind <> 'refund_restore'
            and (p.id = ${id} or p.status in ('approved', 'paid'))), 0)
        + case when bool_or(o.status = 'disputed') then 0
            else coalesce(sum(e.amount) filter (where t.kind <> 'refund_restore'), 0) end
      ) as gap
      from games g
      join ledger_entries e on e.account = 'game:' || g.id || ':unallocated'
      join ledger_transactions t on t.id = e.transaction_id
      join orders o on o.id = t.order_id
      left join payout_items i on i.entry_id = e.id
      left join payouts p on p.id = i.payout_id
      where g.developer_id = ${developerId}
      group by ${paymentKey(sql`o`)}
    ) as gaps`);
  return 0 - developerShare(rules, 0 - Number(rows[0]?.gap ?? 0));
}

/** 承認の文に載せる数を、台帳から数える。振込のプログラムの数え方と違えば、もう一度承認してもらうことになる。 */
async function numbersOf(db: Database, rules: PayoutRules, payout: Payout): Promise<PayoutNumbers> {
  const { id, developerId } = payout;
  const [last] = await db
    .select({ amount: payouts.amount })
    .from(payoutApprovals)
    .innerJoin(payouts, eq(payouts.id, payoutApprovals.payoutId))
    .where(
      and(
        ...[eq(payouts.developerId, developerId), ne(payouts.id, id)],
        inArray(payouts.status, ['approved', 'paid']),
      ),
    )
    .orderBy(desc(payoutApprovals.createdAt))
    .limit(1);
  const rows = await db
    .select({
      total: sql`-sum(${ledgerEntries.amount})`.mapWith(Number),
      restored:
        sql`coalesce(-sum(${ledgerEntries.amount}) filter (where ${ledgerTransactions.kind} = 'refund_restore'), 0)`.mapWith(
          Number,
        ),
    })
    .from(payoutItems)
    .innerJoin(ledgerEntries, eq(ledgerEntries.id, payoutItems.entryId))
    .innerJoin(ledgerTransactions, eq(ledgerTransactions.id, ledgerEntries.transactionId))
    .innerJoin(orders, eq(orders.id, ledgerTransactions.orderId))
    .where(and(eq(payoutItems.payoutId, id), like(ledgerEntries.account, 'game:%:unallocated')))
    .groupBy(paymentKey());
  return {
    previous: last?.amount ?? 0,
    orders: rows.filter(({ total }) => total > 0).length,
    restored: rows.reduce((sum, { restored }) => sum + restored, 0),
    restoredOrders: rows.filter(({ restored }) => restored > 0).length,
    shortage: await shortageOf(db, rules, payout),
  };
}

function findProvider(providers: PayoutProvider[], name: string): PayoutProvider {
  const provider = providers.find((p) => p.name === name);
  if (!provider) throw new Error(`payout provider ${name} is not configured`);
  return provider;
}

/** 「使えない」を確かめている間、返金を頼んだあと、返金に失敗したあとは、決まるまで振り込まない。振り込んだあとでは、差し引けない。 */
const isSettled = (tx: Transaction) => [
  sql`not ${isHeld}`,
  sql`not (${canWait} and ${orders.refundRequestedAt} is not null)`,
  // 一部だけに負けたあとも、別の申し立ての結果が出るまでは、残りを振り込まない。
  sql`not (${canWait} and ${isPartlyReturned} and ${hasOpenDispute})`,
  sql`not (${canWait} and ${orders.reviewReason} is not distinct from 'refund_failed' and ${orders.reviewedAt} is null)`,
  notExists(
    tx
      .select({ id: itemReports.orderId })
      .from(itemReports)
      .where(
        and(
          ...[eq(itemReports.orderId, orders.id), canWait],
          inArray(itemReports.status, ['checking', 'person', 'refunded']),
        ),
      ),
  ),
];

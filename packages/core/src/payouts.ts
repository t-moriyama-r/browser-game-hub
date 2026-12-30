import { and, asc, desc, eq, gte, inArray, isNotNull, lt, ne, notExists, sql } from 'drizzle-orm';
import type { PayoutView } from '@game-api/contracts';
import { schema, type OperatorAlert, type Transaction } from '@game-api/db';
import { BankGoneError, type PayoutEvent, type PayoutProvider } from '@game-api/payments';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import { monthStart } from './calendar.ts';
import type { CoreContext } from './context.ts';
import { ServiceError, notFound, one } from './errors.ts';
import { hasOpenHolds, isHeld } from './holds.ts';
import { accounts, postEntries } from './ledger.ts';
import { post } from './mails.ts';
import { closingPayout, termsFor, unpaidShare, unsettledEntries } from './settlement.ts';
import { isBankHeld, refreshAccount } from './banks.ts';

const {
  auditLogs,
  developers,
  games,
  itemReports,
  orders,
  payoutAccounts,
  payoutItems,
  payouts,
  users,
} = schema;

export type Payout = typeof payouts.$inferSelect;

/**
 * 開発者への精算と振込。計算はここで行い、送るのは差し替えられる PayoutProvider に頼む。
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

  /** 振込の会社に頼む。通信が切れて結果が分からないときは approved のまま残り、もう一度頼める。 */
  async function send(payout: Payout): Promise<void> {
    const { id: payoutId, developerId, amount, currency, attempt, bankId } = payout;
    const account = await db.query.payoutAccounts.findFirst({
      where: eq(payoutAccounts.developerId, developerId),
    });
    if (account?.status !== 'ready') {
      throw new ServiceError('conflict', {
        ja: '振込先の確認が済んでいない開発者には振り込めません',
        en: 'Payouts cannot be sent to a developer whose bank account is not confirmed',
      });
    }
    if (isBankHeld(account)) throw unconfirmedBank();
    const { provider: name, reference } = account;
    // やり直しの途中で会社を替えると、二重に送ってしまう。
    if (payout.provider && payout.provider !== name) {
      throw new ServiceError('conflict', {
        ja: '前に依頼した会社と、現在の振込先の会社が違います',
        en: 'The payout company differs from the one used before',
      });
    }
    await db.update(payouts).set({ provider: name, reference }).where(eq(payouts.id, payoutId));
    const key = requestKey({ id: payoutId, attempt });
    await findProvider(payoutProviders, name).send({
      ...{ key, payoutId, reference, amount, currency, bankId },
    });
  }

  /**
   * 送る前に、口座が替わっていないかを会社に聞く。替わっていれば、見てもらうまで送らない。
   * 返すのは、確かめた口座の番号。
   */
  async function checkBank(payoutId: string, shown?: string | null): Promise<string | null> {
    const [account] = await db
      .select({
        ...{ name: payoutAccounts.provider, reference: payoutAccounts.reference },
        leftAt: users.deletedAt,
      })
      .from(payouts)
      .innerJoin(payoutAccounts, eq(payoutAccounts.developerId, payouts.developerId))
      .innerJoin(developers, eq(developers.id, payouts.developerId))
      .innerJoin(users, eq(users.id, developers.userId))
      .where(and(eq(payouts.id, payoutId), ne(payouts.status, 'paid')));
    if (!account) return null;
    const provider = findProvider(payoutProviders, account.name);
    const found = await refreshAccount(context, provider, account.reference, 'system');
    const latest = await db.query.payoutAccounts.findFirst({
      where: eq(payoutAccounts.reference, account.reference),
    });
    const changedAt = latest?.bankChangedAt?.toISOString() ?? null;
    if (found?.hasNewBank || (shown !== undefined && shown !== changedAt)) {
      throw new ServiceError('conflict', {
        ja: '振込先が変わっています。画面を読み込み直し、確認してから振り込んでください',
        en: 'The bank account has changed. Reload the page and check it before sending',
      });
    }
    if (latest && isBankHeld(latest)) throw unconfirmedBank();
    // 行き先を決めずに送ると、そのあとで入った口座へ届くことがある。
    if (latest?.bankId) return latest.bankId;
    throw new ServiceError(
      'conflict',
      account.leftAt
        ? {
            ja: '振込先の口座が登録されていません。退会した人なので、口座の登録は依頼できません',
            en: 'There is no bank account to pay out to, and the developer has left, so none can be added',
          }
        : {
            ja: '振込先の口座が登録されていません。開発者が登録してから振り込んでください',
            en: 'There is no bank account to pay out to. Ask the developer to add one first',
          },
    );
  }

  /** 口座が使えず、送れなかった分を、失敗にする。使えないのがいまの口座なら、本人に知らせて true。 */
  async function failUnsent(
    tx: Transaction,
    { id, developerId, attempt, bankId, gross, amount, fee, refundFees }: Payout,
  ): Promise<{ isCurrent: boolean; hasLeft: boolean }> {
    const failed = await tx
      .update(payouts)
      .set({ status: 'failed' })
      .where(
        and(...[eq(payouts.id, id), eq(payouts.status, 'approved')], eq(payouts.attempt, attempt)),
      )
      .returning();
    const [current] = await tx
      .select({
        ...{ bankId: payoutAccounts.bankId, userId: developers.userId },
        deletedAt: users.deletedAt,
      })
      .from(payoutAccounts)
      .innerJoin(developers, eq(developers.id, payoutAccounts.developerId))
      .innerJoin(users, eq(users.id, developers.userId))
      .where(eq(payoutAccounts.developerId, developerId));
    const hasLeft = Boolean(current?.deletedAt);
    if (current?.bankId !== bankId) return { isCurrent: false, hasLeft };
    if (failed.length > 0 && !hasLeft) {
      const kind = 'payout_failed';
      const letter = { kind, amount, gross, fee, refundFees } as const;
      await post(tx, current.userId, letter, `${kind}:${id}:${attempt}`);
    }
    return { isCurrent: true, hasLeft };
  }

  async function lockPayout(tx: Transaction, payoutId: string): Promise<Payout> {
    const [payout] = await tx.select().from(payouts).where(eq(payouts.id, payoutId)).for('update');
    if (!payout) throw notFound('振込');
    return payout;
  }

  /**
   * 最低入金額に届いた振込が、問題なく1回終わったら、売り始めの上限を外す。
   * 販売をやめた人への少ない振込では外さない。わずかに売ってやめ、上限なしで再開することができてしまう。
   * 止めたゲームか、申し立てか、振込の保留が残っているときも外さない。
   */
  async function liftSalesLimit(
    tx: Transaction,
    { id: payoutId, developerId, amount }: Payout,
  ): Promise<void> {
    const [row] = await tx
      .select({ developer: developers, country: payoutAccounts.country })
      .from(developers)
      .innerJoin(payoutAccounts, eq(payoutAccounts.developerId, developers.id))
      .where(eq(developers.id, developerId))
      .for('no key update', { of: developers });
    if (!row || row.developer.monthlySalesLimit === null || row.developer.closedAt) return;
    if (amount < termsFor(payoutRules, row.country).minimum) return;
    const stopped = await tx.$count(
      games,
      and(eq(games.developerId, developerId), isNotNull(games.salesStoppedAt)),
    );
    const disputed = await tx.$count(
      orders,
      and(
        eq(orders.status, 'disputed'),
        inArray(
          orders.playerId,
          tx
            .select({ id: schema.players.id })
            .from(schema.players)
            .innerJoin(games, eq(games.id, schema.players.gameId))
            .where(eq(games.developerId, developerId)),
        ),
      ),
    );
    if (stopped > 0 || disputed > 0 || (await hasOpenHolds(tx, developerId))) return;
    await tx
      .update(developers)
      .set({ monthlySalesLimit: null })
      .where(eq(developers.id, developerId));
    await record(tx, {
      ...{ actor: 'system', action: 'developer.sales_limit_changed', developerId },
      detail: {
        ...{ limit: null, before: row.developer.monthlySalesLimit, payoutId },
        reason: '最低入金額に届いた振込が、問題なく終わった',
      },
    });
  }

  /**
   * 振込が終わったことで外した上限を、元に戻す。外したのがどの振込でも、
   * 問題なく終わった最低入金額以上の振込が、ほかに1つでも残っていれば触らない。
   * 外したあとで運営が決め直していても、触らない。
   */
  async function restoreSalesLimit(tx: Transaction, { developerId }: Payout): Promise<void> {
    // 運営が同時に決め直しても、どちらかが先に終わってから見る。
    const [developer] = await tx
      .select({ limit: developers.monthlySalesLimit })
      .from(developers)
      .where(eq(developers.id, developerId))
      .for('no key update');
    if (developer?.limit !== null) return;
    const changed = await tx.query.auditLogs.findFirst({
      where: and(
        eq(auditLogs.developerId, developerId),
        eq(auditLogs.action, 'developer.sales_limit_changed'),
      ),
      orderBy: desc(auditLogs.createdAt),
    });
    const { payoutId: by, before } = changed?.detail ?? {};
    if (typeof by !== 'string' || typeof before !== 'number') return;
    const account = await tx.query.payoutAccounts.findFirst({
      where: eq(payoutAccounts.developerId, developerId),
    });
    const { minimum } = termsFor(payoutRules, account?.country ?? 'JP');
    const others = await tx.$count(
      payouts,
      and(
        ...[eq(payouts.developerId, developerId), eq(payouts.status, 'paid')],
        gte(payouts.amount, minimum),
      ),
    );
    if (others > 0) return;
    await tx
      .update(developers)
      .set({ monthlySalesLimit: before })
      .where(eq(developers.id, developerId));
    await record(tx, {
      ...{ actor: 'system', action: 'developer.sales_limit_changed', developerId },
      detail: { limit: before, reason: '上限を外すきっかけになった振込が、銀行から戻された' },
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
        await restoreSalesLimit(tx, payout);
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
    await liftSalesLimit(tx, payout);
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

    /** 運営が金額を確かめて、送る。失敗した振込も、ここでやり直す。 */
    async approvePayout(
      payoutId: string,
      by: OperatorAction,
      /** 画面で見せた、口座が替わった時刻。 */
      shown?: { bankChangedAt: string | null },
    ): Promise<void> {
      const bankId = await checkBank(payoutId, shown?.bankChangedAt);
      const approved = await db.transaction(async (tx) => {
        const payout = await lockPayout(tx, payoutId);
        if (payout.status === 'paid')
          throw new ServiceError('conflict', {
            ja: 'すでに振り込んでいます',
            en: 'This has already been paid out',
          });
        const { developerId, amount } = payout;
        // 結果がまだ分からないものは、同じ依頼として送り直す。会社の側で1回にまとまる。
        const attempt = payout.status === 'approved' ? payout.attempt : payout.attempt + 1;
        const retry = payout.status !== 'draft';
        await record(tx, {
          ...{ actor: operatorActor(by), action: retry ? 'payout.retried' : 'payout.approved' },
          ...{ developerId, subjectId: payoutId, detail: { amount, attempt, reason: by.reason } },
        });
        return one(
          await tx
            .update(payouts)
            .set({
              ...{ status: 'approved', attempt },
              // 同じ依頼を頼み直すときは、前に頼んだ口座のままにする。会社の側では、前の1回にまとまる。
              bankId: attempt === payout.attempt ? (payout.bankId ?? bankId) : bankId,
            })
            .where(eq(payouts.id, payoutId))
            .returning(),
        );
      });
      try {
        await send(approved);
      } catch (error) {
        if (!(error instanceof BankGoneError)) throw error;
        // まだ送っていないので、失敗した振込として、送り直せるようにする。
        const { isCurrent, hasLeft } = await db.transaction((tx) => failUnsent(tx, approved));
        throw new ServiceError(
          'conflict',
          isCurrent && hasLeft
            ? {
                ja: '現在の口座には振り込めません。退会した人なので、口座の変更は依頼できません。振込は失敗のまま残ります',
                en: 'This bank account cannot receive payouts, and the developer has left, so it cannot be changed. The payout stays failed',
              }
            : isCurrent
              ? {
                  ja: '現在の口座には振り込めません。口座を変更するよう、開発者に知らせました。変更されてから、もう一度振り込んでください',
                  en: 'This bank account cannot receive payouts. The developer has been asked to change it. Send again after that',
                }
              : {
                  ja: '依頼したときの口座は、使えなくなっています。画面を読み込み直し、現在の口座へもう一度振り込んでください',
                  en: 'The bank account is gone. Reload the page and send it to the current account',
                },
        );
      }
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
    ja: '振込先が本人のものか、まだ確認していません。「要対応」で決めてから振り込んでください',
    en: 'The bank account has not been confirmed yet. Decide it in the to-do list first',
  });

/** 振込の依頼ごとの番号。頼み直すと変わる。 */
const requestKey = ({ id, attempt }: Pick<Payout, 'id' | 'attempt'>) => `payout-${id}-${attempt}`;

function findProvider(providers: PayoutProvider[], name: string): PayoutProvider {
  const provider = providers.find((p) => p.name === name);
  if (!provider) throw new Error(`payout provider ${name} is not configured`);
  return provider;
}

/** 「使えない」を確かめている間、返金を頼んだあと、返金に失敗したあとは、決まるまで振り込まない。振り込んだあとでは、差し引けない。 */
const isSettled = (tx: Transaction) => [
  sql`not ${isHeld}`,
  sql`(${orders.status} <> 'paid' or ${orders.refundRequestedAt} is null)`,
  sql`not (${orders.status} = 'paid' and ${orders.reviewReason} is not distinct from 'refund_failed' and ${orders.reviewedAt} is null)`,
  notExists(
    tx
      .select({ id: itemReports.orderId })
      .from(itemReports)
      .where(
        and(
          ...[eq(itemReports.orderId, orders.id), eq(orders.status, 'paid')],
          inArray(itemReports.status, ['checking', 'person', 'refunded']),
        ),
      ),
  ),
];

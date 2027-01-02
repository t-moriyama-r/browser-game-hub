import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import type { ReportAnswer, ReportInput } from '@game-api/contracts';
import {
  schema,
  type Database,
  type MailLetter,
  type OperatorAlert,
  type Transaction,
} from '@game-api/db';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import { dayStart } from './calendar.ts';
import { latestVersion } from './catalog.ts';
import {
  describe,
  isUseless,
  askForAnswer,
  askUrgently,
  UNREACHABLE,
  lockProduct,
  logCheck,
  tellBroken,
  type CheckRow,
  type StopNote,
} from './check-records.ts';
import { requestCheck } from './check-queue.ts';
import type { AutoRefundRules, CheckOptions, CoreContext } from './context.ts';
import { holdForFiles } from './file-watch.ts';
import { ServiceError, notFound } from './errors.ts';
import { isHoldOpen } from './card-holds.ts';
import { canReturn, DELIVERED, isReturnable, isReturned, returned } from './order-state.ts';
import type { Order } from './fulfillment.ts';
import { post } from './mails.ts';
import { OUTSIDE_SERVER, passedSince, passServers, unpassServers } from './outside-servers.ts';
import { waitsForFiles } from './old-files.ts';
import { claimByOperator, claimRefund, isRefunding } from './refunds.ts';
import { CONTENTS_CHANGED } from './report-runs.ts';
import { payoutOf } from './settlement.ts';
import { tellBuyers } from './tell-buyers.ts';

const {
  developers,
  games,
  itemGrants,
  itemReports,
  items,
  orders,
  productChecks,
  products,
  productVersions,
  users,
} = schema;

type Report = typeof itemReports.$inferSelect;
type Verdict = NonNullable<Report['verdict']>;

const DAY = 24 * 60 * 60 * 1000;
/** 回数や費用の上限で確かめられないまま、これだけ待たせたら、人が見る。 */
const MAX_WAIT = 2 * DAY;
/** それまでに答えられず、人に回したわけ。 */
export const LATE = 'late';
/** 自動で返すかを1件ずつ決めるための鍵。同時に決めると、どの上限も超えかねない。 */
export const REFUND_LOCK = 7_301_001;

/** 自動では決められない品に「使えない」が届いたとき、人が見るまで売り続けてよい時間。 */
const REVIEW_WITHIN = DAY;
/** 動いてはいるが、前と違う文が出た品は、もう少し待ってよい。 */
const CHANGED_WITHIN = 3 * DAY;

/**
 * 買った人からの「使えない」に答える。
 * 動かないと確かめた品は、直るのを待たずに返金する。動いていれば使い方を返し、分からなければ人が決める。
 */
export function reportService(context: CoreContext) {
  const { db, onOperatorAlert } = context;
  const settings = () => {
    if (!context.checks) throw new Error('checks are not configured');
    return context.checks;
  };

  const soon = () => settings().reviewWithin?.reported ?? REVIEW_WITHIN;

  /** 確かめ終わった知らせを1つ選び、買った人への答えを決める。もう無ければ false。 */
  async function answerNext(): Promise<boolean> {
    const [next] = await db
      .select({ report: itemReports, gameId: products.gameId })
      .from(itemReports)
      .innerJoin(products, eq(products.id, itemReports.productId))
      .where(and(eq(itemReports.status, 'checking'), isNotNull(itemReports.verdict)))
      .orderBy(asc(itemReports.createdAt))
      .limit(1);
    if (!next) return false;
    const { gameId } = next;
    const { orderId, productId, userId } = next.report;
    const done = await db.transaction(async (tx) => {
      const row = await lockProduct(tx, productId);
      const mine = eq(itemReports.orderId, orderId);
      const [report] = await tx.select().from(itemReports).where(mine).for('update');
      if (report?.status !== 'checking' || !report.verdict) return {};
      const save = (values: Partial<typeof itemReports.$inferInsert>) =>
        tx
          .update(itemReports)
          .set({ answeredAt: new Date(), ...values })
          .where(mine);

      if (report.verdict !== 'broken' && (await isRefunded(tx, orderId))) {
        await save({ status: 'refunded', settledAt: new Date() });
        return {};
      }
      if (report.verdict === 'works') {
        // 申し立てに負けて品を取り消したあとなので、使い方を返しても使えない。
        if (await isRevoked(tx, orderId)) {
          await save({ status: 'answered', settledAt: new Date() });
          return {};
        }
        const byPerson = await askForServers(tx, row, { gameId, orderId });
        if (byPerson) {
          // 人が決めるまでは、嘘の知らせに数えない。
          await save({ status: 'person', cause: OUTSIDE_SERVER, verdict: 'unsure' });
          return { alert: byPerson.alert };
        }
        await save({ status: 'answered' });
        const game = await tx.query.games.findFirst({ where: eq(games.id, gameId) });
        const name = (await latestVersion(tx, productId))?.name ?? '';
        const lang = await languageOfOrder(tx, orderId);
        const letter = { kind: 'report_answered' as const, lang, gameName: game?.name ?? '', name };
        await post(tx, userId, { ...letter, orderId }, `report_answered:${orderId}`);
        return { alert: await doubtPerson(tx, row, gameId) };
      }
      if (report.verdict === 'unsure') {
        // 先の知らせと同じわけで、人の答えを待つ。
        const isJoined = report.cause === 'in_review' && row?.reviewCause === OUTSIDE_SERVER;
        await save({ status: 'person', ...(isJoined ? { cause: OUTSIDE_SERVER } : {}) });
        // 自動では確かめられない品でも、1件目から急ぐ。人が見なければ、売り続けずに止める。
        if (!row || (row.status !== 'passed' && !row.outside)) return {};
        // 前の中身を買った人の分で、いまの商品のことではない。期限は付けない。
        if (report.cause === CONTENTS_CHANGED) return {};
        // 鍵を作り直した品は、もう売っていない。急がせず、ファイルが新しくなればまた売る。
        if (await waitsForFiles(tx, gameId, productId)) return {};
        // もう同じわけで人が見ている。2人目なら期限を縮め、同じ人からなら、そのままにする。
        if (row.reviewCause === OUTSIDE_SERVER) {
          const asked = await askForServers(tx, row, { gameId, orderId });
          if (asked) return { alert: asked.alert };
        }
        const cause = row.reviewCause ?? report.cause ?? 'not_sure';
        const within =
          cause === 'text_changed' ? (settings().reviewWithin?.changed ?? CHANGED_WITHIN) : soon();
        const how = { gameId, cause, within };
        if (row.outside) return { alert: await askForAnswer(tx, row, orderId, how) };
        return { alert: await askUrgently(tx, row, how) };
      }
      const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update');
      if (!order) return {};
      if (isReturned(order)) {
        await save({ status: 'refunded', settledAt: new Date() });
        return {};
      }
      const { cause, alert } = await whyByHand(tx, { report, order, gameId, row });
      if (cause) {
        await save({ status: 'person', cause });
        return { alert };
      }
      await claimRefund(tx, order, 'broken');
      await save({ status: 'refunded', automatic: true, settledAt: new Date() });
      await record(tx, {
        ...{ actor: 'system', action: 'order.refund_requested', subjectId: orderId },
        detail: { amount: order.amount, reason: '商品が動かないと確認した' },
      });
      return {};
    });
    if (done.alert) await onOperatorAlert(done.alert);
    return true;
  }

  /**
   * 動かないと確かめた品を、人を待たずに返金してよいか。だめなら、人に回すわけを返す。
   * 上限に届いたら、その日の残りはすべて人に回し、運営に1回だけ知らせる。
   */
  async function whyByHand(
    tx: Transaction,
    {
      report,
      order,
      gameId,
      row,
    }: { report: Report; order: Order; gameId: string; row: CheckRow | undefined },
  ): Promise<{ cause: string | null; alert?: OperatorAlert }> {
    const { refunds } = settings();
    if (!refunds) return { cause: 'by_hand' };
    if (!DELIVERED.includes(order.status) || order.refundRequestedAt) {
      return { cause: 'order_changed' };
    }
    // 確かめたときの中身で、この人が受け取った品が動かないと記録できていること。
    const isSame = row?.contentHash != null && row.contentHash === report.contentHash;
    if (!isSame || !(await received(tx, order.id, row.missing))) return { cause: 'no_record' };
    // まだ引き落としていなければ、取り消すだけで済み、お金は出ていかない。
    if (await isHoldOpen(tx, order)) return { cause: null };
    if (order.amount > refunds.perOrder) return { cause: 'over_order' };
    // 精算と順番にする。振り込んだあとでは、開発者の取り分から引けない。
    await tx
      .select({ id: developers.id })
      .from(developers)
      .innerJoin(games, eq(games.developerId, developers.id))
      .where(eq(games.id, gameId))
      .for('no key update', { of: developers });
    const payout = await payoutOf(tx, order.id);
    if (payout) return { cause: payout === 'draft' ? 'payout_draft' : 'paid_out' };
    await tx.execute(sql`select pg_advisory_xact_lock(${REFUND_LOCK})`);
    return overLimit(tx, refunds, { userId: order.userId, amount: order.amount, gameId });
  }

  return {
    /** 確かめ終わった知らせに答え、返金を頼む。同時に動かしても、同じ購入の返金は1回だけ。 */
    async answerAll(): Promise<void> {
      const late = lt(itemReports.createdAt, new Date(Date.now() - MAX_WAIT));
      await answerReports(db, late, { verdict: 'unsure', cause: LATE, hash: null });
      while (await answerNext());
    },

    /** カードで買った本人が「使えない」と知らせる。1件目から、すぐに確かめる。 */
    async reportOrder(
      userId: string,
      orderId: string,
      { symptom, comment }: ReportInput,
    ): Promise<void> {
      const { falseReports } = settings();
      await db.transaction(async (tx) => {
        // 退会と同じに、会員、注文の順に押さえる。書く行が両方を指すので、逆の順だと待ち合う。
        await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('key share');
        const [found] = await tx
          .select({ order: orders, productId: productVersions.productId, gameId: products.gameId })
          .from(orders)
          .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
          .innerJoin(products, eq(products.id, productVersions.productId))
          .where(and(eq(orders.id, orderId), eq(orders.userId, userId)));
        if (!found) throw notFound('注文');
        const { order, productId, gameId } = found;
        const known = await tx.query.itemReports.findFirst({
          where: eq(itemReports.orderId, orderId),
        });
        if (known) return;
        if (!canReport(order)) {
          throw new ServiceError('conflict', {
            ja: 'この購入については、連絡できません',
            en: 'You cannot report a problem with this purchase',
          });
        }
        const byHand = await isDoubted(tx, falseReports, userId);
        const added = await tx
          .insert(itemReports)
          .values({
            ...{ orderId, productId, userId, symptom, comment, createdAt: new Date() },
            ...(byHand ? { status: 'person', cause: 'doubted', answeredAt: new Date() } : {}),
          })
          .onConflictDoNothing()
          .returning();
        if (added.length > 0 && !byHand) await requestCheck(tx, context, gameId, 'reports');
      });
    },

    /**
     * 返された使い方を試しても、まだ使えない。ここからは人が見る。
     * 答えたあとで動かないと分かって止まった品なら、確かめ直した結果で答える。
     * 同じ中身のまま、別の人たちから続いたら、急いで見る。
     */
    async reportAgain(userId: string, orderId: string): Promise<void> {
      const { reporters } = settings();
      const alert = await db.transaction(async (tx) => {
        const mine = and(eq(itemReports.orderId, orderId), eq(itemReports.userId, userId));
        const report = await tx.query.itemReports.findFirst({ where: mine });
        if (!report) throw notFound('「使えない」の連絡');
        const { productId } = report;
        const row = await lockProduct(tx, productId);
        // 同じ中身で、受け取った品が動くともう確かめていれば、何度動かしても同じ。
        const isSeen =
          row?.contentHash === report.contentHash &&
          !(await received(tx, orderId, row?.missing ?? []));
        const isBroken = row?.status === 'stopped' && isUseless(row.reason) && !isSeen;
        const [updated] = await tx
          .update(itemReports)
          .set(
            isBroken
              ? { status: 'checking', verdict: null, cause: null, createdAt: new Date() }
              : { status: 'person', cause: 'still_broken' },
          )
          .where(and(mine, eq(itemReports.status, 'answered')))
          .returning();
        if (!updated) {
          // 2回押しても、同じこと。
          if (report.status === 'person' || report.status === 'checking') return;
          throw new ServiceError('conflict', {
            ja: 'この購入については、すでに結果が出ています',
            en: 'This purchase has already been answered',
          });
        }
        const product = await tx.query.products.findFirst({ where: eq(products.id, productId) });
        if (!product) return;
        const { gameId } = product;
        if (isBroken) return void (await requestCheck(tx, context, gameId, 'reports'));
        if (row?.status !== 'passed' || (await countStillBroken(tx, row)) < reporters) return;
        return askUrgently(tx, row, { gameId, cause: 'reported', within: soon() });
      });
      if (alert) await onOperatorAlert(alert);
    },

    /**
     * 人に回ってきた「使えない」を、運営が品ごとにまとめて片付ける。
     * 片付けるのは、画面で見せた seen の分だけ。見たあとに届いた分は残す。
     * 動かないと決めたら、返金して、売っていれば止める。動いているが返すときの手数料は、サービスが持つ。
     */
    async settleReports(
      productId: string,
      { answer, seen }: { answer: ReportAnswer; seen: string[] },
      by: OperatorAction,
      note: StopNote = { because: 'operator', advice: '' },
    ): Promise<void> {
      settings();
      const open = await db
        .select({ report: itemReports, status: orders.status })
        .from(itemReports)
        .innerJoin(orders, eq(orders.id, itemReports.orderId))
        .where(
          and(
            ...[eq(itemReports.productId, productId), eq(itemReports.status, 'person')],
            // もう返金の済んだ分は一覧に出ないので、ここで一緒に片付ける。
            or(inArray(itemReports.orderId, seen), returned),
          ),
        )
        .orderBy(asc(itemReports.createdAt));
      const seenOrders = new Set(seen);
      if (!open.some(({ report }) => seenOrders.has(report.orderId))) {
        throw new ServiceError('conflict', {
          ja: '表示している間に、ほかの運営の人が対応しました。画面を開き直してください',
          en: 'Someone else handled this while you were looking. Please reopen the screen',
        });
      }
      const [found] = await db
        .select({ gameId: games.id, gameName: games.name, developerId: games.developerId })
        .from(products)
        .innerJoin(games, eq(games.id, products.gameId))
        .where(eq(products.id, productId));
      if (!found) throw notFound('商品');
      const { gameId, gameName, developerId } = found;
      const isRefund = answer !== 'works';
      if (isRefund && open.every(({ status }) => status === 'disputed')) {
        throw new ServiceError('conflict', {
          ja: 'カードの申し立てが続いています。結果が出てから、もう一度決めてください',
          en: 'A card dispute is still open. Please decide again after it is settled',
        });
      }
      const name = (await latestVersion(db, productId))?.name ?? '';
      if (answer === 'broken') {
        await db.transaction((tx) => stopSelling(tx, { gameId, productId, name }, by, note));
      }
      let count = 0;
      for (const { report } of open) {
        const { orderId } = report;
        const letter = { kind: 'report_closed' as const, gameName, name, orderId };
        const done = await db.transaction((tx) =>
          settleOne(tx, orderId, by, { answer, isSeen: seenOrders.has(orderId), letter }),
        );
        if (done !== 'skipped') count += 1;
      }
      if (answer !== 'broken') {
        await db.transaction(async (tx) => {
          const row = await lockProduct(tx, productId);
          await tx
            .update(productChecks)
            .set({ outside: passServers(row?.outside ?? null, new Date()) })
            .where(eq(productChecks.productId, productId));
          await dropDeadline(tx, productId);
        });
      }
      await record(db, {
        ...{ actor: operatorActor(by), action: 'product.reports_settled', gameId, developerId },
        subjectId: productId,
        detail: { name, answer, count, reason: by.reason },
      });
    },
  };

  /** 動くと答えた品を、いまの中身で「まだ使えない」と言っている人の数。動く品に何度も送った人は数えない。 */
  async function countStillBroken(tx: Transaction, row: CheckRow): Promise<number> {
    if (!row.contentHash) return 0;
    const rows = await tx
      .selectDistinct({ userId: itemReports.userId })
      .from(itemReports)
      .where(
        and(
          ...[eq(itemReports.productId, row.productId), eq(itemReports.status, 'person')],
          ...[eq(itemReports.cause, 'still_broken'), eq(itemReports.verdict, 'works')],
          eq(itemReports.contentHash, row.contentHash),
        ),
      );
    const { falseReports } = settings();
    const doubted = await Promise.all(
      rows.map(({ userId }) => isDoubted(tx, falseReports, userId)),
    );
    return doubted.filter((isOne) => !isOne).length;
  }

  /**
   * ほかのサーバーを使うゲームの品は、こちらで動いても「動いています」と答えず、人が見る。
   * 人が「動いている」と決めていれば、しばらくは聞き直さない。その間に別の人たちから続いたら、また見る。
   */
  async function askForServers(
    tx: Transaction,
    row: CheckRow | undefined,
    { gameId, orderId }: { gameId: string; orderId: string },
  ): Promise<{ alert: OperatorAlert | undefined } | null> {
    if (!row?.outside) return null;
    const passedAt = passedSince(row.outside, new Date());
    const isMany =
      (await countReporters(tx, settings(), { ...row, checkedAt: passedAt })) >=
      settings().reporters;
    if (passedAt && !isMany) return null;
    const cause = row.reviewCause ?? OUTSIDE_SERVER;
    const within = isMany ? soon() : (settings().reviewWithin?.changed ?? CHANGED_WITHIN);
    return { alert: await askForAnswer(tx, row, orderId, { gameId, cause, within }) };
  }

  /** 人が通した品は、自動では正しく判断できない。別の人たちから続いたら、人がもう一度見る。 */
  async function doubtPerson(
    tx: Transaction,
    row: CheckRow | undefined,
    gameId: string,
  ): Promise<OperatorAlert | undefined> {
    if (row?.status !== 'passed' || row.overruled.length === 0) return;
    if ((await countReporters(tx, settings(), row)) < settings().reporters) return;
    const cause = row.reviewCause ?? 'reported';
    return askUrgently(tx, row, { gameId, cause, within: soon() });
  }
}

/**
 * 運営が決めた答えを、1件の知らせに書く。注文が返れば、印を付けたので、このあとで返金を頼む。
 * 2人が同時に別の答えを出しても、先に書いたほうだけが残る。注文、知らせの順に押さえる。
 */
async function settleOne(
  tx: Transaction,
  orderId: string,
  by: OperatorAction,
  {
    answer,
    isSeen,
    letter,
  }: {
    answer: ReportAnswer;
    isSeen: boolean;
    letter: Extract<MailLetter, { kind: 'report_closed' | 'report_answered' }>;
  },
): Promise<'refunded' | 'closed' | 'skipped'> {
  const mine = eq(itemReports.orderId, orderId);
  const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).for('update');
  const [report] = await tx.select().from(itemReports).where(mine).for('update');
  if (!order || report?.status !== 'person') return 'skipped';
  const save = (values: Partial<Report>) =>
    tx
      .update(itemReports)
      .set({ ...values, settledAt: new Date() })
      .where(mine);
  // ほかの画面から返金したか、頼んだ結果を待っている。「動いていました」とは返さない。
  // 返金するなら、結果が遅れているものは、もう一度頼む。
  const isWaiting = answer === 'works' ? order.refundRequestedAt !== null : isRefunding(order);
  if (isReturned(order) || isWaiting) {
    await save({ status: 'refunded' });
    return 'skipped';
  }
  if (!isSeen) return 'skipped';
  const verdict = answer === 'courtesy' ? {} : { verdict: answer };
  if (answer === 'works') {
    await save({ status: 'closed', ...verdict });
    await post(tx, report.userId, { ...letter, lang: order.language }, `report_closed:${orderId}`);
    return 'closed';
  }
  // 申し立ての途中では返金を頼めない。結果が出てから、もう一度決めてもらう。
  if (!canReturn(order)) return 'skipped';
  await save({ status: 'refunded', ...verdict });
  await claimByOperator(tx, order, by, answer === 'broken' ? 'broken' : 'operator');
  return 'refunded';
}

/** 動いていると決めたので、同じ知らせのために付けた期限を外す。まだ決めていない知らせがあれば残す。 */
async function dropDeadline(tx: Transaction, productId: string): Promise<void> {
  const row = await lockProduct(tx, productId);
  if (row?.reviewCause !== 'reported' && row?.reviewCause !== OUTSIDE_SERVER) return;
  // 止まっている品は、売るかどうかをまだ決めていない。一覧に残す。ページが開けば売る品は、期限だけを消す。
  if (row.status !== 'passed' && row.reason !== UNREACHABLE) return;
  const [left] = await tx
    .select({ orderId: itemReports.orderId })
    .from(itemReports)
    .innerJoin(orders, eq(orders.id, itemReports.orderId))
    .where(
      and(
        ...[eq(itemReports.productId, productId), eq(itemReports.status, 'person')],
        isReturnable,
      ),
    )
    .limit(1);
  if (left) return;
  await tx
    .update(productChecks)
    .set({ reviewSince: null, reviewCause: null, reviewBy: null })
    .where(eq(productChecks.productId, productId));
}

/** 運営が「動かない」と決めた品を、売っていれば止める。直して公開すれば、また自動で確かめる。 */
async function stopSelling(
  tx: Transaction,
  { gameId, productId, name }: { gameId: string; productId: string; name: string },
  by: OperatorAction,
  { because, advice }: StopNote,
): Promise<void> {
  const row = await lockProduct(tx, productId);
  if (row?.outside?.passed || row?.knownServers.length) {
    await tx
      .update(productChecks)
      .set({ outside: unpassServers(row.outside), knownServers: [] })
      .where(eq(productChecks.productId, productId));
  }
  if (row?.status !== 'passed') return;
  const current = await describe(tx, gameId, productId, row.hint);
  await tx
    .update(productChecks)
    .set({
      ...{ status: 'stopped', reason: because, item: null, missing: [], overruled: [] },
      ...{ advice: advice || null, byPerson: true, mayKeep: false },
      ...{ promise: current?.promise ?? row.promise, checkedAt: new Date() },
      ...{ reviewSince: null, reviewCause: null, reviewBy: null },
    })
    .where(eq(productChecks.productId, productId));
  await logCheck(tx, operatorActor(by), false, { gameId, productId, name, reason: by.reason });
  await tellBroken(tx, {
    ...{ gameId, productId, reason: because, item: null, advice: advice || null, selling: true },
    byPerson: true,
    key: String(Date.now()),
  });
  await tellBuyers(tx, gameId, productId);
  await holdForFiles(tx, productId, { isTold: true });
}

/** 今日までの自動の返金を数え、これを足してもよいか決める。1件ずつ順に呼ぶこと。 */
async function overLimit(
  tx: Transaction,
  { perMember, perGame, perDay }: AutoRefundRules,
  { userId, amount, gameId }: { userId: string; amount: number; gameId: string },
): Promise<{ cause: string | null; alert?: OperatorAlert }> {
  const since = (at: Date, ...filters: ReturnType<typeof eq>[]) =>
    tx
      .select({
        count: sql`count(*)`.mapWith(Number),
        total: sql`coalesce(sum(${orders.amount}), 0)`.mapWith(Number),
      })
      .from(itemReports)
      .innerJoin(orders, eq(orders.id, itemReports.orderId))
      .innerJoin(products, eq(products.id, itemReports.productId))
      .where(and(gte(itemReports.answeredAt, at), ...filters))
      .then(([row]) => row ?? { count: 0, total: 0 });
  const automatic = eq(itemReports.automatic, true);
  const stoppedBy = async (cause: string, ...filters: ReturnType<typeof eq>[]) =>
    (await since(dayStart(), eq(itemReports.cause, cause), ...filters)).count > 0;

  const own = await since(
    new Date(Date.now() - perMember.days * DAY),
    automatic,
    eq(itemReports.userId, userId),
  );
  if (own.count >= perMember.count) return { cause: 'over_member' };

  if (await stoppedBy('over_day')) return { cause: 'over_day' };
  const all = await since(dayStart(), automatic);
  if (all.total + amount > perDay) {
    return { cause: 'over_day', alert: { kind: 'refunds_stopped', scope: 'service', gameId } };
  }
  const inGame = eq(products.gameId, gameId);
  if (await stoppedBy('over_game', inGame)) return { cause: 'over_game' };
  if ((await since(dayStart(), automatic, inGame)).count >= perGame) {
    return { cause: 'over_game', alert: { kind: 'refunds_stopped', scope: 'game', gameId } };
  }
  return { cause: null };
}

/** 答えを待つ間に、ほかの理由で返金が済んだか、もう頼んであるか。 */
async function isRefunded(tx: Transaction, orderId: string): Promise<boolean> {
  const order = await tx.query.orders.findFirst({ where: eq(orders.id, orderId) });
  return order !== undefined && (isReturned(order) || order.refundRequestedAt !== null);
}

/** 一部だけの申し立てに負けて、品を取り消した注文か。 */
async function isRevoked(tx: Transaction, orderId: string): Promise<boolean> {
  const order = await tx.query.orders.findFirst({ where: eq(orders.id, orderId) });
  return order !== undefined && order.returnedAmount !== null;
}

/** この注文で受け取った品に、keys のどれかが入っているか。 */
async function received(tx: Transaction, orderId: string, keys: string[]): Promise<boolean> {
  if (keys.length === 0) return false;
  const [row] = await tx
    .select({ id: itemGrants.id })
    .from(itemGrants)
    .innerJoin(items, eq(items.id, itemGrants.itemId))
    .where(and(eq(itemGrants.orderId, orderId), inArray(items.key, keys)))
    .limit(1);
  return row !== undefined;
}

/** 確かめた結果を、まだ答えていない「使えない」に書く。買った人への答えは、これを見て answerAll が決める。 */
export const answerReports = (
  db: Database | Transaction,
  which: SQL,
  {
    verdict,
    cause = null,
    hash,
  }: {
    verdict: Verdict;
    /** 分からないときに、人に回すわけ。 */
    cause?: string | null;
    /** 確かめたゲームのファイル。 */
    hash: string | null;
  },
) =>
  db
    .update(itemReports)
    .set({ verdict, cause, contentHash: hash })
    .where(and(which, eq(itemReports.status, 'checking'), isNull(itemReports.verdict)));

/** 人が品を決めた。まだ答えていない分にはその結果を使い、「動いている」と返した分は、動かないなら見直す。 */
export async function answerByPerson(
  tx: Transaction,
  productId: string,
  { works, hash }: { works: boolean; hash: string | null },
): Promise<void> {
  const verdict = works ? 'works' : 'broken';
  await answerReports(tx, eq(itemReports.productId, productId), { verdict, hash });
  await tx
    .update(itemReports)
    .set({ verdict, answerBy: null })
    .where(and(eq(itemReports.productId, productId), eq(itemReports.status, 'person')));
  if (works || !hash) return;
  await tx
    .update(itemReports)
    .set({ verdict, status: 'person', cause: 'found_broken' })
    .where(
      and(
        ...[eq(itemReports.productId, productId), eq(itemReports.status, 'answered')],
        eq(itemReports.contentHash, hash),
      ),
    );
}

/** 動く品に「使えない」を続けて送ってきたか、申し立てで購入を止められている人。 */
async function isDoubted(tx: Transaction, falseReports: number, userId: string): Promise<boolean> {
  const user = await tx.query.users.findFirst({ where: eq(users.id, userId) });
  if (user?.purchasesBlockedAt) return true;
  const latest = await tx.query.itemReports.findMany({
    where: and(eq(itemReports.userId, userId), inArray(itemReports.verdict, ['works', 'broken'])),
    orderBy: (report, { desc }) => desc(report.createdAt),
    limit: falseReports,
  });
  return latest.length >= falseReports && latest.every(({ verdict }) => verdict === 'works');
}

const OPEN = ['checking', 'person'] as const;

/** 人が最後に決めてから「使えない」を送った人の数。まだ決めていなければ、答えを待っている人の数。疑わしい人は数えない。 */
async function countReporters(
  tx: Transaction,
  { falseReports }: CheckOptions,
  { productId, checkedAt }: CheckRow,
): Promise<number> {
  const rows = await tx
    .selectDistinct({ userId: itemReports.userId })
    .from(itemReports)
    .where(
      and(
        eq(itemReports.productId, productId),
        inArray(itemReports.status, [...OPEN, ...(checkedAt ? (['answered'] as const) : [])]),
        checkedAt ? gte(itemReports.createdAt, checkedAt) : undefined,
        // 人がもう「動いている」と決めた分は数えない。
        sql`((${itemReports.status}, ${itemReports.verdict}) is distinct from ('person', 'works')
          or ${itemReports.cause} = 'still_broken')`,
      ),
    );
  const doubted = await Promise.all(rows.map(({ userId }) => isDoubted(tx, falseReports, userId)));
  return doubted.filter((isOne) => !isOne).length;
}

/** カードで買って、いまも持っている品だけ。テスト購入は、ここに入らない。 */
export const canReport = ({ status, isTest, refundRequestedAt }: Order) =>
  DELIVERED.includes(status) && !isTest && refundRequestedAt === null;

/** 買ったときの、画面の言葉。 */
async function languageOfOrder(tx: Transaction, orderId: string) {
  const order = await tx.query.orders.findFirst({
    columns: { language: true },
    where: eq(orders.id, orderId),
  });
  return order?.language ?? 'ja';
}

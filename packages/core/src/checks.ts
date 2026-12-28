import { createHash } from 'node:crypto';
import {
  and,
  asc,
  countDistinct,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  max,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import {
  collectFiles,
  trialsFor,
  inspect,
  type CheckedProduct,
  type Finding,
  type GameFiles,
} from '@game-api/checks';
import { SDK_PATH, type ProductCheckView } from '@game-api/contracts';
import { schema, type Database, type Transaction } from '@game-api/db';
import {
  actorOf,
  operatorActor,
  record,
  type DeveloperActor,
  type OperatorAction,
} from './audit.ts';
import { dayStart, monthStart } from './calendar.ts';
import { latestVersion, loadItemNames } from './catalog.ts';
import { requestCheck, reviewsToday } from './check-queue.ts';
import type { CheckOptions, CoreContext } from './context.ts';
import { requireOwnGame } from './developers.ts';
import { ServiceError, notFound, one } from './errors.ts';
import { post, postToDeveloper } from './mails.ts';
import { isLocalhost } from './origins.ts';
import { createFileFetcher } from './page-fetcher.ts';

const {
  developers,
  gameChecks,
  gameOrigins,
  gamePages,
  games,
  itemReports,
  orders,
  players,
  productChecks,
  products,
  productVersions,
} = schema;

type Job = typeof gameChecks.$inferSelect;
type CheckRow = typeof productChecks.$inferSelect;

/** 1回の仕事でゲームを開く回数の目安。超える分の商品は、続きの仕事に回す。 */
const TRIALS_PER_JOB = 90;
/** 確かめられなかったときに、次に試すまでの分。使い切ったら、人が見る。 */
const RETRY_MINUTES = [10, 60];
/** 途中で落ちたとみなすまでの分。 */
const LEASE_MINUTES = 15;
const NEAR_BUDGET = 0.8;
/** 人が見ていないだけの品と、ページを開けないだけの品。どちらも、コードの直し方はない。 */
const UNREVIEWED = 'unreviewed';
const UNREACHABLE = 'page_unreachable';
const DAY = 24 * 60 * 60 * 1000;
const REVIEW_WITHIN = { changed: 3 * DAY, reported: DAY };

/**
 * 買った品が、開発者のゲームで本当に動くかを確かめる。
 * 売り手はこのサービスなので、動かないと分かった品は、本物のお金では売らない。
 */
export function checkService(
  context: CoreContext,
  { requestRefund }: { requestRefund: (orderId: string, by: OperatorAction) => Promise<void> },
) {
  const { db, issuer, onOperatorAlert } = context;
  const sdkUrl = `${issuer}${SDK_PATH}`;
  const settings = () => {
    if (!context.checks) throw new Error('checks are not configured');
    return context.checks;
  };
  const allowLocalhost = context.checks?.includeLocalhost ?? false;
  const fetchFile = context.checks?.fetchFile ?? createFileFetcher({ allowLocalhost });

  const reviewBy = (kind: keyof typeof REVIEW_WITHIN) =>
    new Date(Date.now() + (settings().reviewWithin?.[kind] ?? REVIEW_WITHIN[kind]));

  /** 確かめるページ。本人のサイトと分かっているものだけを見る。 */
  async function siteOf(gameId: string): Promise<string | null> {
    const rows = await db
      .select()
      .from(gameOrigins)
      .where(eq(gameOrigins.gameId, gameId))
      .orderBy(asc(gameOrigins.createdAt), asc(gameOrigins.origin));
    const site = rows.find(
      ({ verifiedAt, origin }) => verifiedAt !== null || (allowLocalhost && isLocalhost(origin)),
    );
    return site?.url ?? null;
  }

  /** 同じ仕事を2つのワーカーが取らず、途中で落ちても後でやり直せる。 */
  const claim = () =>
    db.transaction(async (tx) => {
      const now = new Date();
      // 同じゲームを2つ同時に見ると、1日の回数を超え、古い結果で上書きしかねない。
      const busy = tx
        .select({ gameId: gameChecks.gameId })
        .from(gameChecks)
        .where(and(eq(gameChecks.status, 'running'), gt(gameChecks.nextAttemptAt, now)));
      const [job] = await tx
        .select()
        .from(gameChecks)
        .where(
          and(
            inArray(gameChecks.status, ['waiting', 'running']),
            lte(gameChecks.nextAttemptAt, now),
            notInArray(gameChecks.gameId, busy),
          ),
        )
        .orderBy(sql`${gameChecks.cause} = 'page'`, asc(gameChecks.nextAttemptAt))
        .limit(1)
        .for('update', { skipLocked: true });
      if (!job) return null;
      const next = {
        ...{ status: 'running' as const, attempts: job.attempts + 1 },
        nextAttemptAt: new Date(Date.now() + LEASE_MINUTES * 60_000),
      };
      return one(
        await tx.update(gameChecks).set(next).where(eq(gameChecks.id, job.id)).returning(),
      );
    });

  const finish = (job: Job, status: 'done' | 'failed') =>
    db.update(gameChecks).set({ status, finishedAt: new Date() }).where(eq(gameChecks.id, job.id));

  /** 同じゲームの次の仕事がもう待っていれば、そちらに任せる。 */
  async function putBack(job: Job, at: Date, attempts = job.attempts): Promise<void> {
    await db.transaction(async (tx) => {
      const later = await tx.query.gameChecks.findFirst({
        where: and(eq(gameChecks.gameId, job.gameId), eq(gameChecks.status, 'waiting')),
      });
      await tx
        .update(gameChecks)
        .set(
          later
            ? { status: 'done', finishedAt: new Date() }
            : { status: 'waiting', nextAttemptAt: at, attempts },
        )
        .where(eq(gameChecks.id, job.id));
    });
  }

  /** いま AI に見せてよいか。だめなら、明日まで待つ。 */
  async function canReview(job: Job, urgent: boolean): Promise<boolean> {
    const { perDay, monthlyBudget } = settings();
    if ((await reviewsToday(db, job.gameId)) >= perDay) return false;
    if (monthlyBudget === null) return true;
    const spent = await spentThisMonth(db);
    return spent < monthlyBudget * (urgent ? 1 : NEAR_BUDGET);
  }

  const setNote = (targets: Target[], note: ProductCheckView['note']) =>
    Promise.all(
      targets
        .filter(({ row }) => row?.status !== 'passed')
        .map(({ productId }) =>
          db
            .insert(productChecks)
            .values({ productId, note })
            .onConflictDoUpdate({ target: productChecks.productId, set: { note } }),
        ),
    );

  async function work(job: Job): Promise<void> {
    const { gameId, cause } = job;
    const url = await siteOf(gameId);
    const targets = url ? await loadTargets(db, settings(), gameId) : [];
    if (!url || targets.length === 0) return void (await finish(job, 'done'));

    let files: GameFiles;
    try {
      files = await collectFiles(fetchFile, url, sdkUrl);
    } catch {
      await setNote(targets, 'page_unreachable');
      return retry(job, targets, 'page_unreachable');
    }
    await markReachable(gameId, files.hash);
    const isDue = ({ row, promise, reported, idle }: Target) =>
      reported ||
      ((row?.promise !== promise || row.contentHash !== files.hash) && !(cause === 'page' && idle));
    const due = targets.filter(isDue);
    // 頼まれていない品にまで、「変わっていません」と出さない。
    await setNote(
      targets.filter((target) => target.row?.askedAt && !isDue(target)),
      'same_content',
    );
    if (due.length === 0) return void (await finish(job, 'done'));
    if (!files.isTooLarge && !(await canReview(job, cause !== 'page'))) {
      await setNote(due, 'tomorrow');
      return putBack(job, dayStart(new Date(), 1), 0);
    }

    const batch = firstBatch(due);
    const startedAt = new Date();
    // 途中で落ちても費用はかかっているので、始める前に数える。大きすぎるゲームは、AI に見せない。
    if (!files.isTooLarge) {
      await db
        .update(gameChecks)
        .set({ reviews: sql`${gameChecks.reviews} + 1`, reviewedAt: startedAt })
        .where(eq(gameChecks.id, job.id));
    }
    let result;
    try {
      result = await inspect(
        { ...settings(), fetchFile },
        {
          ...{ url, sdkUrl, files, products: batch.map(({ product }) => product) },
          known: await productKeys(db, gameId),
          gameName: batch[0]?.gameName ?? '',
        },
      );
    } catch {
      return retry(job, batch, 'check_failed');
    }
    await db
      .update(gameChecks)
      .set({ cost: sql`${gameChecks.cost} + ${result.cost}` })
      .where(eq(gameChecks.id, job.id));
    for (const target of batch) {
      const finding = result.findings.find((f) => f.product === target.product.id);
      if (finding) await apply(target, finding, { hash: files.hash, startedAt, jobId: job.id });
    }
    if (due.length > batch.length) {
      await requestCheck(db, context, gameId, cause === 'sale' ? 'developer' : cause);
    }
    await finish(job, 'done');
    await warnOfBudget(result.cost);
  }

  async function retry(job: Job, targets: Target[], reason: string): Promise<void> {
    const wait = RETRY_MINUTES[job.attempts - 1];
    if (wait !== undefined) return putBack(job, new Date(Date.now() + wait * 60_000));
    await finish(job, 'failed');
    // 売っている品は、確かめられないだけでは止めない。まだ売れない品と、「使えない」が届いた品は、人が見る。
    const stuck = targets.filter(({ row, promise, reported }) => {
      const isSelling = row?.status === 'passed' && row.promise === promise;
      return reported || (!isSelling && row?.status !== 'stopped');
    });
    if (stuck.length === 0) return;
    for (const { productId } of stuck) await askOperator(db, productId, reason);
    await onOperatorAlert({ kind: 'check_failed', gameId: job.gameId, reason });
  }

  async function warnOfBudget(cost: number): Promise<void> {
    const { monthlyBudget: budget } = settings();
    if (budget === null) return;
    const spent = await spentThisMonth(db);
    const near = budget * NEAR_BUDGET;
    if (spent >= near && spent - cost < near) {
      await onOperatorAlert({ kind: 'checks_near_budget', spent, budget });
    }
  }

  /** 確かめた結果を、販売に反映する。確かめている間に内容が変わっていたら、次の仕事に任せる。 */
  async function apply(
    { productId, gameId, product, promise, row: before }: Target,
    finding: Finding,
    { hash, startedAt, jobId }: { hash: string; startedAt: Date; jobId: string },
  ): Promise<void> {
    await db.transaction(async (tx) => {
      const now = await lockProduct(tx, productId);
      const hint = now?.hint ?? null;
      if ((await describe(tx, gameId, productId, hint))?.promise !== promise) return;
      const selling = now?.status === 'passed' && now.promise === promise;
      const common = {
        ...{ promise, contentHash: hash, checkedAt: startedAt, note: null, askedAt: null },
        evidence: finding.evidence,
      };
      const save = (values: Partial<typeof productChecks.$inferInsert>) =>
        tx
          .insert(productChecks)
          .values({ productId, ...common, ...values })
          .onConflictDoUpdate({ target: productChecks.productId, set: { ...common, ...values } });
      const settled = { reviewSince: null, reviewCause: null, reviewBy: null };

      // 人が前に退けたのと同じ判断なら、自動では止めずに、もう一度人が見る。
      const overruled = now?.overruled ?? [];
      const isSame = finding.verdict === 'broken' && overruled.includes(finding.reason);
      if (finding.verdict === 'unsure' || isSame) {
        const cause = finding.verdict === 'unsure' ? finding.reason : 'passed_by_person';
        // 売っている品は、動かないと分かったときだけ止める。
        const kept = selling ? {} : { status: 'waiting' as const, reason: null, item: null };
        if (cause === 'not_sure' && !selling && hint === null) {
          await save({ ...kept, reason: 'needs_hint', ...settled });
        } else {
          // 人が通した記録は、そのとき見た中身のもの。中身が変わったまま、見ずに売り続けることはしない。
          const limit = selling && overruled.length > 0 ? reviewBy('changed') : null;
          await save({
            ...{ ...kept, reviewSince: now?.reviewSince ?? new Date(), reviewCause: cause },
            reviewBy: earlier(now?.reviewBy, limit),
          });
        }
        return;
      }
      const works = finding.verdict === 'works';
      await answerReports(tx, productId, finding.verdict, startedAt);
      const reason = works ? null : finding.reason;
      const item = works ? null : finding.item;
      const review =
        !works && overruled.length > 0
          ? { reviewSince: new Date(), reviewCause: 'broken_after_person', reviewBy: null }
          : settled;
      await save({
        ...{ status: works ? 'passed' : 'stopped', reason, item, ...review },
        ...(works ? { passedAt: new Date(), overruled: [] } : {}),
      });
      if (works === selling && before?.reason === reason) return;
      await logCheck(tx, 'system', works, { gameId, productId, name: product.name, reason });
      if (!works) {
        await postToDeveloper(
          tx,
          gameId,
          (gameName) => ({
            ...{
              kind: 'item_broken',
              gameName,
              name: product.name,
              reason: finding.reason,
              selling,
            },
          }),
          `item_broken:${productId}:${jobId}`,
        );
      }
    });
  }

  /** 売っている品を、確かめた結果ではなく、別のわけで止める。 */
  async function suspend(
    tx: Transaction,
    { productId, gameId }: { productId: string; gameId: string },
    reason: typeof UNREVIEWED | typeof UNREACHABLE,
  ): Promise<void> {
    const now = new Date();
    await tx
      .update(productChecks)
      .set({ status: 'stopped', reason, item: null, reviewBy: null })
      .where(eq(productChecks.productId, productId));
    const name = (await latestVersion(tx, productId))?.name ?? '';
    await logCheck(tx, 'system', false, { gameId, productId, name, reason });
    await postToDeveloper(
      tx,
      gameId,
      (gameName) => ({ kind: 'item_broken', gameName, name, reason, selling: true }),
      `item_broken:${productId}:${now.getTime()}`,
    );
  }

  /** 人が通した品のうち、期限までに人が見なかったものを止める。運営の一覧には残す。 */
  async function stopOverdue(): Promise<void> {
    const rows = await db
      .select({ productId: productChecks.productId, gameId: products.gameId })
      .from(productChecks)
      .innerJoin(products, eq(products.id, productChecks.productId))
      .where(lte(productChecks.reviewBy, new Date()));
    for (const row of rows) {
      await db.transaction(async (tx) => {
        const now = await lockProduct(tx, row.productId);
        if (!now?.reviewBy || now.reviewBy > new Date() || now.status !== 'passed') return;
        await suspend(tx, row, UNREVIEWED);
      });
    }
  }

  /**
   * ページを開けなかった。人が通した品は、時間をおいて2回続いたら止める。
   * 人が「開けないが動いている」と決めた品は、開けないことでは止めない。
   */
  async function markUnreachable(gameId: string): Promise<void> {
    const page = await db.query.gamePages.findFirst({ where: eq(gamePages.gameId, gameId) });
    const failedAt = new Date();
    await db
      .insert(gamePages)
      .values({ gameId, hash: '', failedAt })
      .onConflictDoUpdate({ target: gamePages.gameId, set: { failedAt } });
    if (!page?.failedAt) return;
    const rows = await db
      .select({ productId: productChecks.productId })
      .from(productChecks)
      .innerJoin(products, eq(products.id, productChecks.productId))
      .where(and(eq(products.gameId, gameId), eq(productChecks.status, 'passed')));
    for (const { productId } of rows) {
      await db.transaction(async (tx) => {
        const now = await lockProduct(tx, productId);
        if (now?.status !== 'passed' || now.overruled.length === 0) return;
        if (now.overruled.includes(UNREACHABLE)) return;
        await suspend(tx, { productId, gameId }, UNREACHABLE);
      });
    }
  }

  /** また開けるようになった。中身が前と同じなら、開けないために止めた品を売り始める。 */
  async function markReachable(gameId: string, hash: string): Promise<void> {
    await savePage(db, gameId, hash);
    const rows = await db
      .select({ productId: productChecks.productId })
      .from(productChecks)
      .innerJoin(products, eq(products.id, productChecks.productId))
      .where(and(eq(products.gameId, gameId), eq(productChecks.reason, UNREACHABLE)));
    for (const { productId } of rows) {
      await db.transaction(async (tx) => {
        const now = await lockProduct(tx, productId);
        if (now?.status !== 'stopped' || now.reason !== UNREACHABLE) return;
        if (now.contentHash !== hash) return;
        await tx
          .update(productChecks)
          .set({ status: 'passed', reason: null })
          .where(eq(productChecks.productId, productId));
        const name = (await latestVersion(tx, productId))?.name ?? '';
        await logCheck(tx, 'system', true, { gameId, productId, name, reason: null });
      });
    }
  }

  async function requireOwnProduct(actor: DeveloperActor, gameId: string, key: string) {
    await requireOwnGame(db, actor.developerId, gameId);
    const product = await db.query.products.findFirst({
      where: and(eq(products.gameId, gameId), eq(products.key, key)),
    });
    if (!product) throw notFound('商品');
    return product;
  }

  return {
    /** 時刻が来た仕事を、すべて片付ける。数十秒ごとに動かす。同時に動かしても、同じものはしない。 */
    async runChecks(): Promise<number> {
      if (!context.checks) return 0;
      await stopOverdue();
      for (let done = 0; ; done += 1) {
        const job = await claim();
        if (!job) return done;
        await work(job);
      }
    },

    /**
     * 1日1回、ゲームのファイルを見に行き、変わっていたら見直しを頼む。ここでは AI を使わない。
     * restMs より前に見たゲームだけを見るので、途中で止まっても、続きから動かせる。
     */
    async watchPages({ restMs = DAY / 2 }: { restMs?: number } = {}): Promise<void> {
      const { checks } = context;
      if (!checks) return;
      const rows = await db
        .selectDistinct({ gameId: products.gameId })
        .from(products)
        .innerJoin(productChecks, eq(productChecks.productId, products.id))
        .leftJoin(gamePages, eq(gamePages.gameId, products.gameId))
        .where(
          and(
            ...[eq(products.active, true), isNotNull(productChecks.checkedAt)],
            // 開けなかったときも、次は同じだけ時間をおく。
            or(
              isNull(gamePages.gameId),
              lte(
                sql`greatest(${gamePages.seenAt}, ${gamePages.failedAt})`,
                new Date(Date.now() - restMs),
              ),
            ),
          ),
        );
      for (const { gameId } of rows) {
        const url = await siteOf(gameId);
        const files = url && (await collectFiles(fetchFile, url, sdkUrl).catch(() => null));
        if (!files) {
          if (url) await markUnreachable(gameId);
          continue;
        }
        await markReachable(gameId, files.hash);
        const targets = await loadTargets(db, checks, gameId);
        const changed = targets.some(({ row, idle }) => row?.contentHash !== files.hash && !idle);
        if (changed) await requestCheck(db, context, gameId, 'page');
      }
    },

    /** 開発者が見る、品ごとの結果。確かめない設定なら null。 */
    async viewChecks(gameId: string): Promise<Record<string, ProductCheckView> | null> {
      if (!context.checks) return null;
      const site = await siteOf(gameId);
      const tested = await testedProducts(db, gameId);
      const [job] = await db
        .select()
        .from(gameChecks)
        .where(
          and(eq(gameChecks.gameId, gameId), inArray(gameChecks.status, ['waiting', 'running'])),
        )
        .limit(1);
      const rows = await db
        .select({ product: products, row: productChecks })
        .from(products)
        .leftJoin(productChecks, eq(productChecks.productId, products.id))
        .where(eq(products.gameId, gameId));
      const views = rows.map(async ({ product, row }): Promise<[string, ProductCheckView]> => {
        const current = await describe(db, gameId, product.id, row?.hint ?? null);
        const same = row !== null && row.promise === current?.promise;
        const state = (): ProductCheckView['state'] => {
          if (same && row.status === 'passed') return 'passed';
          // 直し方があるなら、運営が見ている間も見せる。
          const isFixable = same && row.status === 'stopped' && row.reason !== UNREVIEWED;
          if (row?.reviewSince && !(isFixable && row.reviewCause === 'broken_after_person')) {
            return 'review';
          }
          if (!tested.has(product.id)) return 'untested';
          if (!site) return 'no_site';
          if (same && row.status === 'stopped') return 'broken';
          return same && row.reason === 'needs_hint' ? 'hint' : 'waiting';
        };
        const view = {
          ...{ state: state(), reason: same ? row.reason : null, item: same ? row.item : null },
          note: (row?.note ?? shownCause(row?.reviewCause)) as ProductCheckView['note'],
          hasPassed: row?.passedAt != null,
          inReview: row?.reviewSince != null,
          pending: job !== undefined,
          checkedAt: row?.checkedAt?.toISOString() ?? null,
        };
        return [product.key, view];
      });
      return Object.fromEntries(await Promise.all(views));
    },

    /** 直したので、もう一度確かめてほしい。同じ中身なら、前の結果のまま変わらない。 */
    async recheckProduct(actor: DeveloperActor, gameId: string, key: string): Promise<void> {
      settings();
      const { id } = await requireOwnProduct(actor, gameId, key);
      const asked = { note: null, askedAt: new Date() };
      await db.update(productChecks).set(asked).where(eq(productChecks.productId, id));
      await requestCheck(db, context, gameId, 'developer');
    },

    /** AI が動きを確かめきれなかった品に、開発者が確かめ方を書く。 */
    async setCheckHint(
      actor: DeveloperActor,
      gameId: string,
      key: string,
      hint: string,
    ): Promise<void> {
      settings();
      const { id: productId } = await requireOwnProduct(actor, gameId, key);
      await db.transaction(async (tx) => {
        const row = await lockProduct(tx, productId);
        // 売っている品の確かめ方を変えると、確かめ直す間、売れなくなってしまう。
        if (row?.reason !== 'needs_hint') {
          throw new ServiceError('conflict', 'この品は、いま確かめ方を書く必要はありません');
        }
        await tx.update(productChecks).set({ hint }).where(eq(productChecks.productId, productId));
        await requestCheck(tx, context, gameId, 'developer');
      });
    },

    /** 止められた品について、開発者が「動いています」と返す。人が見るまで、止めたままにする。 */
    async objectToCheck(actor: DeveloperActor, gameId: string, key: string): Promise<void> {
      settings();
      const { id: productId } = await requireOwnProduct(actor, gameId, key);
      await db.transaction(async (tx) => {
        const row = await lockProduct(tx, productId);
        if (row?.status !== 'stopped')
          throw new ServiceError('conflict', 'この品は止まっていません');
        if (row.reviewSince) return;
        await askOperator(tx, productId, 'developer_objects');
        await record(tx, {
          ...{ actor: actorOf(actor), action: 'product.check_objected', gameId },
          developerId: actor.developerId,
          detail: { product: key },
        });
      });
    },

    /** 自動で決められなかった品を、運営が決める。ページが変わるまで、この結果を使う。 */
    async decideCheck(productId: string, sell: boolean, by: OperatorAction): Promise<void> {
      settings();
      await db.transaction(async (tx) => {
        const row = await lockProduct(tx, productId);
        if (!row?.reviewSince) throw notFound('確認待ちの品');
        const [found] = await tx
          .select({ product: products, hash: gamePages.hash })
          .from(products)
          .leftJoin(gamePages, eq(gamePages.gameId, products.gameId))
          .where(eq(products.id, productId));
        if (!found) throw notFound('商品');
        const { gameId } = found.product;
        const current = await describe(tx, gameId, productId, row.hint);
        if (!current) throw notFound('商品');
        const known = row.reason === UNREVIEWED ? null : row.reason;
        const reason = sell ? null : (known ?? 'operator');
        await tx
          .update(productChecks)
          .set({
            ...{ status: sell ? 'passed' : 'stopped', reason, note: null },
            ...{ promise: current.promise, contentHash: found.hash ?? row.contentHash },
            ...{ checkedAt: new Date(), reviewSince: null, reviewCause: null, askedAt: null },
            reviewBy: null,
            overruled: sell ? nowOverruled(row) : [],
            ...(sell ? { passedAt: new Date() } : {}),
          })
          .where(eq(productChecks.productId, productId));
        await answerReports(tx, productId, sell ? 'works' : 'broken', new Date());
        const { name } = current.product;
        await logCheck(tx, operatorActor(by), sell, { gameId, productId, name, reason: by.reason });
        if (sell || row.status === 'stopped') return;
        await postToDeveloper(
          tx,
          gameId,
          (gameName) => ({
            ...{ kind: 'item_broken', gameName, name, reason: reason ?? 'operator' },
            selling: row.status === 'passed',
          }),
          `item_broken:${productId}:${Date.now()}`,
        );
      });
    },

    /** 運営が、もう一度自動で確かめさせる。中身が同じでも、前の結果は使わない。 */
    async repeatCheck(productId: string, by: OperatorAction): Promise<void> {
      settings();
      await db.transaction(async (tx) => {
        await lockProduct(tx, productId);
        const [row] = await tx
          .update(productChecks)
          .set({ contentHash: null })
          .where(eq(productChecks.productId, productId))
          .returning();
        const version = await latestVersion(tx, productId);
        const product = await tx.query.products.findFirst({ where: eq(products.id, productId) });
        if (!row || !product) throw notFound('商品');
        const { gameId } = product;
        await requestCheck(tx, context, gameId, 'developer');
        const game = await tx.query.games.findFirst({ where: eq(games.id, gameId) });
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'product.check_repeated', gameId },
          ...{ developerId: game?.developerId ?? null, subjectId: productId },
          detail: { name: version?.name ?? '', reason: by.reason },
        });
      });
    },

    /** カードで買った本人が「使えない」と知らせる。別の人からも届いていれば、すぐに見直す。 */
    async reportOrder(userId: string, orderId: string): Promise<void> {
      const { reporters } = settings();
      const urgent = await db.transaction(async (tx) => {
        const [row] = await tx
          .select({ order: orders, productId: productVersions.productId, gameId: products.gameId })
          .from(orders)
          .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
          .innerJoin(products, eq(products.id, productVersions.productId))
          .where(and(eq(orders.id, orderId), eq(orders.userId, userId)));
        if (!row) throw notFound('注文');
        const { order, productId, gameId } = row;
        if (!canReport(order)) {
          throw new ServiceError('conflict', 'この購入については、知らせることができません');
        }
        // 同時に届いた2件が、互いを見落とさないようにする。
        const product = await lockProduct(tx, productId);
        const added = await tx
          .insert(itemReports)
          .values({ orderId, productId, userId })
          .onConflictDoNothing()
          .returning();
        if (added.length === 0) return null;
        const waiting = await countReporters(tx, settings(), productId);
        if (waiting < reporters) return null;
        // 人が通した品は、自動では正しく判断できない。見直しを待たず、期限を付けて人に回す。
        if (product?.status !== 'passed' || product.overruled.length === 0) {
          await requestCheck(tx, context, gameId, 'reports');
          return null;
        }
        const until = earlier(product.reviewBy, reviewBy('reported'));
        await tx
          .update(productChecks)
          .set({
            reviewSince: product.reviewSince ?? new Date(),
            ...{ reviewCause: product.reviewCause ?? 'reported', reviewBy: until },
          })
          .where(eq(productChecks.productId, productId));
        const isNews = product.reviewBy?.getTime() !== until?.getTime();
        return until && isNews ? { gameId, productId, until } : null;
      });
      if (urgent) await onOperatorAlert({ kind: 'check_urgent', ...urgent });
    },

    /** 届いている「使えない」を、運営がまとめて片付ける。返金するか、動いていたと伝える。 */
    async settleReports(productId: string, refund: boolean, by: OperatorAction): Promise<void> {
      settings();
      const open = await db
        .select({ report: itemReports, status: orders.status })
        .from(itemReports)
        .innerJoin(orders, eq(orders.id, itemReports.orderId))
        .where(and(eq(itemReports.productId, productId), eq(itemReports.status, 'open')))
        .orderBy(asc(itemReports.createdAt));
      if (open.length === 0) throw notFound('「使えない」の知らせ');
      const [found] = await db
        .select({ gameId: games.id, gameName: games.name, developerId: games.developerId })
        .from(products)
        .innerJoin(games, eq(games.id, products.gameId))
        .where(eq(products.id, productId));
      if (!found) throw notFound('商品');
      const { gameId, gameName, developerId } = found;
      const name = (await latestVersion(db, productId))?.name ?? '';
      for (const { report, status } of open) {
        // 途中で決済会社につながらなくなっても、済んだ分はもう一度頼まない。
        if (refund && status === 'paid') await requestRefund(report.orderId, by);
        await db.transaction(async (tx) => {
          const [updated] = await tx
            .update(itemReports)
            .set({
              ...{ status: refund ? 'refunded' : 'closed', settledAt: new Date() },
              verdict: refund ? 'broken' : 'works',
            })
            .where(and(eq(itemReports.orderId, report.orderId), eq(itemReports.status, 'open')))
            .returning();
          if (!updated || refund) return;
          const { orderId, userId } = report;
          await post(
            tx,
            userId,
            { kind: 'report_closed', gameName, name, orderId },
            `report_closed:${orderId}`,
          );
        });
      }
      if (!refund) {
        // 「動いている」と決めたので、同じ知らせのために付けた期限も外す。
        await db
          .update(productChecks)
          .set({ reviewSince: null, reviewCause: null, reviewBy: null })
          .where(
            and(eq(productChecks.productId, productId), eq(productChecks.reviewCause, 'reported')),
          );
      }
      await record(db, {
        ...{ actor: operatorActor(by), action: 'product.reports_settled', gameId, developerId },
        subjectId: productId,
        detail: { name, refund, count: open.length, reason: by.reason },
      });
    },
  };
}

interface Target {
  productId: string;
  gameId: string;
  gameName: string;
  product: CheckedProduct;
  promise: string;
  row: CheckRow | null;
  /** 「使えない」が続いて、まだ見直していない。 */
  reported: boolean;
  /** しばらく、売れも確かめもしていない。 */
  idle: boolean;
}

/** 開発者がテスト購入まで済ませた、売っている商品。 */
async function loadTargets(db: Database, options: CheckOptions, gameId: string): Promise<Target[]> {
  const tested = await testedProducts(db, gameId);
  const rows = await db
    .select({ product: products, row: productChecks, gameName: games.name })
    .from(products)
    .innerJoin(games, eq(games.id, products.gameId))
    .leftJoin(productChecks, eq(productChecks.productId, products.id))
    .where(and(eq(products.gameId, gameId), eq(products.active, true)))
    .orderBy(asc(products.createdAt), asc(products.key));
  const quiet = new Date(Date.now() - options.idleDays * DAY);
  const targets = await Promise.all(
    rows
      .filter(({ product }) => tested.has(product.id))
      .map(async ({ product: { id: productId }, row, gameName }) => {
        const current = await describe(db, gameId, productId, row?.hint ?? null);
        if (!current) return null;
        const reporters = row?.reviewSince ? 0 : await countReporters(db, options, productId);
        const idle =
          row?.checkedAt != null &&
          row.checkedAt < quiet &&
          ((await lastSoldAt(db, productId)) ?? quiet) <= quiet;
        return {
          ...{ productId, gameId, gameName, row, idle, ...current },
          reported: reporters >= options.reporters,
        };
      }),
  );
  return targets.filter((target) => target !== null);
}

/** 1回で見る分。1つだけで目安を超えるガチャも、1つは見る。 */
function firstBatch(due: Target[]): Target[] {
  let trials = 0;
  const batch = due.filter(({ product }) => (trials += trialsFor(product)) <= TRIALS_PER_JOB);
  return batch.length > 0 ? batch : due.slice(0, 1);
}

const productKeys = async (db: Database, gameId: string) =>
  (await db.query.products.findMany({ where: eq(products.gameId, gameId) })).map(({ key }) => key);

/** 人が見ているわけのうち、開発者に伝えると役に立つもの。指図の文を見つけたことは伝えない。 */
const shownCause = (cause: string | null | undefined) =>
  cause && ['too_large', 'unseen_parts', 'page_unreachable'].includes(cause) ? cause : null;

/** 確かめる材料と、その指紋。値段と、ガチャの回数や割合は、動きと関係がないので入れない。 */
async function describe(
  db: Database | Transaction,
  gameId: string,
  productId: string,
  hint: string | null,
): Promise<{ product: CheckedProduct; promise: string } | null> {
  const row = await db.query.products.findFirst({ where: eq(products.id, productId) });
  const version = row && (await latestVersion(db, productId));
  if (!version) return null;
  const { definition, name } = version;
  const parts =
    definition.kind === 'grant'
      ? definition.grants.map(({ itemId, quantity }) => ({ itemId, count: quantity }))
      : definition.odds.map(({ itemId }) => ({ itemId, count: 1 }));
  const names = await loadItemNames(
    db,
    gameId,
    parts.map(({ itemId }) => itemId),
  );
  const items = parts.map(({ itemId, count }) => {
    const { key, name: label } = names.get(itemId) ?? { key: itemId, name: itemId };
    return { id: key, name: label, count };
  });
  const product = { id: row.key, name, kind: definition.kind, items, hint };
  const sorted = [...items].sort((a, b) => (a.id < b.id ? -1 : 1));
  const promise = createHash('sha256')
    .update(JSON.stringify([name, definition.kind, sorted, hint]))
    .digest('hex');
  return { product, promise };
}

/** 開発者自身のテスト購入が通った商品。 */
async function testedProducts(db: Database, gameId: string): Promise<Set<string>> {
  const rows = await db
    .selectDistinct({ productId: productVersions.productId })
    .from(orders)
    .innerJoin(players, eq(players.id, orders.playerId))
    .innerJoin(games, eq(games.id, players.gameId))
    .innerJoin(developers, eq(developers.id, games.developerId))
    .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
    .where(
      and(
        ...[eq(games.id, gameId), eq(orders.isTest, true), eq(orders.status, 'paid')],
        eq(orders.userId, developers.userId),
      ),
    );
  return new Set(rows.map(({ productId }) => productId));
}

async function lastSoldAt(db: Database, productId: string): Promise<Date | null> {
  const [row] = await db
    .select({ at: max(orders.paidAt) })
    .from(orders)
    .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
    .where(and(eq(productVersions.productId, productId), eq(orders.isTest, false)));
  return row?.at ?? null;
}

/** まだ見直していない「使えない」を送った人の数。動く品に何度も送ってきた人は数えない。 */
async function countReporters(
  db: Database | Transaction,
  { falseReports }: CheckOptions,
  productId: string,
): Promise<number> {
  const latest = db
    .select({
      userId: itemReports.userId,
      verdict: itemReports.verdict,
      place:
        sql<number>`row_number() over (partition by ${itemReports.userId} order by ${itemReports.createdAt} desc)`.as(
          'place',
        ),
    })
    .from(itemReports)
    .where(isNotNull(itemReports.verdict))
    .as('latest');
  const doubted = db
    .select({ userId: latest.userId })
    .from(latest)
    .where(lte(latest.place, falseReports))
    .groupBy(latest.userId)
    .having(sql`count(*) >= ${falseReports} and bool_and(${latest.verdict} = 'works')`);
  const [row] = await db
    .select({ people: countDistinct(itemReports.userId) })
    .from(itemReports)
    .where(
      and(
        ...[eq(itemReports.productId, productId), eq(itemReports.status, 'open')],
        ...[isNull(itemReports.verdict), sql`${itemReports.userId} not in ${doubted}`],
      ),
    );
  return row?.people ?? 0;
}

/** 商品の行を押さえてから、結果の行を読む。行がまだないときも、ほかの処理と順番になる。 */
async function lockProduct(tx: Transaction, productId: string): Promise<CheckRow | undefined> {
  await tx
    .select({ id: products.id })
    .from(products)
    .where(eq(products.id, productId))
    .for('no key update');
  return tx.query.productChecks.findFirst({ where: eq(productChecks.productId, productId) });
}

/** 見直しの結果を、始めるまでに届いていた「使えない」に書く。同じ知らせで、もう一度見直さないようにする。 */
const answerReports = (
  tx: Transaction,
  productId: string,
  verdict: 'works' | 'broken',
  before: Date,
) =>
  tx
    .update(itemReports)
    .set({ verdict })
    .where(
      and(
        ...[eq(itemReports.productId, productId), isNull(itemReports.verdict)],
        lte(itemReports.createdAt, before),
      ),
    );

const earlier = (a: Date | null | undefined, b: Date | null): Date | null =>
  a && b ? new Date(Math.min(a.getTime(), b.getTime())) : (a ?? b);

/** 人がいま退けた判断を、前に退けたものに足す。 */
const nowOverruled = ({ overruled, reason, reviewCause }: CheckRow): string[] => [
  ...new Set([
    ...overruled,
    ...(reason && reason !== UNREVIEWED ? [reason] : []),
    ...(reviewCause ? [reviewCause] : []),
  ]),
];

async function askOperator(
  db: Database | Transaction,
  productId: string,
  reviewCause: string,
): Promise<void> {
  const values = { reviewSince: new Date(), reviewCause };
  await db
    .insert(productChecks)
    .values({ productId, ...values })
    .onConflictDoUpdate({ target: productChecks.productId, set: values });
}

const savePage = (db: Database, gameId: string, hash: string) => {
  const values = { hash, seenAt: new Date(), failedAt: null };
  return db
    .insert(gamePages)
    .values({ gameId, ...values })
    .onConflictDoUpdate({ target: gamePages.gameId, set: values });
};

async function spentThisMonth(db: Database): Promise<number> {
  const [row] = await db
    .select({ total: sql`coalesce(sum(${gameChecks.cost}), 0)`.mapWith(Number) })
    .from(gameChecks)
    .where(gte(gameChecks.reviewedAt, monthStart()));
  return row?.total ?? 0;
}

async function logCheck(
  tx: Transaction,
  actor: string,
  passed: boolean,
  {
    gameId,
    productId,
    ...detail
  }: { gameId: string; productId: string; name: string; reason: string | null },
): Promise<void> {
  const game = await tx.query.games.findFirst({ where: eq(games.id, gameId) });
  await record(tx, {
    ...{ actor, action: passed ? 'product.check_passed' : 'product.check_stopped', gameId, detail },
    ...{ developerId: game?.developerId ?? null, subjectId: productId },
  });
}

/** カードで買って、いまも持っている品だけ。テスト購入とコインは、ここに入らない。 */
export const canReport = ({ kind, status, payWith, isTest }: typeof orders.$inferSelect) =>
  kind === 'product' && status === 'paid' && payWith === 'direct' && !isTest;

/** 動くと確かめるまで、本物のお金では売らない。売れるなら null。遊ぶ人にも、そのまま見せる。 */
export async function whyUnproven(
  db: Database | Transaction,
  { checks }: Pick<CoreContext, 'checks'>,
  gameId: string,
  productId: string,
): Promise<string | null> {
  if (!checks) return null;
  const row = await db.query.productChecks.findFirst({
    where: eq(productChecks.productId, productId),
  });
  const current = await describe(db, gameId, productId, row?.hint ?? null);
  const name = current?.product.name ?? '';
  if (row?.status === 'stopped') {
    return `「${name}」は、正しく動かないことが分かったので、いま販売を止めています`;
  }
  if (row?.status !== 'passed') return `「${name}」は、まだ売っていません`;
  return row.promise === current?.promise
    ? null
    : `「${name}」は、内容が変わったので確かめています。しばらくしてから、もう一度お試しください`;
}

export async function requireProven(...args: Parameters<typeof whyUnproven>): Promise<void> {
  const reason = await whyUnproven(...args);
  if (reason) throw new ServiceError('not_for_sale', reason);
}

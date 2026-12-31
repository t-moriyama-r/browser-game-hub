import { createHash } from 'node:crypto';
import {
  and,
  asc,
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
  risksOf,
  risksOnPage,
  lookAtLocked,
  openAll,
  trialsFor,
  inspect,
  readable,
  KEPT_AFTER_REFUND,
  type CheckedProduct,
  type Finding,
  type ForbiddenReason,
  type GameFiles,
  type Risk,
} from '@game-api/checks';
import {
  isForbidden,
  reportSymptoms,
  type ProductCheckView,
  type Words,
} from '@game-api/contracts';
import { LOCKED } from '@game-api/contracts/locked';
import {
  schema,
  type AuditAction,
  type Database,
  type OperatorAlert,
  type Transaction,
} from '@game-api/db';
import {
  actorOf,
  operatorActor,
  record,
  type DeveloperActor,
  type OperatorAction,
} from './audit.ts';
import { dayStart, monthStart } from './calendar.ts';
import { latestVersion } from './catalog.ts';
import { requestCheck, reviewsToday } from './check-queue.ts';
import {
  askUrgently,
  describe,
  isUseless,
  lockProduct,
  logCheck,
  tellBroken,
  tellBuyers,
  type CheckRow,
  type StopNote,
} from './check-records.ts';
import type { CheckOptions, CoreContext, StepOptions } from './context.ts';
import { requireOwnGame } from './developers.ts';
import { ServiceError, notFound, one } from './errors.ts';
import { hasUnreadKeys, type ItemKeyStore } from './item-keys.ts';
import { requireRecheck } from './limits.ts';
import { postToDeveloper } from './mails.ts';
import { isLocalhost } from './origins.ts';
import { createFileFetcher } from './page-fetcher.ts';
import { restoreShare } from './refunds.ts';
import { clock, isWaitingForFiles, oldFiles } from './old-files.ts';
import { answerByPerson, answerReports } from './reports.ts';
import { sdkUrlsOf } from './sdk-tag.ts';
import { askFor, sendAsked } from './errands.ts';

const {
  developers,
  gameChecks,
  gameOrigins,
  gamePages,
  games,
  itemReports,
  items,
  orders,
  players,
  productChecks,
  products,
  productVersions,
} = schema;

type Job = typeof gameChecks.$inferSelect;

/** 1回の仕事でゲームを開く回数の目安。超える分の商品は、続きの仕事に回す。 */
const TRIALS_PER_JOB = 90;
/** 確かめられなかったときに、次に試すまでの分。使い切ったら、人が見る。 */
const RETRY_MINUTES = [10, 60];
/** 途中で落ちたとみなすまでの分。ゲームを動かすのは1回10分までで、2回に分けて動かす。ファイルを見るのに、別に1分ほどかかる。 */
const LEASE_MINUTES = 27;
/** 1つの品で見張るファイルの数。場所はゲームのページが決めるので、限りを付ける。 */
const MAX_WATCHED = 40;
const NEAR_BUDGET = 0.8;
/** 人が見ていないだけの品と、ページを開けないだけの品。どちらも、コードの直し方はない。 */
const UNREVIEWED = 'unreviewed';
/** 品の鍵を失くしたので、開発者がファイルを作り直すまで売らない。 */
const KEYS_LOST = 'keys_lost';
const UNREACHABLE = 'page_unreachable';
/** 1つの品について、AI に手がかりとして渡す「使えない」の数。 */
const MAX_NOTES = 5;
/** 売れないと読んだ文を、開発者と運営に見せる長さ。 */
const MAX_FOUND = 60;
/** 1つの品で、1度に覚えておく疑わしい所の数。超えた分は、次の確認でまた止まる。 */
const MAX_SUSPECTS = 50;
const DAY = 24 * 60 * 60 * 1000;
/** 1つのゲームで、公開されたままのファイルを探してよい時間。 */
const MAX_LOOK = 60_000;
/** 売っている品の中身が変わり、自動では決められないとき、人が見るまで売り続けてよい時間。 */
const REVIEW_WITHIN = 3 * DAY;
/** 人が見る期限の、これだけ前になったら、もう一度運営に知らせる。 */
const REMIND_BEFORE = DAY / 4;

/**
 * 買った品が、開発者のゲームで本当に動くかを確かめる。
 * 売り手はこのサービスなので、動かないと分かった品は、本物のお金では売らない。
 */
export function checkService(
  context: CoreContext,
  {
    answerAll,
    lockedKeys,
    settledItems,
    isSettled,
  }: {
    answerAll: () => Promise<void>;
  } & Pick<ItemKeyStore, 'lockedKeys' | 'settledItems' | 'isSettled'>,
) {
  const { db, onOperatorAlert } = context;
  const sdkUrls = sdkUrlsOf(context);
  const settings = () => {
    if (!context.checks) throw new Error('checks are not configured');
    return context.checks;
  };
  const allowLocalhost = context.checks?.includeLocalhost ?? false;
  const fetchFile = context.checks?.fetchFile ?? createFileFetcher({ allowLocalhost });

  const within = () => settings().reviewWithin?.changed ?? REVIEW_WITHIN;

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
    askFor('checks', at);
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
            .onConflictDoUpdate({
              target: productChecks.productId,
              // 中身が同じだと答えたら、頼まれた分は済み。
              set: { note, ...(note === 'same_content' ? { askedAt: null } : {}) },
            }),
        ),
    );

  async function work(job: Job): Promise<void> {
    const { gameId } = job;
    const url = await siteOf(gameId);
    const isWaited = url !== null && (await lookAtOldFiles(gameId, url));
    // 開発者がファイルを差し替えた品は、しばらく売れていなくても見る。
    const cause = isWaited ? 'developer' : job.cause;
    // 途中でやり直しになっても、忘れない。
    if (cause !== job.cause)
      await db.update(gameChecks).set({ cause }).where(eq(gameChecks.id, job.id));
    const found = await targetsOf(gameId);
    let { targets } = found;
    await handOver(found.closed, KEYS_LOST);
    if (!url) await handOver(targets, 'no_site');
    if (!url || targets.length === 0) return void (await finish(job, 'done'));

    let files: GameFiles;
    try {
      files = await collectFiles(fetchFile, url, sdkUrls);
    } catch {
      await setNote(targets, 'page_unreachable');
      return retry(job, targets, 'page_unreachable');
    }
    await markReachable(gameId, files.hash);
    // 開けないために止めていた品が、いま販売に戻ったかもしれない。
    ({ targets } = await targetsOf(gameId));
    const keys = await lockedKeys(gameId);
    const isChanged = ({ row, promise }: Target) =>
      row?.promise !== promise || row.contentHash !== files.hash;
    // 「使えない」が届いた品は、同じ中身でも1回だけ見直す。2回目からは、前の結果で答える。
    const isDue = (target: Target): boolean =>
      isChanged(target)
        ? target.reports.length > 0 ||
          target.row?.askedAt != null ||
          !(cause === 'page' && target.idle)
        : (target.reports.length > 0 && isUntold(target.row, files.hash)) ||
          mayHaveNewFiles(target, keys);
    // 買った人を待たせている品から見る。
    const asked = targets
      .filter(isDue)
      .sort((a, b) => Number(b.reports.length > 0) - Number(a.reports.length > 0));
    for (const target of targets) {
      if (target.reports.length === 0 || isDue(target)) continue;
      const answer = { ...knownAnswer(target.row), hash: files.hash };
      await answerReports(db, theirs(target), answer);
    }
    // 頼まれていない品にまで、「変わっていません」と出さない。
    await setNote(
      targets.filter((target) => target.row?.askedAt && !isDue(target)),
      'same_content',
    );
    // 売ってよい品かは、動かす前に見る。止めた品は、人が「売ってよい」と決めてから動かす。
    // AI は使わないので、急がない品も、変わっていれば見る。
    const page = risksOnPage(files.code);
    const due: Target[] = [];
    const at = { hash: files.hash, jobId: job.id };
    for (const target of targets) {
      const { row, productId } = target;
      const screened = screenOf(target.promise, files.hash);
      const isStale = row?.status === 'passed' && row.screened !== screened;
      const isAsked = asked.includes(target) || isFixed(target, page);
      if (!isStale && !isAsked) continue;
      const answer = await holdIfDoubtful(target, page, at);
      if (answer === 'held') continue;
      if (isStale && answer !== 'later') {
        await db
          .update(productChecks)
          .set({ screened })
          .where(eq(productChecks.productId, productId));
      }
      if (isAsked) due.push(target);
    }
    due.sort((a, b) => asked.indexOf(a) - asked.indexOf(b));
    if (due.length === 0) return void (await finish(job, 'done'));
    if (!files.isTooLarge && !(await canReview(job, cause !== 'page'))) {
      await setNote(due, 'tomorrow');
      // もう人が見ている品なら、明日の結果を待たせずに、人が答える。
      await handOver(
        due.filter(({ row }) => row?.reviewSince),
        'in_review',
      );
      return putBack(job, dayStart(new Date(), 1), 0);
    }

    // 「使えない」が届いた品があれば、その品だけを先に確かめて答える。残りは続きの仕事に回す。
    const urgent = due.filter(({ reports }) => reports.length > 0);
    const batch = firstBatch(urgent.length > 0 ? urgent : due);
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
          ...{ url, sdkUrls, files },
          products: batch.map(({ product, reports }) => ({
            ...product,
            reports: reports.slice(0, MAX_NOTES),
          })),
          known: await productKeys(db, gameId),
          keys: await lockedKeys(gameId),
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
      if (!finding) continue;
      await apply(target, finding, { ...at, page, startedAt });
    }
    if (due.length > batch.length) {
      await requestCheck(db, context, gameId, cause === 'page' ? cause : 'developer');
    }
    await finish(job, 'done');
    await warnOfBudget(result.cost);
  }

  /**
   * 売っている品の守ったファイルを見て、守る前のままでも公開されているか、いまの鍵で開かなければ、開発者に知らせる。
   * どちらでも販売は止めない。差し替えの途中かもしれず、買った人が使えなければ、届いた「使えない」で確かめ直すか、人に回す。
   * 確かめられなかったものは前の結果のまま残し、次の見回りで見る。
   */
  async function lookAtFiles(
    gameId: string,
    {
      signal,
      onStep,
      then = null,
    }: StepOptions & {
      /** 直っていたら、確かめ直す印を付けるか(mark)、仕事も頼むか(request)。仕事の中で頼むと、終わらなくなることがある。 */
      then?: 'mark' | 'request' | null;
    } = {},
  ): Promise<void> {
    const rows = await db
      .select({ productId: products.id, files: productChecks.lockedFiles })
      .from(productChecks)
      .innerJoin(products, eq(products.id, productChecks.productId))
      .where(
        and(
          ...[eq(products.gameId, gameId), eq(products.active, true)],
          sql`${productChecks.lockedFiles} <> '[]'`,
          // 止めた品も、開かないファイルがあれば、直ったかを見る。
          or(
            ...[eq(productChecks.status, 'passed'), sql`${productChecks.unopened} <> '[]'`],
            eq(productChecks.reviewCause, 'file_unopened'),
          ),
        ),
      );
    const page = rows.length > 0 ? await siteOf(gameId) : null;
    if (!page) return;
    const keys = await lockedKeys(gameId);
    const looked = new Map<string, Awaited<ReturnType<typeof lookAtLocked>>>();
    // 遅いサイトのために、ほかのゲームを待たせない。
    const until = Date.now() + MAX_LOOK;
    const paths = [...new Set(rows.flatMap(({ files }) => files))];
    // 時間が足りないサイトでも、いつかはどれも見るように、始める所を毎回変える。
    const start = Math.floor(Math.random() * paths.length);
    for (const path of [...paths.slice(start), ...paths.slice(0, start)]) {
      if (signal?.aborted || Date.now() > until) break;
      looked.set(path, await lookAtLocked(path, { page, keys, fetchFile }));
      onStep?.();
    }
    // 鍵を作り直して差し替えを待っている品と、この設定ではいまの鍵を読めない品は、ここでは決めない。
    const settled = await settledItems(gameId);
    const isClosed = (path: string): boolean | null => {
      const { isClosed: found = null, item = null } = looked.get(path) ?? {};
      return found && !settled.has(item ?? '') ? null : found;
    };
    for (const { productId } of rows) {
      await db.transaction(async (tx) => {
        const now = await lockProduct(tx, productId);
        if (!now) return;
        const isSelling = now.status === 'passed';
        const exposed = isSelling
          ? now.lockedFiles.filter(
              (path) => looked.get(path)?.isLeftOpen ?? now.exposed.includes(path),
            )
          : now.exposed;
        const unopened = now.lockedFiles.filter(
          (path) => isClosed(path) ?? now.unopened.includes(path),
        );
        await tx
          .update(productChecks)
          .set({ exposed, unopened })
          .where(eq(productChecks.productId, productId));
        // 開かないために人を待っている品が、すべて開くようになった。確かめ直して、期限を外す。
        // なくなっただけのときは、差し替えの途中かもしれないので、頼まれるのを待つ。
        const isFixed =
          now.reviewCause === 'file_unopened' &&
          now.lockedFiles.every((path) => looked.get(path)?.item && isClosed(path) === false);
        if (isFixed && then) {
          await tx
            .update(productChecks)
            .set({ askedAt: clock })
            .where(eq(productChecks.productId, productId));
          if (then === 'request') await requestCheck(tx, context, gameId, 'page');
        }
        if (!isSelling) return;
        const news = [
          { kind: 'file_exposed' as const, files: exposed, before: now.exposed, suffix: '' },
          { kind: 'file_unopened' as const, files: unopened, before: now.unopened, suffix: LOCKED },
        ].filter(({ files, before }) => files.some((path) => !before.includes(path)));
        if (news.length === 0) return;
        const name = (await latestVersion(tx, productId))?.name ?? '';
        for (const { kind, files, suffix } of news) {
          await postToDeveloper(
            tx,
            gameId,
            (gameName) => ({
              kind,
              gameName,
              name,
              files: files.map((path) => `${path}${suffix}`),
            }),
            `${kind}:${productId}:${Date.now()}`,
          );
        }
      });
    }
  }

  /**
   * 確かめる品。鍵を作り直したあと、まだ前の鍵のファイルが残っている品は除く。動かないのは、開発者のせいではない。
   * 前の結果はそのまま残すので、ファイルが新しくなれば、同じ中身のままでまた売れる。
   */
  async function targetsOf(gameId: string): Promise<{ targets: Target[]; closed: Target[] }> {
    const all = await loadTargets(db, settings(), gameId);
    const old = await oldFiles(db, gameId);
    const isClosed = ({ product }: Target) => isWaitingForFiles(product, old);
    return { targets: all.filter((one) => !isClosed(one)), closed: all.filter(isClosed) };
  }

  /**
   * 鍵を作り直した品のファイルが、いまの鍵で開けるようになったかを見る。前の確認でゲームが読んだファイルを、すべて取りに行く。
   * 前の鍵のファイルが1つでも残っているか、開発者がいまの鍵を受け取っていない間は売らない。すべて開ければ、前の結果のまま売り始める。
   * どちらとも言えない品は、開発者が新しい鍵を受け取ってから頼んだときだけ、ふつうの確認をやり直す。
   * やり直す商品があれば true を返す。
   */
  async function lookAtOldFiles(gameId: string, page: string): Promise<boolean> {
    const old = await oldFiles(db, gameId);
    if (old.size === 0) return false;
    const rows = await db
      .select({ productId: products.id, row: productChecks })
      .from(products)
      .innerJoin(productChecks, eq(productChecks.productId, products.id))
      .where(and(eq(products.gameId, gameId), eq(products.active, true)));
    const all = await Promise.all(
      rows.map(async ({ productId, row }) => ({
        ...{ productId, row },
        items: (await describe(db, gameId, productId, row.hint))?.product.items ?? [],
      })),
    );
    const mine = all.filter((one) => isWaitingForFiles(one, old));
    const found = await openAll([...new Set(mine.flatMap(({ row }) => row.lockedFiles))], {
      ...{ page, keys: await lockedKeys(gameId), fetchFile, until: Date.now() + MAX_LOOK },
    });
    /** 品ごとの、まだ新しくなったと言えないファイル。 */
    const notNew = new Map<string, string[]>();
    for (const [name, { id, remadeAt, takenAt, kept }] of old) {
      const own = mine.filter(({ items: parts }) => parts.some((part) => part.id === name));
      const closed = [...found.closed].flatMap(([path, item]) => (item === name ? [path] : []));
      const failed = own.flatMap(({ row }) =>
        row.lockedFiles.filter((path) => found.failed.has(path)),
      );
      // 元に戻した品は、前からのファイルがいまの鍵で開く。間の鍵で作ったファイルを、開発者があとから置くかもしれないので、受け取り直すまで待つ。
      const isProven = takenAt !== null && found.opened.has(name) && failed.length === 0;
      const isAsked = takenAt && own.some(({ row }) => row.askedAt && row.askedAt > takenAt);
      // 立て直しで元に戻すものが残っている間は、開いたファイルが新しい鍵のものとは言えない。
      const isOurs = isSettled(kept);
      if (closed.length > 0 || !isOurs || !(isProven || isAsked)) {
        notNew.set(name, [...new Set([...closed, ...failed])]);
        continue;
      }
      await db.transaction(async (tx) => {
        const [cleared] = await tx
          .update(items)
          .set({ remadeAt: null })
          // 見ている間に、もう一度作り直したかもしれない。
          .where(and(eq(items.id, id), eq(items.remadeAt, remadeAt)))
          .returning();
        if (!cleared || isProven) return;
        const ids = own.map(({ productId }) => productId);
        // ページを開けずに止まっている商品も、開けば確かめずに売り始めるので、同じにする。
        await tx
          .update(productChecks)
          .set({ status: 'waiting', reason: null, contentHash: null })
          .where(
            and(
              inArray(productChecks.productId, ids),
              or(eq(productChecks.status, 'passed'), eq(productChecks.reason, UNREACHABLE)),
            ),
          );
      });
    }
    for (const { productId, row, items: parts } of mine) {
      const isLeft = parts.some(({ id }) => notNew.has(id));
      const files = [...new Set(parts.flatMap(({ id }) => notNew.get(id) ?? []))];
      if (isLeft && !row.askedAt && row.note !== 'old_files') continue;
      await db
        .update(productChecks)
        .set(
          isLeft
            ? { note: 'old_files', oldFiles: files, askedAt: null }
            : { oldFiles: [], ...(row.note === 'old_files' ? { note: null } : {}) },
        )
        .where(eq(productChecks.productId, productId));
    }
    const again = mine.filter(({ items: parts }) => !parts.some(({ id }) => notNew.has(id)));
    const waiting = await db.$count(
      productChecks,
      and(
        ...[eq(productChecks.status, 'waiting'), isNull(productChecks.contentHash)],
        inArray(
          productChecks.productId,
          again.map(({ productId }) => productId),
        ),
      ),
    );
    return waiting > 0;
  }

  /** 自動では確かめられなかったので、届いている「使えない」を人に回す。 */
  async function handOver(targets: Target[], cause: string): Promise<void> {
    for (const target of targets) {
      await answerReports(db, theirs(target), { verdict: 'unsure', cause, hash: null });
    }
  }

  async function retry(job: Job, targets: Target[], reason: string): Promise<void> {
    const wait = RETRY_MINUTES[job.attempts - 1];
    if (wait !== undefined) return putBack(job, new Date(Date.now() + wait * 60_000));
    await finish(job, 'failed');
    await handOver(targets, reason);
    const isSelling = ({ row, promise }: Target) =>
      row?.status === 'passed' && row.promise === promise;
    for (const { productId } of targets.filter(isSelling)) {
      await keepWithLimit(job.gameId, productId, reason);
    }
    // まだ売れない品は、人が見る。
    const stuck = targets.filter(
      (target) => !isSelling(target) && target.row?.status !== 'stopped',
    );
    if (stuck.length === 0 && targets.every(({ reports }) => reports.length === 0)) return;
    for (const target of stuck) {
      const answer = await holdIfDoubtful(target, [], { hash: null, jobId: job.id });
      if (answer !== 'held') await askOperator(db, target.productId, reason);
    }
    await onOperatorAlert({ kind: 'check_failed', gameId: job.gameId, reason });
  }

  /** 思わぬ失敗のあと、まだ結果の出ていない品だけをやり直す。 */
  async function retryAfter(job: Job): Promise<void> {
    const { targets } = await targetsOf(job.gameId);
    const page = await db.query.gamePages.findFirst({ where: eq(gamePages.gameId, job.gameId) });
    const isSettled = ({ row, promise, reports }: Target) =>
      reports.length === 0 &&
      row?.promise === promise &&
      row.contentHash === page?.hash &&
      (row.status !== 'passed' || row.screened === screenOf(promise, page.hash));
    await retry(
      job,
      targets.filter((target) => !isSettled(target)),
      'check_failed',
    );
  }

  /** 売っている品は、確かめられないだけではすぐに止めず、期限を付けて人に回す。人が前に退けたわけなら、そのまま売る。 */
  async function keepWithLimit(gameId: string, productId: string, cause: string): Promise<void> {
    const alert = await db.transaction(async (tx) => {
      const now = await lockProduct(tx, productId);
      if (now?.status !== 'passed' || now.overruled.includes(cause)) return;
      // もう別のわけで人が見ているなら、そのわけと期限のままにする。
      if (now.reviewCause && now.reviewBy) return;
      return askUrgently(tx, now, { gameId, cause, within: within() });
    });
    if (alert) await onOperatorAlert(alert);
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

  /**
   * 名前かページの文が疑わしい品を、人に回す。
   * 売っている品は、ゲームの中の話とも読める文だけなら、売りながら期限を付ける。
   * もう別のわけで人が見ていれば、それが決まってから見る(later)。確かめている間に内容が変わっていたら、何もしない。
   */
  async function holdIfDoubtful(
    target: Target,
    page: Risk[],
    { hash, jobId }: { hash: string | null; jobId: string },
  ): Promise<'held' | 'later' | null> {
    const { productId, gameId, product, promise } = target;
    if (!doubtOf(product, target.row, page)) return null;
    const { answer, alert } = await db.transaction(async (tx) => {
      const now = await lockProduct(tx, productId);
      const current = await describe(tx, gameId, productId, now?.hint ?? null);
      // 見ている間に、人が「売ってよい」と決めたかもしれない。
      const doubt = current?.promise === promise ? doubtOf(product, now, page) : null;
      if (!doubt) return { answer: null };
      if (now?.status === 'passed' && now.promise === promise && !doubt.isSure) {
        const { reviewCause } = now;
        if (reviewCause !== null && !isForbidden(reviewCause)) {
          const alert = now.reviewBy
            ? undefined
            : await askUrgently(tx, now, { gameId, cause: reviewCause, within: within() });
          return { answer: 'later' as const, alert };
        }
        const cause = doubt.reason;
        const suspects = [...new Set([...now.suspects.filter(isOpinion), ...doubt.suspects])];
        await tx
          .update(productChecks)
          .set({ suspects })
          .where(eq(productChecks.productId, productId));
        const alert = await askUrgently(tx, now, { gameId, cause, within: within() });
        return { answer: null, alert };
      }
      return {
        answer: 'held' as const,
        alert: await hold(tx, target, doubt, { hash, jobId, now }),
      };
    });
    if (alert) await onOperatorAlert(alert);
    return answer;
  }

  /** 決まりで売れないかもしれない品を止めて、人に回す。売っていた品なら、運営への知らせを返す。 */
  async function hold(
    tx: Transaction,
    target: Pick<Target, 'productId' | 'gameId' | 'product' | 'promise' | 'reports'>,
    { reason, item, suspects }: Omit<Doubt, 'isSure'>,
    { hash, jobId, now }: { hash: string | null; jobId: string; now: CheckRow | undefined },
  ): Promise<OperatorAlert | undefined> {
    const { productId, gameId, product, promise } = target;
    const selling = now?.status === 'passed' && now.promise === promise;
    const isKnown = now?.status === 'stopped' && now.reason === reason && now.item === item;
    // 動くかどうかは、まだ見ていない。届いている「使えない」は、人が決める。
    await answerReports(tx, theirs(target), { verdict: 'unsure', cause: reason, hash });
    const values = {
      ...{ status: 'stopped' as const, reason, item, suspects, promise, contentHash: hash },
      ...{ checkedAt: new Date(), note: null, askedAt: null, evidence: [], missing: [] },
      ...{ mayKeep: false, reviewSince: now?.reviewSince ?? new Date(), reviewCause: reason },
      ...{ reviewBy: null, ...(isKnown ? {} : { advice: null, byPerson: false }) },
    };
    await tx
      .insert(productChecks)
      .values({ productId, ...values })
      .onConflictDoUpdate({ target: productChecks.productId, set: values });
    if (isKnown) return;
    await logCheck(tx, 'system', false, { gameId, productId, name: product.name, reason });
    await tellBroken(tx, { gameId, productId, reason, item, selling, key: jobId });
    return selling ? { kind: 'check_held', gameId, productId } : undefined;
  }

  /** 確かめた結果を、販売に反映する。確かめている間に内容が変わっていたら、次の仕事に任せる。 */
  async function apply(
    target: Target,
    finding: Finding,
    {
      hash,
      startedAt,
      jobId,
      page,
    }: { hash: string; startedAt: Date; jobId: string; page: Risk[] },
  ): Promise<void> {
    const { productId, gameId, product, promise, reports, row: known } = target;
    const alert = await db.transaction(async (tx) => {
      const now = await lockProduct(tx, productId);
      const hint = now?.hint ?? null;
      if ((await describe(tx, gameId, productId, hint))?.promise !== promise) return;
      // 確かめている間に、鍵を作り直した。前の鍵で見た結果は使わない。
      if (isWaitingForFiles(product, await oldFiles(tx, gameId))) {
        return void (await answerReports(tx, theirs(target), {
          ...{ verdict: 'unsure', cause: KEYS_LOST, hash: null },
        }));
      }
      const selling = now?.status === 'passed' && now.promise === promise;
      /** この仕事の前の見回りで、開かないと分かっているファイル。 */
      const left = now?.unopened ?? [];
      const common = {
        ...{ promise, contentHash: hash, checkedAt: startedAt, note: null, askedAt: null },
        evidence: finding.evidence,
        // ゲームが1つも読まなかったときも、前に見たファイルは見張り続ける。
        ...(finding.locked.length > 0
          ? {
              // 開かないと分かったものは、今回ゲームが読まなくても、直るか消えるまで見張る。
              lockedFiles: [...new Set([...left, ...finding.locked])].slice(0, MAX_WATCHED),
              // 売っている品の分は、見回りがメールと一緒に残す。
              ...(selling ? {} : { unopened: [...new Set([...left, ...finding.unopened])] }),
            }
          : {}),
        missing: finding.verdict === 'broken' ? finding.missing : [],
        ...{ advice: null, byPerson: false },
        mayKeep: finding.verdict === 'works' && finding.mayKeep,
        ...(reports.length > 0 ? { reportedHash: hash } : {}),
        ...{ suspects: [] as string[], screened: screenOf(promise, hash) },
      };
      // 確かめている間に、運営が売らないと決めた。自動の結果では売り始めない。
      if (now && isBanned(now)) {
        if (now.contentHash !== hash) {
          const { reason, item, suspects } = now;
          return hold(...([tx, target, { reason: reason ?? '', item, suspects }] as const), {
            hash,
            jobId,
            now,
          });
        }
        await answerReports(tx, theirs(target), { verdict: 'unsure', cause: 'in_review', hash });
        return;
      }
      const save = (values: Partial<typeof productChecks.$inferInsert>) =>
        tx
          .insert(productChecks)
          .values({ productId, ...common, ...values })
          .onConflictDoUpdate({ target: productChecks.productId, set: { ...common, ...values } });
      const settled = { reviewSince: null, reviewCause: null, reviewBy: null };

      // 人が前に退けたのと同じ判断なら、自動では止めずに、もう一度人が見る。
      const overruled = now?.overruled ?? [];
      const isSame = finding.verdict === 'broken' && overruled.includes(finding.reason);
      // 動かない品は、先に直してもらう。直ったあとの確認で、また見る。
      const { forbidden } = finding;
      const cleared = now?.cleared ?? [];
      const key = forbidden && opinionKey(forbidden, promise, hash);
      const isNew = key !== null && !cleared.includes(key);
      const written = riskIn(product, cleared, page);
      const suspects = [...(isNew ? [key] : []), ...(written?.suspects ?? [])];
      const doubted = isNew ? forbidden : written?.reason;
      // 前のページで人が「売ってよい」と決めた品は、売りながら、期限までにもう一度見る。
      const wasCleared = cleared.some(
        (k) => forbidden && k.startsWith(opinionKey(forbidden, promise)),
      );
      const isLenient = selling && (!isNew || wasCleared);
      if (doubted && !isLenient && (finding.verdict !== 'broken' || isSame)) {
        const item = isNew ? null : (written?.item ?? null);
        return hold(tx, target, { reason: doubted, item, suspects }, { hash, jobId, now });
      }
      // 画面は変わっても、守ったファイルの一部が開かない。全部開くまでは、自動で「動く」と決めない。
      const isAllOpened = finding.isAllOpened && left.length === 0;
      const isPartly = finding.verdict === 'works' && !isAllOpened;
      if (finding.verdict === 'unsure' || isSame || isPartly) {
        const cause =
          finding.verdict === 'unsure'
            ? finding.reason
            : isPartly
              ? 'file_unopened'
              : 'passed_by_person';
        await answerReports(tx, theirs(target), { verdict: 'unsure', cause, hash });
        // 運営の一覧に、前の「動かない」や「動く」を残さない。
        if (isPartly) {
          await tx
            .update(itemReports)
            .set({ verdict: 'unsure' })
            .where(and(eq(itemReports.productId, productId), eq(itemReports.status, 'person')));
        }
        // 売っている品は、動かないと分かったときだけ止める。
        const kept = selling
          ? {}
          : { status: 'waiting' as const, reason: null, item: null, reviewBy: null };
        if (cause === 'not_sure' && !selling && hint === null) {
          await save({ ...kept, reason: 'needs_hint', ...settled });
        } else {
          const reviewSince = now?.reviewSince ?? new Date();
          await save({ ...kept, reviewSince, reviewCause: doubted ?? cause, suspects });
          // 前に動くと分かったのは、前の中身のこと。変わったあとを誰も見ないまま、売り続けることはしない。
          // 「使えない」が届いていれば、答えるときに、もっと短い期限を付ける。
          if (selling && (doubted || reports.length === 0)) {
            return askUrgently(tx, now, { gameId, cause: doubted ?? cause, within: within() });
          }
        }
        return;
      }
      const works = finding.verdict === 'works';
      const reason = works ? null : finding.reason;
      const item = works ? null : finding.item;
      // 人が「動いている」と決めたことのある品は、自動の判断だけでは返金しない。
      // 返金したあとも使えるだけの品なら、買った人は使えている。
      const verdict = reason === KEPT_AFTER_REFUND ? 'works' : finding.verdict;
      const isFirm = verdict === 'works' || overruled.length === 0;
      // 開かないファイルがあれば、「動いています」とは答えず、人に回す。
      const isUnopened = verdict === 'works' && !isAllOpened;
      await answerReports(tx, theirs(target), {
        hash,
        verdict: isFirm && !isUnopened ? verdict : 'unsure',
        cause: isUnopened ? 'file_unopened' : isFirm ? null : 'broken_after_person',
      });
      // 人が見ている分は、運営の一覧に出す結果だけを新しくする。
      await tx
        .update(itemReports)
        .set({ verdict: isUnopened ? 'unsure' : verdict })
        .where(and(eq(itemReports.productId, productId), eq(itemReports.status, 'person')));
      const review =
        !works && overruled.length > 0
          ? { reviewSince: new Date(), reviewCause: 'broken_after_person', reviewBy: null }
          : settled;
      await save({
        ...{ status: works ? 'passed' : 'stopped', reason, item, ...review },
        ...(works ? { passedAt: new Date(), overruled: [] } : {}),
        suspects,
      });
      if (works && selling && doubted) {
        return askUrgently(tx, now, { gameId, cause: doubted, within: within() });
      }
      if (works === selling && known?.reason === reason) return;
      await logCheck(tx, 'system', works, { gameId, productId, name: product.name, reason });
      if (reason === null) return;
      await tellBroken(tx, { gameId, productId, reason, item, selling, key: jobId });
      if (selling && isFirm && verdict === 'broken') await tellBuyers(tx, gameId, productId);
      return;
    });
    if (alert) await onOperatorAlert(alert);
  }

  /** 売っている品を、確かめた結果ではなく、別のわけで止める。 */
  async function suspend(
    tx: Transaction,
    { productId, gameId }: { productId: string; gameId: string },
    reason: typeof UNREVIEWED | typeof UNREACHABLE,
  ): Promise<void> {
    await tx
      .update(productChecks)
      .set({
        ...{ status: 'stopped', reason, item: null, advice: null, byPerson: false },
        // 開けないだけなら、戻ればまた売る。前に付いていた期限は、そのまま残す。
        ...(reason === UNREACHABLE ? {} : { reviewBy: null }),
      })
      .where(eq(productChecks.productId, productId));
    const name = (await latestVersion(tx, productId))?.name ?? '';
    await logCheck(tx, 'system', false, { gameId, productId, name, reason });
    await tellBroken(tx, {
      ...{ gameId, productId, reason, item: null, selling: true },
      key: String(Date.now()),
    });
  }

  /** 期限が近いのに、まだ人が見ていない品を、運営に1回だけ知らせる。期限が付いてすぐには、重ねて知らせない。 */
  async function remindOperator(): Promise<void> {
    const now = Date.now();
    const due = await db
      .update(productChecks)
      .set({ remindedAt: new Date(now) })
      .from(products)
      .where(
        and(
          ...[eq(products.id, productChecks.productId), eq(productChecks.status, 'passed')],
          ...[isNull(productChecks.remindedAt), gt(productChecks.reviewBy, new Date(now))],
          lte(productChecks.reviewBy, new Date(now + REMIND_BEFORE)),
          lte(productChecks.reviewSince, new Date(now - REMIND_BEFORE)),
        ),
      )
      .returning({
        ...{ productId: productChecks.productId, until: productChecks.reviewBy },
        gameId: products.gameId,
      });
    for (const { until, ...item } of due) {
      if (until) await onOperatorAlert({ kind: 'check_due', ...item, until: until.toISOString() });
    }
  }

  /** 売りながら人に回した品のうち、期限までに人が見なかったものを止める。運営の一覧には残す。 */
  async function stopOverdue(): Promise<void> {
    const rows = await db
      .select({ productId: productChecks.productId, gameId: products.gameId })
      .from(productChecks)
      .innerJoin(products, eq(products.id, productChecks.productId))
      .where(and(eq(productChecks.status, 'passed'), lte(productChecks.reviewBy, new Date())));
    for (const row of rows) {
      await db.transaction(async (tx) => {
        const now = await lockProduct(tx, row.productId);
        if (!now?.reviewBy || now.reviewBy > new Date() || now.status !== 'passed') return;
        await suspend(tx, row, UNREVIEWED);
      });
    }
  }

  /**
   * ページを開けなかった。時間をおいて2回続いたら、人が通した品は止め、ほかの品は期限を付けて人に回す。
   * 人が「開けないが動いている」と決めた品は、開けないことでは止めない。
   * 同じ回を2つのワーカーが見に行くことがある。見に行く前に読んだ known から変わっていれば、もう済んだ回として数えない。
   */
  async function markUnreachable(gameId: string, known: PageTimes | null): Promise<void> {
    const isRepeated = await db.transaction(async (tx) => {
      const failedAt = new Date();
      const [first] = await tx
        .insert(gamePages)
        .values({ gameId, hash: '', failedAt })
        .onConflictDoNothing()
        .returning();
      if (first) return false;
      const page = one(
        await tx.select().from(gamePages).where(eq(gamePages.gameId, gameId)).for('update'),
      );
      const isSame = (key: keyof PageTimes) => page[key]?.getTime() === known?.[key]?.getTime();
      if (!known || !isSame('seenAt') || !isSame('failedAt')) return false;
      await tx.update(gamePages).set({ failedAt }).where(eq(gamePages.gameId, gameId));
      return page.failedAt !== null;
    });
    if (!isRepeated) return;
    const rows = await db
      .select({ productId: productChecks.productId })
      .from(productChecks)
      .innerJoin(products, eq(products.id, productChecks.productId))
      .where(and(eq(products.gameId, gameId), eq(productChecks.status, 'passed')));
    for (const { productId } of rows) {
      const isStopped = await db.transaction(async (tx) => {
        const now = await lockProduct(tx, productId);
        if (now?.status !== 'passed' || now.overruled.length === 0) return false;
        if (now.overruled.includes(UNREACHABLE)) return true;
        await suspend(tx, { productId, gameId }, UNREACHABLE);
        return true;
      });
      if (!isStopped) await keepWithLimit(gameId, productId, UNREACHABLE);
    }
  }

  /** また開けるようになった。中身が前と同じなら、開けないために止めた品を売り始め、付けた期限も外す。 */
  async function markReachable(gameId: string, hash: string): Promise<void> {
    await savePage(db, gameId, hash);
    const rows = await db
      .select({ productId: productChecks.productId })
      .from(productChecks)
      .innerJoin(products, eq(products.id, productChecks.productId))
      .where(
        and(
          eq(products.gameId, gameId),
          or(eq(productChecks.reason, UNREACHABLE), eq(productChecks.reviewCause, UNREACHABLE)),
        ),
      );
    for (const { productId } of rows) {
      await db.transaction(async (tx) => {
        const now = await lockProduct(tx, productId);
        if (now?.contentHash !== hash) return;
        if (now.status === 'passed' && now.reviewCause === UNREACHABLE) {
          await tx
            .update(productChecks)
            .set({ reviewSince: null, reviewCause: null, reviewBy: null })
            .where(eq(productChecks.productId, productId));
        }
        if (now.status !== 'stopped' || now.reason !== UNREACHABLE) return;
        await tx
          .update(productChecks)
          .set({
            ...{ status: 'passed', reason: null },
            // 別のわけで人が見ている途中なら、そのわけと期限は残す。
            ...(now.reviewCause === UNREACHABLE
              ? { reviewSince: null, reviewCause: null, reviewBy: null }
              : {}),
          })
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
    /**
     * 時刻が来た仕事を、すべて片付ける。頼まれたときと、見回りのときに動かす。同時に動かしても、同じものはしない。
     * signal が止まったら、いまの1つを終えて戻る。
     */
    async runChecks({ signal, onStep }: StepOptions = {}): Promise<number> {
      if (!context.checks) return 0;
      await remindOperator();
      await stopOverdue();
      const failures: unknown[] = [];
      for (let done = 0; ; done += 1) {
        const job = signal?.aborted ? null : await claim();
        if (!job) {
          await answerAll();
          if (failures.length > 0) throw new AggregateError(failures, 'some checks failed');
          return done;
        }
        const look = (then: 'mark' | null = null) =>
          lookAtFiles(job.gameId, {
            then,
            ...(signal && { signal }),
            ...(onStep && { onStep }),
          }).catch((error: unknown) => failures.push(error));
        // 前の見回りのあとで、ファイルが開かなくなったか、直ったかもしれない。いまの様子で決める。
        await look('mark');
        await work(job).catch(async (error: unknown) => {
          // 1つのゲームでうまくいかなくても、残りは続ける。何度もだめなら、人に回る。
          failures.push(error);
          await retryAfter(job).catch(async (another: unknown) => {
            failures.push(another);
            await onOperatorAlert({
              ...{ kind: 'check_failed', gameId: job.gameId, reason: 'check_failed' },
            });
          });
        });
        onStep?.();
        // ほかの仕事が残っていても、買った人への答えは待たせない。
        await answerAll().catch((error: unknown) => failures.push(error));
        await sendAsked();
        await look();
        await sendAsked();
      }
    },

    /**
     * 1日1回、ゲームのファイルを見に行き、変わっていたら見直しを頼む。ここでは AI を使わない。
     * restMs より前に見たゲームだけを見るので、途中で止まっても、続きから動かせる。
     */
    async watchPages({
      restMs = DAY / 2,
      signal,
      onStep,
    }: StepOptions & { restMs?: number } = {}): Promise<void> {
      const { checks } = context;
      if (!checks) return;
      const rows = await db
        .selectDistinct({
          gameId: products.gameId,
          known: { seenAt: gamePages.seenAt, failedAt: gamePages.failedAt },
        })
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
      const failures: unknown[] = [];
      for (const { gameId, known } of rows) {
        if (signal?.aborted) return;
        onStep?.();
        const url = await siteOf(gameId);
        const files = url && (await collectFiles(fetchFile, url, sdkUrls).catch(() => null));
        if (!files) {
          if (url) await markUnreachable(gameId, known);
          continue;
        }
        await markReachable(gameId, files.hash);
        const isWaited = await lookAtOldFiles(gameId, url).catch((error: unknown) => {
          failures.push(error);
          return false;
        });
        const { targets } = await targetsOf(gameId);
        // しばらく売れていない品も、疑わしい文がないかだけは見る。AI は使わない。
        const changed = targets.some(({ row, idle, promise }) =>
          idle
            ? row?.status === 'passed' && row.screened !== screenOf(promise, files.hash)
            : row?.contentHash !== files.hash ||
              (row.status === 'passed' && row.screened !== screenOf(promise, files.hash)),
        );
        if (isWaited) await requestCheck(db, context, gameId, 'developer');
        else if (changed) await requestCheck(db, context, gameId, 'page');
        await sendAsked();
        // 1つのゲームでうまくいかなくても、残りは続ける。
        await lookAtFiles(gameId, {
          then: 'request',
          ...(signal && { signal }),
          ...(onStep && { onStep }),
        }).catch((error: unknown) => failures.push(error));
      }
      if (failures.length > 0) throw new AggregateError(failures, 'some games failed');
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
      const waiting = await db
        .selectDistinct({ productId: itemReports.productId })
        .from(itemReports)
        .innerJoin(products, eq(products.id, itemReports.productId))
        .where(and(eq(products.gameId, gameId), eq(itemReports.status, 'person')));
      const reported = new Set(waiting.map(({ productId }) => productId));
      const old = await oldFiles(db, gameId);
      const views = rows.map(async ({ product, row }): Promise<[string, ProductCheckView]> => {
        const current = await describe(db, gameId, product.id, row?.hint ?? null);
        const same = row !== null && row.promise === current?.promise;
        const state = (): ProductCheckView['state'] => {
          if (same && row.status === 'passed') return 'passed';
          // 直し方があるなら、運営が見ている間も見せる。
          const isFixable = same && row.status === 'stopped' && row.reason !== UNREVIEWED;
          const isShown =
            row?.reviewCause === 'broken_after_person' || isForbidden(row?.reviewCause);
          if (row?.reviewSince && !(isFixable && isShown)) {
            return 'review';
          }
          if (!tested.has(product.id)) return 'untested';
          if (!site) return 'no_site';
          if (same && row.status === 'stopped') return 'broken';
          return same && row.reason === 'needs_hint' ? 'hint' : 'waiting';
        };
        const view = {
          ...{ state: state(), reason: same ? row.reason : null, item: same ? row.item : null },
          advice: same ? row.advice : null,
          byPerson: same && row.byPerson,
          mayKeep: same && row.status === 'passed' && row.mayKeep && !row.keepDismissedAt,
          exposed: row?.exposed ?? [],
          unopened: (row?.unopened ?? []).map((path) => `${path}${LOCKED}`),
          note: ((row?.note === 'old_files' ? null : row?.note) ??
            shownCause(row?.reviewCause)) as ProductCheckView['note'],
          oldFiles: [],
          hasPassed: row?.passedAt != null,
          inReview: row?.reviewSince != null,
          pending: job !== undefined,
          startsAt: job?.status === 'waiting' ? job.nextAttemptAt.toISOString() : null,
          until: same && row.status === 'passed' ? (row.reviewBy?.toISOString() ?? null) : null,
          untilCause: !row?.reviewBy ? null : reported.has(product.id) ? 'reported' : 'changed',
          checkedAt: row?.checkedAt?.toISOString() ?? null,
        } satisfies ProductCheckView;
        if (!current || !isWaitingForFiles(current.product, old)) return [product.key, view];
        // ほかのわけで止まっていても、先にファイルを作り直してもらう。そのわけは、済んだあとに見せる。
        const stopped = {
          ...{ state: 'broken' as const, reason: KEYS_LOST, item: null, advice: null },
          ...{ byPerson: false, mayKeep: false, inReview: false, until: null, untilCause: null },
          note: row?.note === 'old_files' ? ('old_files' as const) : null,
          oldFiles: (row?.oldFiles ?? []).map((path) => `${path}${LOCKED}`),
        };
        return [product.key, { ...view, ...stopped }];
      });
      return Object.fromEntries(await Promise.all(views));
    },

    /** 直したので、もう一度確かめてほしい。同じ中身なら、守ったファイルのある商品のほかは、前の結果のまま変わらない。 */
    async recheckProduct(actor: DeveloperActor, gameId: string, key: string): Promise<void> {
      settings();
      const { id } = await requireOwnProduct(actor, gameId, key);
      await requireRecheck(context, gameId);
      // 鍵を受け取った時刻と比べるので、データベースの時計にそろえる。
      const asked = { note: null, askedAt: clock };
      await db
        .insert(productChecks)
        .values({ productId: id, ...asked })
        .onConflictDoUpdate({ target: productChecks.productId, set: asked });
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
      // 行を押さえる前に数える。押さえたまま別の接続を待つと、互いに待ち合って止まる。
      await requireRecheck(context, gameId);
      await db.transaction(async (tx) => {
        const row = await lockProduct(tx, productId);
        // 売っている品の確かめ方を変えると、確かめ直す間、売れなくなってしまう。
        if (row?.reason !== 'needs_hint') {
          throw new ServiceError('conflict', {
            ja: 'この商品は現在、確認方法を入力する必要はありません',
            en: 'This item does not need a checking note right now',
          });
        }
        await tx.update(productChecks).set({ hint }).where(eq(productChecks.productId, productId));
        await requestCheck(tx, context, gameId, 'developer');
      });
    },

    /** 「返金したあとも使えるかも」の知らせを、開発者が確かめて消す。同じ品には、もう出さない。 */
    async dismissKeepNotice(actor: DeveloperActor, gameId: string, key: string): Promise<void> {
      settings();
      const { id: productId } = await requireOwnProduct(actor, gameId, key);
      await db
        .update(productChecks)
        .set({ keepDismissedAt: new Date() })
        .where(and(eq(productChecks.productId, productId), eq(productChecks.mayKeep, true)));
    },

    /** 止められた品について、開発者が「動いています」と返す。人が見るまで、止めたままにする。 */
    async objectToCheck(actor: DeveloperActor, gameId: string, key: string): Promise<void> {
      settings();
      const { id: productId } = await requireOwnProduct(actor, gameId, key);
      await db.transaction(async (tx) => {
        const row = await lockProduct(tx, productId);
        if (row?.status !== 'stopped')
          throw new ServiceError('conflict', {
            ja: 'この商品は止まっていません',
            en: 'This item is not stopped',
          });
        if (row.reviewSince) return;
        await askOperator(tx, productId, 'developer_objects');
        await record(tx, {
          ...{ actor: actorOf(actor), action: 'product.check_objected', gameId },
          developerId: actor.developerId,
          detail: { product: key },
        });
      });
    },

    /**
     * 自動で決められなかった品を、運営が決める。ページが変わるまで、この結果を使う。
     * restore は、自動で止めたのが間違いだったとき。返金した分の取り分も、開発者に戻す。
     * note は、売らないと決めたわけ。省くと、自動で止めたときの理由のままにする。
     * seen は、画面に出した内容の印。決めるまでに変わっていれば、決めずに見直してもらう。
     */
    async decideCheck(
      productId: string,
      sell: boolean,
      by: OperatorAction,
      { restore = false, note, seen }: { restore?: boolean; note?: StopNote; seen?: string } = {},
    ): Promise<void> {
      settings();
      const isDoubtLeft = await db.transaction(async (tx) => {
        const row = await lockProduct(tx, productId);
        if (!row?.reviewSince) throw notFound('確認待ちの商品');
        const [found] = await tx
          .select({ product: products, hash: gamePages.hash })
          .from(products)
          .leftJoin(gamePages, eq(gamePages.gameId, products.gameId))
          .where(eq(products.id, productId));
        if (!found) throw notFound('商品');
        const { gameId } = found.product;
        const current = await describe(tx, gameId, productId, row.hint);
        if (!current) throw notFound('商品');
        if (seen !== undefined && seen !== seenOf(row, current.promise)) throw changed();
        const { promise, product } = current;
        const isDoubt =
          isForbidden(row.reviewCause) || (row.status === 'stopped' && isForbidden(row.reason));
        if (sell) {
          const cleared = isDoubt ? [...new Set([...row.cleared, ...row.suspects])] : row.cleared;
          // 運営がまだ見ていない、疑わしい所が残っている。先に、そこを見てもらう。
          const left = riskIn(product, cleared, []) ?? (isDoubt ? null : suspicionIn(row));
          if (left) {
            const at = { hash: row.contentHash, jobId: String(Date.now()), now: row };
            await hold(tx, { productId, gameId, product, promise, reports: [] }, left, at);
            return true;
          }
          if (isDoubt) {
            const isSelling = row.status === 'passed' && row.promise === promise;
            // 売れない品ではないと分かっただけで、動くかはまだ見ていない。続きは自動で確かめる。
            const next = isSelling
              ? {}
              : {
                  ...{ status: 'waiting' as const, reason: null, item: null, advice: null },
                  byPerson: false,
                };
            await tx
              .update(productChecks)
              .set({
                ...{ ...next, cleared, suspects: [], contentHash: null },
                ...{ reviewSince: null, reviewCause: null, reviewBy: null },
              })
              .where(eq(productChecks.productId, productId));
            await requestCheck(tx, context, gameId, 'developer');
            const { name } = product;
            await recordChoice(tx, 'product.check_cleared', { gameId, productId, name }, by);
            return false;
          }
        }
        const cause = isForbidden(row.reviewCause) ? row.reviewCause : null;
        const known = row.reason === UNREVIEWED ? cause : (row.reason ?? cause);
        const reason = sell ? null : (note?.because ?? known ?? 'operator');
        const isKnown = reason !== null && reason === row.reason;
        const advice = sell ? null : note?.advice || null;
        const item = isKnown ? row.item : null;
        await tx
          .update(productChecks)
          .set({
            ...{ status: sell ? 'passed' : 'stopped', reason, item, advice, note: null },
            ...{ byPerson: true, mayKeep: false },
            ...{ promise: current.promise, contentHash: found.hash ?? row.contentHash },
            ...{ checkedAt: new Date(), reviewSince: null, reviewCause: null, askedAt: null },
            reviewBy: null,
            overruled: sell ? nowOverruled(row) : [],
            ...(sell ? { passedAt: new Date() } : {}),
          })
          .where(eq(productChecks.productId, productId));
        const works = sell || reason === KEPT_AFTER_REFUND;
        // 売れない品と決めても、買った人が使えないとは限らない。「使えない」には、それぞれに答える。
        if (!isForbidden(reason)) {
          await answerByPerson(tx, productId, { works, hash: found.hash ?? row.contentHash });
          askFor('checks');
        }
        // 運営が見ている間に、ページが変わったかもしれない。疑わしい所がないかだけは、続けて見る。
        if (sell && found.hash && row.screened !== screenOf(promise, found.hash)) {
          await requestCheck(tx, context, gameId, 'developer');
        }
        if (sell && restore) await restoreShares(tx, row, by);
        const { name } = current.product;
        await logCheck(tx, operatorActor(by), sell, { gameId, productId, name, reason: by.reason });
        // 同じわけでもう知らせてあるなら、2通は送らない。
        // 疑わしいと知らせただけの品は、売らないと決まったことも伝える。
        const isTold =
          row.status === 'stopped' && isKnown && (!isForbidden(reason) || row.byPerson);
        if (reason === null || (isTold && !advice)) return false;
        const selling = row.status === 'passed';
        await tellBroken(tx, {
          ...{ gameId, productId, reason, item, advice, selling, byPerson: true },
          key: String(Date.now()),
        });
        if (selling && !works && !isForbidden(reason)) await tellBuyers(tx, gameId, productId);
        return false;
      });
      if (isDoubtLeft) throw changed();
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
        const name = version?.name ?? '';
        await recordChoice(tx, 'product.check_repeated', { gameId, productId, name }, by);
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
  /** まだ答えていない「使えない」。 */
  reports: { orderId: string; symptom: string; comment: string }[];
  /** しばらく、売れも確かめもしていない。 */
  idle: boolean;
}

/** 開発者がテスト購入まで済ませた売っている商品と、「使えない」が届いた商品。 */
async function loadTargets(db: Database, options: CheckOptions, gameId: string): Promise<Target[]> {
  const tested = await testedProducts(db, gameId);
  const rows = await db
    .select({ product: products, row: productChecks, gameName: games.name })
    .from(products)
    .innerJoin(games, eq(games.id, products.gameId))
    .leftJoin(productChecks, eq(productChecks.productId, products.id))
    .where(eq(products.gameId, gameId))
    .orderBy(asc(products.createdAt), asc(products.key));
  const waiting = await db.query.itemReports.findMany({
    where: and(
      inArray(
        itemReports.productId,
        rows.map(({ product }) => product.id),
      ),
      ...[eq(itemReports.status, 'checking'), isNull(itemReports.verdict)],
    ),
    orderBy: asc(itemReports.createdAt),
  });
  const reportsOf = (productId: string) =>
    waiting
      .filter((report) => report.productId === productId)
      .map(({ orderId, symptom, comment }) => ({
        ...{ orderId, symptom: reportSymptoms.ja[symptom], comment },
      }));
  const quiet = new Date(Date.now() - options.idleDays * DAY);
  const targets = await Promise.all(
    rows
      .filter(
        ({ product: { id, active } }) =>
          (active && tested.has(id)) || waiting.some(({ productId }) => productId === id),
      )
      .map(async ({ product: { id: productId }, row, gameName }) => {
        const current = await describe(db, gameId, productId, row?.hint ?? null);
        if (!current) return null;
        const idle =
          row?.checkedAt != null &&
          row.checkedAt < quiet &&
          ((await lastSoldAt(db, productId)) ?? quiet) <= quiet;
        return {
          ...{ productId, gameId, gameName, row, idle, ...current },
          reports: reportsOf(productId),
        };
      }),
  );
  return targets.filter((target) => target !== null);
}

/** 決まりで売れないと疑うわけ。suspects は、人が「売ってよい」と決めたら覚えておく所。 */
interface Doubt {
  reason: string;
  item: string | null;
  suspects: string[];
  /** はっきり読める。売っている品でも、すぐに止める。 */
  isSure: boolean;
}

const keyOf = ({ reason, found }: Risk) => `${reason}:${found}`;

/** AI の答えには、どこを読んだかがない。名前か中身かページが変わったら、もう一度人が見る。 */
const opinionKey = (reason: ForbiddenReason, promise: string, hash = '') =>
  `${reason}#${promise}#${hash}`;
/** 読んだ文ではなく、AI の答えによる疑い。 */
const isOpinion = (suspect: string) => /^\w+#/.test(suspect);

/** 疑いのもとになった、最初の文。AI の答えだけなら null。 */
export const foundIn = (suspects: string[]): string | null => {
  const written = suspects.find((key) => /^\w+:/.test(key));
  return written === undefined
    ? null
    : readable(written.slice(written.indexOf(':') + 1), MAX_FOUND);
};
/** 残しておいた疑いを、運営に出す形に戻す。 */
const suspicionIn = ({ suspects, cleared }: CheckRow): Doubt | null => {
  const left = suspects.filter((key) => !cleared.includes(key));
  const reason = left[0]?.split(/[:#]/)[0];
  if (!reason) return null;
  return { reason, item: foundIn(left), suspects: left, isSure: true };
};

/** 運営が、決まりで売れないと決めて止めた品。変わっても、もう一度人が見るまで売らない。 */
const isBanned = (row: CheckRow | null | undefined): boolean =>
  row?.status === 'stopped' && row.byPerson && isForbidden(row.reason);

/** ページの文だけのために期限を付けた品から、その文がなくなった。確かめ直して、期限を外す。 */
const isFixed = ({ row, product }: Target, page: Risk[]): boolean =>
  row?.status === 'passed' &&
  isForbidden(row.reviewCause) &&
  !row.suspects.some(isOpinion) &&
  !riskIn(product, row.cleared, page);

/** 名前かページの文から疑わしい品。人が「売ってよい」と決めた所は、もう疑わない。 */
function riskIn(product: CheckedProduct, cleared: string[], page: Risk[]): Doubt | null {
  const risks = risksOf(product, page).filter((risk) => !cleared.includes(keyOf(risk)));
  const sure = risks.filter(({ isSure }) => isSure);
  const [first] = [...sure, ...risks];
  if (!first) return null;
  return {
    ...{ reason: first.reason, item: readable(first.found, MAX_FOUND) },
    suspects: [...new Set([...sure, ...risks].map(keyOf))].slice(0, MAX_SUSPECTS),
    isSure: sure.length > 0,
  };
}

function doubtOf(
  product: CheckedProduct,
  row: CheckRow | null | undefined,
  page: Risk[],
): Doubt | null {
  const risk = riskIn(product, row?.cleared ?? [], page);
  if (!row || !isBanned(row)) return risk;
  return { reason: row.reason ?? '', item: row.item, suspects: risk?.suspects ?? [], isSure: true };
}

/** 運営の画面に出した内容の印。決めるときに違っていれば、見ていないものを決めたことになる。 */
export const seenOf = (row: CheckRow, promise: string | undefined): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        ...[promise, row.contentHash, row.status, row.reason, row.item, row.reviewCause],
        ...[row.suspects, row.evidence],
      ]),
    )
    .digest('hex');

/** 1回で見る分。1つだけで目安を超えるガチャも、1つは見る。 */
function firstBatch(due: Target[]): Target[] {
  let trials = 0;
  const batch = due.filter(({ product }) => (trials += trialsFor(product)) <= TRIALS_PER_JOB);
  return batch.length > 0 ? batch : due.slice(0, 1);
}

/** 名前とページの文を、疑わしくないか見た印。 */
const screenOf = (promise: string, hash: string) => `${promise}:${hash}`;

const changed = () =>
  new ServiceError('conflict', {
    ja: '表示している間に内容が変わりました。画面を読み込み直して、もう一度確認してください',
    en: 'This has changed since you opened it. Please reload and check again',
  });

const productKeys = async (db: Database, gameId: string) =>
  (await db.query.products.findMany({ where: eq(products.gameId, gameId) })).map(({ key }) => key);

/** 人が見ているわけのうち、開発者に伝えると役に立つもの。指図の文を見つけたことは伝えない。 */
const shownCause = (cause: string | null | undefined) =>
  cause && ['too_large', 'unseen_parts', 'page_unreachable', 'file_unopened'].includes(cause)
    ? cause
    : null;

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

/** 確かめ始める前に届いていた分だけに答える。確かめている間に届いた分は、次の仕事で見る。 */
const theirs = ({ reports }: Pick<Target, 'reports'>) =>
  inArray(
    itemReports.orderId,
    reports.map(({ orderId }) => orderId),
  );

/** 自動で動くと確かめた品で、この中身のまま「使えない」が届いて見直したことが、まだない。 */
const isUntold = (row: CheckRow | null, hash: string) =>
  (row?.status === 'passed' || row?.reason === KEPT_AFTER_REFUND) &&
  row.overruled.length === 0 &&
  row.reviewSince === null &&
  row.reportedHash !== hash;

/**
 * 守ったファイルだけを直しても、ページの中身は変わって見えない。
 * 自動の確認で止めた商品と、開かないファイルのある商品は、開発者に頼まれたときに、同じ中身でも見直す。
 */
const mayHaveNewFiles = ({ row, product }: Target, keys: ReadonlyMap<string, string>) =>
  row !== null &&
  row.askedAt !== null &&
  // 開かないために人を待っている品は、売っていても、止めていても、直ったかを見る。
  (row.reviewCause === 'file_unopened' ||
    (row.status === 'stopped' &&
      !row.byPerson &&
      row.reviewSince === null &&
      isUseless(row.reason))) &&
  product.items.some(({ id }) => keys.has(id));

/** 中身が前と同じ品の「使えない」に、AI を使わずに返す答え。 */
function knownAnswer(row: CheckRow | null): {
  verdict: 'works' | 'broken' | 'unsure';
  cause?: string;
} {
  if (row?.reviewSince) return { verdict: 'unsure', cause: 'in_review' };
  // ページは同じでも、守ったファイルが開かなくなっている。前の「動く」では答えず、人に回す。人が決めた品でも同じ。
  const isUsable = row?.status === 'passed' || row?.reason === KEPT_AFTER_REFUND;
  if (isUsable && row.unopened.length > 0) return { verdict: 'unsure', cause: 'file_unopened' };
  if (isUsable) return { verdict: 'works' };
  if (row?.status === 'stopped' && isUseless(row.reason)) return { verdict: 'broken' };
  return { verdict: 'unsure', cause: 'not_sure' };
}

/** この中身で動かないと決めて返金した分の取り分を、まとめて開発者に戻す。 */
async function restoreShares(tx: Transaction, row: CheckRow, by: OperatorAction): Promise<void> {
  if (!row.contentHash) return;
  const refunded = await tx.query.itemReports.findMany({
    where: and(
      ...[eq(itemReports.productId, row.productId), eq(itemReports.status, 'refunded')],
      eq(itemReports.contentHash, row.contentHash),
    ),
    orderBy: asc(itemReports.orderId),
  });
  for (const { orderId } of refunded) {
    if (!(await restoreShare(tx, orderId))) continue;
    await record(tx, {
      ...{ actor: operatorActor(by), action: 'order.share_restored', subjectId: orderId },
      detail: { reason: by.reason },
    });
  }
}

/** 人がいま退けた判断を、前に退けたものに足す。 */
const nowOverruled = ({ overruled, reason, reviewCause }: CheckRow): string[] => [
  ...new Set([
    ...overruled,
    ...(reason && reason !== UNREVIEWED ? [reason] : []),
    ...(reviewCause ? [reviewCause] : []),
  ]),
];

/** 運営が品について決めたことを、操作の記録に残す。 */
async function recordChoice(
  tx: Transaction,
  action: AuditAction,
  { gameId, productId, name }: { gameId: string; productId: string; name: string },
  by: OperatorAction,
): Promise<void> {
  const game = await tx.query.games.findFirst({ where: eq(games.id, gameId) });
  await record(tx, {
    ...{ actor: operatorActor(by), action, gameId },
    ...{ developerId: game?.developerId ?? null, subjectId: productId },
    detail: { name, reason: by.reason },
  });
}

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

/** ページを最後に見に行った結果の時刻。 */
type PageTimes = Pick<typeof gamePages.$inferSelect, 'seenAt' | 'failedAt'>;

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

/** 動くと確かめるまで、本物のお金では売らない。売れるなら null。遊ぶ人にも、そのまま見せる。 */
export async function whyUnproven(
  db: Database | Transaction,
  context: Pick<CoreContext, 'checks' | 'itemSecret' | 'formerItemSecrets'>,
  gameId: string,
  productId: string,
): Promise<Words | null> {
  if (!context.checks) return null;
  const row = await db.query.productChecks.findFirst({
    where: eq(productChecks.productId, productId),
  });
  const current = await describe(db, gameId, productId, row?.hint ?? null);
  const name = current?.product.name ?? '';
  if (row?.reason === UNREVIEWED || row?.reason === UNREACHABLE) {
    return {
      ja: `「${name}」は確認中のため、販売を止めています`,
      en: `Sales of "${name}" are paused while we check it`,
    };
  }
  if (row?.status === 'stopped' && isForbidden(row.reason)) {
    return {
      ja: `「${name}」は、現在販売を止めています`,
      en: `Sales of "${name}" are paused`,
    };
  }
  if (row?.status === 'stopped') {
    return {
      ja: `「${name}」は、正しく動かないことが分かったため、販売を止めています`,
      en: `Sales of "${name}" are paused because it does not work correctly`,
    };
  }
  if (row?.status !== 'passed')
    return { ja: `「${name}」は、まだ販売していません`, en: `"${name}" is not on sale yet` };
  if (!current || row.promise !== current.promise) {
    return {
      ja: `「${name}」は、内容が変わったため確認しています。しばらくしてから、もう一度お試しください`,
      en: `"${name}" has changed, so we are checking it. Please try again later`,
    };
  }
  const names = current.product.items.map(({ id }) => id);
  return isWaitingForFiles(current.product, await oldFiles(db, gameId)) ||
    (await hasUnreadKeys(db, context, gameId, names))
    ? {
        ja: `「${name}」は、現在販売を止めています`,
        en: `Sales of "${name}" are paused`,
      }
    : null;
}

export async function requireProven(...args: Parameters<typeof whyUnproven>): Promise<void> {
  const reason = await whyUnproven(...args);
  if (reason) throw new ServiceError('not_for_sale', reason);
}

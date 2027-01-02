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
  notExists,
  or,
  sql,
} from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  collectFiles,
  risksOf,
  risksOnPage,
  isSamePath,
  lookAtLocked,
  lookAtPlain,
  openAll,
  triedIds,
  trialsFor,
  tryAgain,
  inspect,
  readable,
  replay,
  KEPT_AFTER_REFUND,
  MAX_PRIZES,
  type CheckedProduct,
  type CodeFile,
  type Finding,
  type ForbiddenReason,
  type GameFiles,
  type Replayed,
  type Risk,
  type Steps,
  type Tried,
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
  type WatchedFile,
  type OutsideServers,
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
import { fitting, isCutShort, opensLeft } from './daily-opens.ts';
import {
  askUrgently,
  answerDue,
  UNREACHABLE,
  UNREVIEWED,
  describe,
  isUseless,
  lockProduct,
  logCheck,
  tellBroken,
  type CheckRow,
  type StopNote,
  namesOf,
} from './check-records.ts';
import type { CheckOptions, CoreContext, StepOptions } from './context.ts';
import {
  calm,
  defaultWaits,
  FILES_CHANGED,
  FILES_LEFT,
  FILES_MISSING,
  FILES_UNSEEN,
  filesFor,
  holdForFiles,
  isGivenBack,
  isMended,
  isAboutFiles,
  isUneasy,
  judgeLooks,
  lookedAt,
  markOf,
  notLookedAt,
  setWatch,
  startWatch,
  wasFine,
  whenApproved,
  watchOf,
  whileDown,
  type FileLook,
  type Watch,
} from './file-watch.ts';
import { isItsOwnFault } from './game-pages.ts';
import { liveTokens, renewShown } from './guides.ts';
import { requireOwnGame } from './developers.ts';
import { ServiceError, notFound, one } from './errors.ts';
import { hasUnreadKeys, type ItemKeyStore } from './item-keys.ts';
import { requireRecheck } from './limits.ts';
import { postToDeveloper } from './mails.ts';
import { DELIVERED } from './order-state.ts';
import { isLocalhost } from './origins.ts';
import { createFileFetcher } from './page-fetcher.ts';
import { restoreShare } from './refunds.ts';
import {
  CONTENTS_CHANGED,
  addResults,
  defaultRunWaits,
  giveUp,
  isGone,
  planRuns,
  ranAt,
  type ItemRuns,
  type OpenReport,
  type Plan,
  isProvenRun,
  readyAt,
  keepTimes,
  lastRunOf,
  restOf,
  keepAsked,
  startOver,
} from './report-runs.ts';
import {
  addServers,
  hasNewServer,
  OUTSIDE_SERVER,
  passServers,
  unpassServers,
} from './outside-servers.ts';
import { checkRunService, type Album, type RunOutcome } from './check-runs.ts';
import { sampleService } from './sample-runs.ts';
import { clock, isWaitingForFiles, oldFiles, waitsForFiles } from './old-files.ts';
import { answerByPerson, answerReports, LATE } from './reports.ts';
import { sdkUrlsOf } from './sdk-tag.ts';
import { saleCheckService } from './sale-checks.ts';
import { askFor, sendAsked } from './errands.ts';
import { tellBuyers } from './tell-buyers.ts';

const {
  developers,
  fileWatches,
  gameChecks,
  gameOrigins,
  itemGrants,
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
/**
 * 途中で落ちたとみなすまでの分。ゲームを動かすのは1回10分まで。前と同じ手順なら3回、AI で確かめるなら2回に分けて動かす。
 * AI で確かめる前に、数え直す。ファイルを見るのに、別に2分ほどかかる。
 */
const LEASE_MINUTES = 35;
/** 1つの品で見張るファイルの数。場所はゲームのページが決めるので、限りを付ける。 */
const MAX_WATCHED = 40;
const NEAR_BUDGET = 0.8;
/** 急がない見直しに使ってよい、1日の回数の割合。残りは、「使えない」と開発者の頼みのために取っておく。 */
const QUIET_SHARE = 0.6;
/** 品の鍵を失くしたので、開発者がファイルを作り直すまで売らない。 */
const KEYS_LOST = 'keys_lost';
/** 1つの品について、AI に手がかりとして渡す「使えない」の数。 */
const MAX_NOTES = 5;
/** 売れないと読んだ文を、開発者と運営に見せる長さ。 */
const MAX_FOUND = 60;
/** 1つの品で、1度に覚えておく疑わしい所の数。超えた分は、次の確認でまた止まる。 */
const MAX_SUSPECTS = 50;
const DAY = 24 * 60 * 60 * 1000;
/** 毎日の見回りで、前に見てからこれだけたったゲームを見る。 */
const REST = DAY / 2;
/** 1つのゲームで、公開されたままのファイルを探してよい時間。 */
const MAX_LOOK = 60_000;
/** 一度に見に行くファイルの数。 */
const LOOKS_AT_ONCE = 5;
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

  const albums = checkRunService(context, settings);
  const { isOurFault, isStillBroken, pause } = sampleService(context, settings, albums);
  const { gamesToSee, settleSales } = saleCheckService(context);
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

  const waits = () => settings().fileWaits ?? defaultWaits;
  const runWaits = () => settings().runWaits ?? defaultRunWaits;

  /** ゲームのページとスクリプト。サイトごと落ちていれば、失敗にする。 */
  async function openSite(url: string, read = fetchFile): Promise<GameFiles> {
    const files = await collectFiles(read, url, sdkUrls);
    if (files.isBare) throw new Error('no script could be loaded');
    return files;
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
        nextAttemptAt: leaseEnd(),
      };
      return one(
        await tx.update(gameChecks).set(next).where(eq(gameChecks.id, job.id)).returning(),
      );
    });

  const leaseEnd = () => new Date(Date.now() + LEASE_MINUTES * 60_000);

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
    const most = urgent ? perDay : Math.ceil(perDay * QUIET_SHARE);
    if ((await reviewsToday(db, job.gameId)) >= most) return false;
    if (monthlyBudget === null) return true;
    const spent = await spentThisMonth(db);
    return spent < monthlyBudget * (urgent ? 1 : NEAR_BUDGET);
  }

  /** 今日のうちに、AI で確かめるために開ける商品。 */
  async function reviewable(gameId: string, due: Target[]): Promise<Target[]> {
    let left = await opensLeft(db, gameId, {
      ...{ perDay: settings().opensPerDay, isForReports: false },
    });
    return due.filter(({ product }) => {
      const isIn = trialsFor(product) <= left;
      if (isIn) left -= trialsFor(product);
      return isIn;
    });
  }

  /** 今日はもう開けない商品を、明日動かす。 */
  async function runTomorrow(productIds: string[]): Promise<void> {
    if (productIds.length === 0) return;
    const at = dayStart(new Date(), 1);
    await db
      .update(fileWatches)
      .set({ nextRunAt: sql`least(${fileWatches.nextRunAt}, ${at.toISOString()}::timestamptz)` })
      .where(inArray(fileWatches.productId, productIds));
    askFor('checks', at);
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

  /** こちらの仕組みが直るのを待つ。回数には数えない。同じ仕事をすぐに取り出し続けないように、1分は空ける。 */
  const waitForUs = (job: Job): Promise<void> =>
    putBack(job, new Date(Date.now() + Math.max(runWaits().fresh, 60_000)), 0);

  async function work(job: Job, site: Site | null, keep: (error: unknown) => void): Promise<void> {
    const { gameId } = job;
    const url = site?.url ?? null;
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
    if (!site || !url || targets.length === 0) return void (await finish(job, 'done'));
    const { files } = site;
    if (!files) {
      await setNote(targets, 'page_unreachable');
      return retry(job, targets, 'page_unreachable');
    }
    await markReachable(gameId, files.hash, site.lookedAt);
    if (await isStillBroken()) {
      // 売ってはいけない品かは、動かさなくても分かる。直るのを待たない。
      await screenOnSale((await targetsOf(gameId)).targets, files, job.id);
      return waitForUs(job);
    }
    // 開けないために止めていた品が、いま販売に戻ったかもしれない。
    ({ targets } = await targetsOf(gameId));
    // ファイルだけが変わった品は、先に、前と同じ手順で動かしてみる。AI は使わない。
    const { undecided, left, isBroken } = await runAgain(job, site, files, targets);
    if (isBroken) return waitForUs(job);
    ({ targets } = await targetsOf(gameId));
    // 「使えない」が届いた品は、中身が前と同じでも、受け取った品を動かして確かめる。AI は使わない。
    const isRunnable = ({ productId }: Target) => !undecided.has(productId) && !left.has(productId);
    const runnable = targets.filter(isRunnable);
    // 動かしている間に届いた「使えない」は、まだ確かめていない。頼まれた次の仕事で答える。
    const seenOrders = new Set(
      targets.flatMap(({ reports }) => reports).map(({ orderId }) => orderId),
    );
    const forReports = await runForReports(job, site, files, runnable);
    for (const id of forReports.undecided) undecided.add(id);
    // 景品の多いガチャは、AI が見た残りを、同じ手順で動かす。全部が使えるまで、売り始めない。
    const forRest = (await targetsOf(gameId)).targets.filter(isRunnable);
    const rest = await runRest(job, site, files, forRest, keep);
    for (const id of rest.undecided) undecided.add(id);
    ({ targets } = await targetsOf(gameId));
    const watches = await watchesOf(gameId);
    const keys = await lockedKeys(gameId);
    const isChanged = ({ row, promise }: Target) =>
      row?.promise !== promise || row.contentHash !== files.hash;
    // 渡せないファイルがあり、もう一度見るのを待っている品は、それまで答えも決めない。ページも変わっていても同じ。
    // 続きの仕事に回した品も、そこで決める。
    targets = targets.filter(
      ({ productId, row }) =>
        !left.has(productId) &&
        (row?.status !== 'passed' || !isBeforeSecondLook(watches.get(productId))),
    );
    // ファイルが変わった品と、ファイルのために止めたあとで開発者が頼んだ品は、ページが同じでも見直す。
    const isForFiles = ({ productId, row }: Target): boolean => {
      const watch = watches.get(productId);
      const isStopped = watch?.stoppedAt != null || row?.reason === FILES_MISSING;
      // 運営が売らないと決めた品は、中身が変わるまで、その結果を使う。
      const mayAsk = row?.byPerson ? isMended(watch) : isStopped;
      return watch?.isWanted === true || (mayAsk && row?.askedAt != null);
    };
    /** 前に動かした手順が残っていないので、AI に作らせる。同じ中身では1回だけ。 */
    const hasNoSteps = ({ productId, row }: Target): boolean =>
      isAutomatic(row) && !watches.get(productId)?.steps && row?.reportedHash !== files.hash;
    /** 「使えない」で動かして止めた品を、開発者が見直してほしいと頼んだ。ページが同じでも、もう動くかもしれない。 */
    const isAskedAgain = ({ productId, row }: Target): boolean =>
      row?.status === 'stopped' &&
      !row.byPerson &&
      row.reviewSince === null &&
      row.askedAt !== null &&
      runsOf(watches.get(productId)).some(({ brokenAt, missed }) => brokenAt ?? missed);
    const isDue = (target: Target): boolean =>
      undecided.has(target.productId) ||
      isForFiles(target) ||
      (isChanged(target)
        ? target.reports.length > 0 ||
          target.row?.askedAt != null ||
          !((cause === 'page' || cause === 'files') && target.idle)
        : (target.reports.length > 0 && hasNoSteps(target)) ||
          isAskedAgain(target) ||
          mayHaveNewFiles(target, keys));
    // 買った人を待たせている品から見る。
    const asked = targets
      .filter(isDue)
      .sort((a, b) => Number(b.reports.length > 0) - Number(a.reports.length > 0));
    for (const target of targets) {
      if (target.reports.length === 0 || isDue(target)) continue;
      if (forReports.waiting.has(target.productId) || rest.waiting.has(target.productId)) continue;
      const isShaky = isUneasy(watches.get(target.productId));
      // 手順がなくて動かし直せず、同じ中身を AI がもう見た品は、人が見る。
      const isStuck = isAutomatic(target.row) && !watches.get(target.productId)?.steps;
      const known = isStuck
        ? ({ verdict: 'unsure', cause: 'not_sure' } as const)
        : knownAnswer(target.row, isShaky);
      const answer = { ...known, hash: files.hash };
      const reports = target.reports.filter(({ orderId }) => seenOrders.has(orderId));
      await answerReports(db, theirs({ reports }), answer);
    }
    // 頼まれていない品にまで、「変わっていません」と出さない。
    await setNote(
      targets.filter(
        (target) => target.row?.askedAt && !isDue(target) && !rest.waiting.has(target.productId),
      ),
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
    const urgent = due.filter(({ reports }) => reports.length > 0);
    // 買った人を待たせている品は、ゲームを開く回数では断らない。AI で確かめる回数の上限だけを使う。
    const isCounted = urgent.length === 0 && !files.isTooLarge;
    // 動かして決められなかった品は、そのまま売り続けないように、先に見る。ほかの品は続きの仕事に回す。
    const unsettled = due.filter(({ productId }) => undecided.has(productId));
    const first = [urgent, unsettled, due].find((some) => some.length > 0) ?? due;
    const fits = isCounted ? await reviewable(gameId, first) : first;
    const isUrgent = (cause !== 'page' && cause !== 'files') || first === unsettled;
    const isOver = fits.length === 0 || !(await canReview(job, isUrgent));
    if (!files.isTooLarge && isOver) {
      await setNote(due, 'tomorrow');
      // もう人が見ている品なら、明日の結果を待たせずに、人が答える。
      await handOver(
        due.filter(({ row }) => row?.reviewSince),
        'in_review',
      );
      // 2回続けて使えなかった品も、明日まで売ったままにせず、人が期限までに見る。
      const isBad = ({ productId, row }: Target) =>
        isAutomatic(row) &&
        runsOf(watches.get(productId)).some(({ brokenAt, missed }) => brokenAt && missed);
      await handOver(due.filter(isBad), 'not_sure');
      return putBack(job, dayStart(new Date(), 1), 0);
    }

    // 「使えない」が届いた品があれば、その品だけを先に確かめて答える。残りは続きの仕事に回す。
    const batch = firstBatch(fits);
    const startedAt = new Date();
    await db.update(gameChecks).set({ nextAttemptAt: leaseEnd() }).where(eq(gameChecks.id, job.id));
    // 途中で落ちても費用はかかっているので、始める前に数える。大きすぎるゲームは、AI に見せない。
    if (!files.isTooLarge) {
      await db
        .update(gameChecks)
        .set({ reviews: sql`${gameChecks.reviews} + 1`, reviewedAt: startedAt })
        .where(eq(gameChecks.id, job.id));
    }
    const known = await productKeys(db, gameId);
    const album = await albums.open({ gameId, kind: 'review', hash: files.hash }, [
      ...batch.map(({ productId, product }) => ({
        ...{ productId, keys: [product.id], steps: null },
        // 大きすぎるゲームは、開かずに人に回す。
        opens: files.isTooLarge ? 0 : trialsFor(product),
      })),
    ]);
    let result;
    try {
      result = await inspect(
        { ...withCamera(album), fetchFile },
        {
          ...{ url, sdkUrls, files },
          products: batch.map(({ product, reports }) => ({
            ...product,
            reports: reports.slice(0, MAX_NOTES),
          })),
          known,
          keys,
          gameName: batch[0]?.gameName ?? '',
        },
      );
    } catch {
      await album.close(() => ({ result: 'unsure', reason: 'crashed' }));
      return retry(job, batch, 'check_failed');
    }
    await db
      .update(gameChecks)
      .set({ cost: sql`${gameChecks.cost} + ${result.cost}` })
      .where(eq(gameChecks.id, job.id));
    // 動かしている間に、ファイルが渡せなくなったかもしれない。結果を使う前に、もう一度見る。
    if (result.findings.some(({ lost }) => lost.length > 0)) {
      await lookAtFiles(gameId, site, { then: 'mark' });
    }
    // 止めるか、断るか、人に回す前に、こちらの故障でないかを見る。
    const isInTrouble = ({ product }: Target) =>
      result.findings.some((f) => f.product === product.id && f.verdict !== 'works');
    const isOurs = batch.some(isInTrouble) && (await isOurFault(startedAt));
    for (const target of batch) {
      const finding = result.findings.find((f) => f.product === target.product.id);
      if (!finding) continue;
      if (!isOurs || !isInTrouble(target)) {
        await apply(target, finding, { ...at, page, startedAt });
      } else if (finding.forbidden) {
        // 動くかどうかは分からないが、売ってはいけない品かは、こちらの故障と関係なく分かる。
        const unsure = { ...finding, verdict: 'unsure', reason: 'not_sure' } as const;
        await apply(target, unsure, { ...at, page, startedAt });
      }
    }
    await album.close(({ productId }) => {
      const target = batch.find((one) => one.productId === productId);
      const finding = result.findings.find((f) => f.product === target?.product.id);
      return target && finding ? outcomeOf(finding, target, isOurs) : null;
    });
    if (isOurs) {
      await warnOfBudget(result.cost);
      return waitForUs(job);
    }
    if (due.length > batch.length) {
      const isQuiet = cause === 'page' || cause === 'files';
      await requestCheck(db, context, gameId, isQuiet ? cause : 'developer');
    }
    await finish(job, 'done');
    await warnOfBudget(result.cost);
  }

  /**
   * 買った人に渡すファイルを見て、守る前のままでも公開されているか、渡せなくなったか、中身が変わったかを調べる。
   * ここでは販売を止めない。渡せないと2回続けて分かったら、ゲームを動かして決める。
   * 確かめられなかったものは前の結果のまま残し、次の見回りで見る。
   */
  async function lookAtFiles(
    gameId: string,
    { url: page, files }: Site,
    {
      signal,
      onStep,
      then = null,
    }: StepOptions & {
      /** 確かめ直すものがあったら、印を付けるか(mark)、仕事も頼むか(request)。仕事の中で頼むと、終わらなくなることがある。 */
      then?: 'mark' | 'request' | null;
    } = {},
  ): Promise<void> {
    const rows = await db
      .select({
        ...{ productId: products.id, active: products.active },
        ...{ row: productChecks, watch: fileWatches },
      })
      .from(productChecks)
      .innerJoin(products, eq(products.id, productChecks.productId))
      .leftJoin(fileWatches, eq(fileWatches.productId, products.id))
      .where(
        and(
          eq(products.gameId, gameId),
          // 販売をやめた品も、売上を待たせている間は見る。
          or(eq(products.active, true), isNotNull(fileWatches.stoppedAt)),
          or(sql`${productChecks.lockedFiles} <> '[]'`, sql`${fileWatches.files} <> '[]'`),
          // 止めた品も、開かないファイルがあれば、直ったかを見る。
          or(
            ...[eq(productChecks.status, 'passed'), sql`${productChecks.unopened} <> '[]'`],
            ...[eq(productChecks.reviewCause, 'file_unopened'), isNotNull(fileWatches.stoppedAt)],
          ),
        ),
      );
    if (rows.length === 0) return;
    if (!files) {
      for (const { productId } of rows) {
        await db.transaction(async (tx) => {
          await lockProduct(tx, productId);
          const watch = await watchOf(tx, productId);
          if (!watch) return;
          const set = whileDown(watch, new Date(), waits());
          await setWatch(tx, productId, set);
          if (set.nextLookAt) askFor('checks', set.nextLookAt);
        });
      }
      return;
    }
    const keys = await lockedKeys(gameId);
    const looked = new Map<string, Awaited<ReturnType<typeof lookAtLocked>>>();
    const plain = new Map<string, Awaited<ReturnType<typeof lookAtPlain>>>();
    // 遅いサイトのために、ほかのゲームを待たせない。
    const until = Date.now() + MAX_LOOK;
    // 渡せなかったものと、しばらく見ていないものから見る。時間が足りないサイトでも、いつかはどれも見る。
    const now = Date.now();
    const order = new Map<string, number>();
    for (const { path, item, last } of rows.flatMap(({ watch }) => watch?.files ?? [])) {
      const name = item === null ? path : unlockedName(path);
      const at = last && last.state !== 'same' ? 0 : Date.parse(last?.at ?? '') || 1;
      order.set(name, Math.min(order.get(name) ?? now, at));
    }
    const watched = rows.flatMap(({ watch }) => watch?.files ?? []);
    const locked = [
      ...rows.flatMap(({ row }) => row.lockedFiles),
      ...watched.filter(({ item }) => item !== null).map(({ path }) => unlockedName(path)),
    ];
    const open = watched.filter(({ item }) => item === null).map(({ path }) => path);
    const isFirst = (a: { path: string }, b: { path: string }) =>
      (order.get(a.path) ?? now) - (order.get(b.path) ?? now);
    const left = [
      ...[...new Set(locked)].map((path) => ({
        path,
        look: async () =>
          void looked.set(path, await lookAtLocked(path, { page, keys, fetchFile })),
      })),
      ...[...new Set(open)].map((path) => ({
        path,
        look: async () => void plain.set(path, await lookAtPlain(path, { page, fetchFile })),
      })),
    ].sort(isFirst);
    const lookOn = async () => {
      for (let next = left.shift(); next; next = left.shift()) {
        if (signal?.aborted || Date.now() > until) return;
        await next.look();
        onStep?.();
      }
    };
    await Promise.all(Array.from({ length: LOOKS_AT_ONCE }, lookOn));
    if (signal?.aborted) return;
    // 鍵を作り直して差し替えを待っている品と、この設定ではいまの鍵を読めない品は、ここでは決めない。
    const settled = await settledItems(gameId);
    const old = await oldFiles(db, gameId);
    const isClosed = (path: string): boolean | null => {
      const { isClosed: found = null, item = null } = looked.get(path) ?? {};
      return found && !settled.has(item ?? '') ? null : found;
    };
    /** 前に確かめたときの中身と比べる。いまの鍵を読めないなら null。 */
    const compare = (file: WatchedFile, okAt: Date): FileLook | null => {
      const { path, item } = file;
      const at = new Date(now);
      if (item === null) {
        return plain.has(path)
          ? lookedAt(file, plain.get(path), at)
          : notLookedAt(file, okAt, at, waits());
      }
      const look = looked.get(unlockedName(path));
      if (!look) return notLookedAt(file, okAt, at, waits());
      if (look.isMissing === null) return lookedAt(file, undefined, at);
      const isReadable = look.item === item && settled.has(item);
      if (look.item === item && !isReadable) return null;
      return lookedAt(file, isReadable ? look.sum : null, at);
    };
    for (const { productId, active } of rows) {
      const alert = await db.transaction(async (tx) => {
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
        if (isSelling && exposed.some((path) => !now.exposed.includes(path))) {
          const name = (await latestVersion(tx, productId))?.name ?? '';
          await postToDeveloper(
            tx,
            gameId,
            (gameName) => ({ kind: 'file_exposed', gameName, name, files: exposed }),
            `file_exposed:${productId}:${Date.now()}`,
          );
        }
        const watch = await watchOf(tx, productId);
        if (!watch && isSelling) {
          // 見張りを始める前から売っていた品。いま開けるものを、もとにする。
          const own = now.lockedFiles.flatMap((path): WatchedFile[] => {
            const { sum = null, item = null } = looked.get(path) ?? {};
            return sum === null ? [] : [{ path: `${path}${LOCKED}`, sum, item }];
          });
          await startWatch(tx, productId, {
            ...{ files: own, steps: null, provenHash: now.contentHash, promise: now.promise },
          });
        }
        if (!watch || (!isSelling && !watch.stoppedAt)) return;
        const current = await describe(tx, gameId, productId, now.hint);
        if (!current || isWaitingForFiles(current.product, old)) return;
        const all = watch.files.map((file) => compare(file, watch.okAt));
        const found = all.filter((look) => look !== null);
        // いまの鍵を読めないものがあれば、読める設定のサーバーに任せる。
        if (found.length === 0 || found.length < all.length) return;
        const isSame = now.promise === current.promise;
        return followUp(tx, { productId, gameId, active }, found, {
          ...{ now, watch, hash: files.hash, isSame, isRequested: then === 'request' },
        });
      });
      if (alert) await onOperatorAlert(alert);
    }
  }

  /** ファイルを見た結果を残し、すぐにできることをする。ゲームを動かして決めるものは、仕事に任せる。 */
  async function followUp(
    tx: Transaction,
    { productId, gameId, active }: { productId: string; gameId: string; active: boolean },
    looks: FileLook[],
    {
      now,
      watch,
      hash,
      isSame,
      isRequested,
    }: { now: CheckRow; watch: Watch; hash: string; isSame: boolean; isRequested: boolean },
  ): Promise<OperatorAlert | undefined> {
    const isStopped = now.status !== 'passed';
    const isOver = isStopped && (!active || now.byPerson);
    const isKnownBad = now.reason === FILES_MISSING;
    const at = { isStopped, isKnownBad, canTry: !isOver, now: new Date(), waits: waits() };
    const found = judgeLooks(watch, looks, at);
    const files = looks.map(({ file }) => file);
    const save = async (set: Partial<Watch>) => {
      await setWatch(tx, productId, { ...set, files });
      if (set.nextLookAt) askFor('checks', set.nextLookAt);
      if (set.isWanted && isRequested) await requestCheck(tx, context, gameId, 'files');
    };
    const calmed = { reviewSince: null, reviewCause: null, reviewBy: null };
    // もう売らない品なら、足しただけのファイルは待たない。
    if (isOver && !found.isFine && isGivenBack(looks)) return void (await save(calm));
    if (isStopped && found.isFine) {
      const isByFiles =
        now.reason === FILES_MISSING ||
        (now.reason === UNREVIEWED && isAboutFiles(now.reviewCause));
      // ページか商品も変わっていれば、ふつうの確認をしてから売る。もう売らない品なら、売上を待たせるのをやめるだけでよい。
      // ファイルがすべて戻っても、使えると確かめていない景品があるガチャは、動かしてから売る。
      const isLeft = now.unproven.length > 0;
      if (now.byPerson || !isByFiles || !isSame || isLeft || watch.provenHash !== hash) {
        if (isOver) return void (await save(calm));
        const isWanted = found.set.found !== watch.tried;
        return void (await save({ ...found.set, isWanted, countedFrom: null }));
      }
      await save({ ...calm, ...found.set, okAt: new Date() });
      await tx
        .update(productChecks)
        .set({
          ...{ status: 'passed', reason: null, item: null, missing: [], note: null, askedAt: null },
          ...{ ...calmed, contentHash: hash },
        })
        .where(eq(productChecks.productId, productId));
      const name = (await latestVersion(tx, productId))?.name ?? '';
      await logCheck(tx, 'system', true, { gameId, productId, name, reason: null });
      return;
    }
    await save(found.set);
    if (found.isDue) await tellBuyers(tx, gameId, productId, watch.okAt);
    if (found.isFine) {
      // 前に人が「取れなくてもよい」と決めたのは、そのときのこと。
      const overruled = now.overruled.filter((reason) => reason !== FILES_UNSEEN);
      const cleared = isAboutFiles(now.reviewCause) ? calmed : {};
      await tx
        .update(productChecks)
        .set({ overruled, ...cleared })
        .where(eq(productChecks.productId, productId));
    }
    // 見直すまで待ってもらった「使えない」と、変わったページを見る。
    if (watch.goneAt && !found.set.goneAt && !found.set.isWanted && isRequested) {
      const asked = and(eq(itemReports.productId, productId), eq(itemReports.status, 'checking'));
      const hasReports = (await tx.$count(itemReports, asked)) > 0;
      if (hasReports) await requestCheck(tx, context, gameId, 'reports');
      else if (found.isFine && now.contentHash !== hash) {
        await requestCheck(tx, context, gameId, 'page');
      }
    }
    if (found.isLate && !now.overruled.includes(FILES_UNSEEN) && !now.reviewBy) {
      return askUrgently(tx, now, { gameId, cause: FILES_UNSEEN, within: within() });
    }
    return;
  }

  /** 見る時刻が来たファイルを見に行く。毎日の見回りは待たない。 */
  async function lookAgain(options: StepOptions): Promise<void> {
    const isDue = () => lte(fileWatches.nextLookAt, new Date());
    const rows = await db
      .selectDistinct({ gameId: products.gameId })
      .from(fileWatches)
      .innerJoin(products, eq(products.id, fileWatches.productId))
      .where(isDue());
    const failures: unknown[] = [];
    for (const { gameId } of rows) {
      if (options.signal?.aborted) return;
      const own = db.select({ id: products.id }).from(products).where(eq(products.gameId, gameId));
      // 見ている間に、ほかのワーカーが同じものを取らない。途中で落ちても、しばらくすれば、また見る。
      const nextLookAt = new Date(Date.now() + waits().again);
      const taken = await db
        .update(fileWatches)
        .set({ nextLookAt })
        .where(and(isDue(), inArray(fileWatches.productId, own)))
        .returning({ id: fileWatches.productId });
      if (taken.length === 0) continue;
      askFor('checks', nextLookAt);
      try {
        const site = await visit(gameId);
        if (site) await lookAtFiles(gameId, site, { ...options, then: 'request' });
        if (options.signal?.aborted) return;
        // 見る必要のなくなった品は、もう起こさない。
        const ids = taken.map(({ id }) => id);
        await db
          .update(fileWatches)
          .set({ nextLookAt: null })
          .where(and(eq(fileWatches.nextLookAt, nextLookAt), inArray(fileWatches.productId, ids)));
      } catch (error) {
        failures.push(error);
      }
      options.onStep?.();
    }
    if (failures.length > 0) throw new AggregateError(failures, 'some games failed');
  }

  /** ゲームのサイトを開いてみる。登録がなければ null、開けなければ files が null。 */
  async function visit(gameId: string): Promise<Site | null> {
    const lookedAt = new Date();
    const url = await siteOf(gameId);
    if (url === null) return null;
    const tokens = await liveTokens(context, gameId);
    const shown = new Set<string>();
    const files = await openSite(url, async (path) => {
      const file = await fetchFile(path);
      const body = file && Buffer.from(file.body);
      for (const token of tokens) if (body?.includes(token)) shown.add(token);
      return file;
    }).catch(() => null);
    if (shown.size > 0) await renewShown(context, gameId, shown);
    return { url, files, lookedAt };
  }

  async function watchesOf(gameId: string): Promise<Map<string, Watch>> {
    const rows = await db
      .select({ watch: fileWatches })
      .from(fileWatches)
      .innerJoin(products, eq(products.id, fileWatches.productId))
      .where(eq(products.gameId, gameId));
    return new Map(rows.map(({ watch }) => [watch.productId, watch]));
  }

  /**
   * ファイルが変わった品を、前と同じ手順で動かし、売り続けるか、止めるか、また売るかを決める。
   * ページも変わっていれば、止めるかどうかだけを決める。
   * undecided は決められなかった品、left は続きの仕事に回した品。
   */
  async function runAgain(
    job: Job,
    { url }: Site,
    files: GameFiles,
    targets: Target[],
  ): Promise<{ undecided: Set<string>; left: Set<string>; isBroken: boolean }> {
    const { gameId } = job;
    const watches = await watchesOf(gameId);
    const wanted = targets.filter(({ productId, row, promise }) => {
      const watch = watches.get(productId);
      const isStopped = row?.status === 'stopped' && row.reason === FILES_MISSING;
      // 開発者が「直した」と言った品は、様子が同じでも1回は動かす。
      const mayAsk = isStopped && (!row.byPerson || isMended(watch));
      const isAsked = mayAsk && row.askedAt !== null;
      const isOurs = (row?.status === 'passed' || isStopped) && row.promise === promise;
      return isOurs && watch !== undefined && (watch.isWanted || isAsked);
    });
    if (wanted.length === 0) return { undecided: new Set(), left: new Set(), isBroken: false };
    const startedAt = new Date();
    const batch = firstBatch(wanted);
    const steps = new Map(
      batch.flatMap(({ productId, product }) => {
        const kept = watches.get(productId)?.steps;
        return kept ? [[product.id, kept as Steps] as const] : [];
      }),
    );
    const [known, keys] = [await productKeys(db, gameId), await lockedKeys(gameId)];
    const album = await albums.open(
      { gameId, kind: 'files', hash: files.hash },
      batch.map(({ productId, product }) => ({
        ...{ productId, keys: [product.id], steps: steps.get(product.id) ?? null },
        opens: trialsFor(product),
      })),
    );
    const { results, hasFailed } = await replay(
      { ...withCamera(album), fetchFile },
      {
        ...{ url, sdkUrls, files, steps },
        products: batch.map(({ product }) => product),
        known,
        keys,
      },
    ).catch(async (error: unknown) => {
      await album.close(() => ({ result: 'unsure', reason: 'crashed' }));
      throw error;
    });
    const undecided = new Set<string>();
    let decided = 0;
    const isOurs =
      results.some(({ verdict }) => verdict === 'broken') && (await isOurFault(startedAt));
    for (const target of batch) {
      const result = results.find(({ product }) => product === target.product.id);
      // 印を残し、直ってから動かし直す。
      if (isOurs && result?.verdict === 'broken') continue;
      const watch = watches.get(target.productId);
      if (!result || !watch) continue;
      const at = { hash: files.hash, jobId: job.id };
      const answer = await decideAgain(target, watch, result, at);
      if (answer === 'decided') decided += 1;
      else if (!hasFailed) undecided.add(target.productId);
      // 取れないファイルがあって決められない。次に見たときに決め、何日も続けば人に回す。
      else await db.transaction((tx) => setWatch(tx, target.productId, { isWanted: false }));
    }
    await album.close(({ keys }) => {
      const found = results.find(({ product }) => keys.includes(product));
      if (!found) return null;
      const { verdict, seen, lost, missing } = found;
      const isOur = isOurs && verdict !== 'works';
      return { result: isOur ? 'unsure' : verdict, seen, lost, items: missing, isOurs: isOur };
    });
    // 1つも決まらない回では続けない。同じことを繰り返してしまう。
    const others = decided > 0 ? wanted.filter((target) => !batch.includes(target)) : [];
    if (others.length > 0) await requestCheck(db, context, gameId, 'files');
    return { undecided, left: new Set(others.map(({ productId }) => productId)), isBroken: isOurs };
  }

  /**
   * 「使えない」に、前と同じ手順で動かして答える。動かすのは、知らせた人が受け取った品だけ。
   * undecided は AI で確かめる品、waiting は次に動かすまで答えを待つ品。
   */
  async function runForReports(
    { gameId, id: jobId }: Job,
    { url }: Site,
    files: GameFiles,
    targets: Target[],
  ): Promise<{ undecided: Set<string>; waiting: Set<string> }> {
    const [undecided, waiting] = [new Set<string>(), new Set<string>()];
    const watches = await watchesOf(gameId);
    const wanted: { target: Target; product: CheckedProduct }[] = [];
    let isLeft = false;
    for (const target of targets) {
      const { productId, product, reports, row, promise } = target;
      const watch = watches.get(productId);
      const isSame = row?.promise === promise && row.contentHash === files.hash;
      if (reports.length === 0 || !isSame || !mayRun(row)) continue;
      // 渡せないファイルがあるかもしれない品は、ファイルの見張りが決める。
      if (!watch?.steps || watch.stoppedAt || isUneasy(watch) || row.unopened.length > 0) continue;
      const { plan, isForAi } = await db.transaction((tx) =>
        answerFromRuns(tx, target, {
          ...{ row, runs: watch.runs, missing: missingOf(row), hash: files.hash },
          mayAskAi: isAutomatic(row),
        }),
      );
      if (isForAi) undecided.add(productId);
      if (plan.due.length > 0 || plan.nextRunAt) waiting.add(productId);
      if (isForAi || plan.due.length === 0) continue;
      const items = product.items.filter(({ id }) => plan.due.includes(id)).slice(0, MAX_PRIZES);
      isLeft ||= product.kind === 'gacha' && items.length < plan.due.length;
      wanted.push({ target, product: product.kind === 'gacha' ? { ...product, items } : product });
    }
    if (wanted.length === 0) return { undecided, waiting };
    const left = await opensLeft(db, gameId, {
      ...{ perDay: settings().opensPerDay, isForReports: true },
    });
    const batch = firstBatch(fitting(wanted, left));
    if (batch.length === 0) {
      await runTomorrow(wanted.map(({ target }) => target.productId));
      return { undecided, waiting };
    }
    await db.update(gameChecks).set({ nextAttemptAt: leaseEnd() }).where(eq(gameChecks.id, jobId));
    const startedAt = new Date();
    const ran = await runSteps(gameId, { url, files }, batch, watches, 'reports');
    const { tried, hasFailed } = ran;
    const isOurs = await isOursIfBroken(batch, watches, tried, { startedAt, hasFailed });
    for (const { target, product } of batch) {
      const result = resultsOf(product, tried);
      const at = { hash: files.hash, jobId, startedAt, hasFailed, isOurs, code: files.code };
      if ((await decideForReports(target, result, at)) === 'undecided') {
        undecided.add(target.productId);
      }
    }
    await closeSteps(ran.album, batch, watches, { tried, startedAt, hasFailed, isOurs });
    if (isLeft || isCutShort(batch, wanted)) {
      await requestCheck(db, context, gameId, 'reports');
    }
    return { undecided, waiting };
  }

  /**
   * ガチャの景品のうち、いまの中身でまだ動かしていないものを、AI が作ったのと同じ手順で動かす。
   * 売る前のガチャは、全部が使えると分かったら売り始める。
   * undecided は AI で確かめる品、waiting は売り始めるのを待っている品。
   */
  async function runRest(
    { gameId, id: jobId }: Job,
    { url }: Site,
    files: GameFiles,
    targets: Target[],
    keep: (error: unknown) => void,
  ): Promise<{ undecided: Set<string>; waiting: Set<string> }> {
    const [undecided, waiting] = [new Set<string>(), new Set<string>()];
    const watches = await watchesOf(gameId);
    const now = Date.now();
    const wanted: { target: Target; product: CheckedProduct; isLeft: boolean }[] = [];
    for (const target of targets) {
      const { productId, product } = target;
      const watch = watches.get(productId);
      if (!hasRest(target, watch, files.hash)) continue;
      if (isSelfRun(target.row)) waiting.add(productId);
      const left = restOf(product, watch.runs);
      const open = left.filter(({ id }) => !watch.runs[id]?.missed?.why);
      // AI に見せるのを待っている分だけになった。
      const isAsked = left.some(({ id }) => watch.runs[id]?.askedOn === files.hash);
      if (open.length === 0 && isAsked) undecided.add(productId);
      const due = open.filter(({ id }) => readyAt(watch.runs[id], runWaits()) <= now);
      if (due.length === 0) await wakeForRest(db, watch, open, watch.runs);
      // 何日もかかるときに、後ろの景品が残り続けないように、前に動かしたのが古いものから動かす。
      const items = due
        .toSorted((a, b) => lastRunOf(watch.runs[a.id]).localeCompare(lastRunOf(watch.runs[b.id])))
        .slice(0, MAX_PRIZES);
      if (items.length > 0) {
        wanted.push({
          ...{ target, product: { ...product, items } },
          isLeft: items.length < due.length,
        });
      }
    }
    if (wanted.length === 0) return { undecided, waiting };
    const opens = await opensLeft(db, gameId, {
      ...{ perDay: settings().opensPerDay, isForReports: false },
    });
    const batch = firstBatch(fitting(wanted, opens));
    if (batch.length === 0) {
      await runTomorrow(wanted.map(({ target }) => target.productId));
      await setNote(
        wanted.map(({ target }) => target),
        'tomorrow',
      );
      return { undecided, waiting };
    }
    const startedAt = new Date();
    // 1つのガチャで動かす仕組みが落ちても、ほかの品の確認は続ける。落ちたのも、動かせなかった回に数える。
    const run = async (some: typeof batch) => {
      await db
        .update(gameChecks)
        .set({ nextAttemptAt: leaseEnd() })
        .where(eq(gameChecks.id, jobId));
      return runSteps(gameId, { url, files }, some, watches, 'rest').catch((error: unknown) => {
        keep(error);
        return null;
      });
    };
    const all = await run(batch);
    for (const one of batch) {
      const { target, product } = one;
      const done = all ?? (batch.length > 1 ? await run([one]) : null);
      const { tried, hasFailed } = done ?? { tried: [], hasFailed: true };
      const isOurs = await isOursIfBroken([one], watches, done && tried, { startedAt, hasFailed });
      const at = { hash: files.hash, jobId, startedAt, hasFailed, isOurs, code: files.code };
      const answer = await decideRest(target, resultsOf(product, tried), at);
      if (answer === 'undecided') undecided.add(target.productId);
      if (done)
        await closeSteps(done.album, [one], watches, { tried, startedAt, hasFailed, isOurs });
    }
    if (isCutShort(batch, wanted) || batch.some(({ isLeft }) => isLeft)) {
      await requestCheck(db, context, gameId, 'files');
    }
    return { undecided, waiting };
  }

  /** こちらの仕組みが壊れていたときは、使えなかった分も動かせなかった分も数えず、しばらくしてから動かし直す。 */
  const withoutOurs = (
    added: ReturnType<typeof addResults>,
    { results }: Tried,
    isOurs: boolean,
  ): typeof added => {
    if (!isOurs) return added;
    const ids = results.filter(({ verdict }) => verdict !== 'works').map(({ id }) => id);
    const until = new Date(Date.now() + runWaits().every);
    return { runs: startOver(added.runs, ids, until), broken: [] };
  };

  /** 続けて2回使えなかったか、言い切れないまま終わるか、途中で落ちた品があれば、止めるか人に回す前に見本を動かす。見本も動かなければ、壊れているのはこちら。 */
  async function isOursIfBroken(
    batch: { target: Target; product: CheckedProduct }[],
    watches: ReadonlyMap<string, Watch>,
    tried: Tried[] | null,
    at: { startedAt: Date; hasFailed: boolean },
  ): Promise<boolean> {
    const isInTrouble = ({ target, product }: (typeof batch)[number]) => {
      const before = watches.get(target.productId)?.runs ?? {};
      const result = resultsOf(product, tried ?? []);
      const { runs, broken } = addResults(before, result, { ...at, waits: runWaits() });
      return broken.length > 0 || result.results.some(({ id }) => runs[id]?.missed?.why);
    };
    return (tried === null || batch.some(isInTrouble)) && (await isOurFault(at.startedAt));
  }

  /** まだ動かせない景品を、動かしてよい時刻に動かす。 */
  async function wakeForRest(
    tx: Database | Transaction,
    { productId }: Watch,
    left: CheckedProduct['items'],
    runs: ItemRuns,
  ): Promise<void> {
    const times = left
      .map(({ id }) => readyAt(runs[id], runWaits()))
      .filter((at) => at > Date.now());
    if (times.length === 0) return;
    const at = new Date(Math.min(...times));
    await tx
      .update(fileWatches)
      .set({ nextRunAt: sql`least(${fileWatches.nextRunAt}, ${at.toISOString()}::timestamptz)` })
      .where(eq(fileWatches.productId, productId));
    askFor('checks', at);
  }

  /** 残りの景品を動かした結果を残す。使えない景品があれば止め、全部が使えると分かれば売り始める。 */
  async function decideRest(
    target: Target,
    result: Tried,
    {
      hash,
      jobId,
      startedAt,
      hasFailed,
      isOurs,
      code,
    }: {
      hash: string;
      jobId: string;
      startedAt: Date;
      hasFailed: boolean;
      isOurs: boolean;
      code: CodeFile[];
    },
  ): Promise<'decided' | 'undecided'> {
    const { productId, gameId, product, promise } = target;
    const { answer = 'decided', alert } = await db.transaction(
      async (
        tx,
      ): Promise<{
        answer?: 'undecided';
        alert?: OperatorAlert | undefined;
      }> => {
        const now = await lockProduct(tx, productId);
        const watch = await watchOf(tx, productId);
        const current = await describe(tx, gameId, productId, now?.hint ?? null);
        // 動かしている間に、内容か、売るかどうかが変わった。次の仕事で、いまの内容を見る。
        const isSame = now?.status === target.row?.status && current?.promise === promise;
        if (!now || !watch || !isSame || !hasRest({ ...target, row: now }, watch, hash)) {
          await requestCheck(tx, context, gameId, 'files');
          return {};
        }
        const added = withoutOurs(
          addResults(watch.runs, result, {
            ...{ startedAt, hasFailed, waits: runWaits() },
          }),
          result,
          isOurs,
        );
        // 止める前に、その景品を先頭にして AI に見せる。
        const isUnsure = isBlind(watch.steps as Steps | null, code);
        const lost = isUnsure ? added.broken.map(({ id }) => id) : [];
        const broken = isUnsure ? [] : added.broken;
        // もう見せた景品は、人が見る。
        const isNew = lost.some((id) => added.runs[id]?.askedOn !== hash);
        const runs = giveUp(added.runs, lost, startedAt, hash);
        const left = restOf(product, runs);
        const open = left.filter(({ id }) => !runs[id]?.missed?.why);
        const unproven = [
          ...new Set([...now.unproven.filter((id) => !isProvenRun(runs[id])), ...lost]),
        ];
        await setWatch(tx, productId, { runs });
        const servers = await keepServers(tx, now, hash, result);
        await wakeForRest(tx, watch, open, runs);
        // 「明日、確認します」は、動かしたら消す。まだ残っていれば、次の仕事でまた出す。
        await tx
          .update(productChecks)
          .set({ unproven, ...(now.note === 'tomorrow' && { note: null }) })
          .where(eq(productChecks.productId, productId));
        if (broken.length > 0) {
          await stopForReports(tx, target, { ...now, unproven }, broken, { hash, jobId });
          return {};
        }
        if (isNew) return { answer: 'undecided' };
        // 動かしても言い切れない景品は、ほかの景品を動かし終えてから、人が見る。
        if (left.length > 0 && open.length === 0) {
          const unsure = left.map(({ id }) => id);
          const isDown = left.every(({ id }) => runs[id]?.missed?.why === 'check_failed');
          const cause = isDown ? 'check_failed' : 'prizes_left';
          await tx
            .update(productChecks)
            .set({ unproven: [...new Set([...unproven, ...unsure])] })
            .where(eq(productChecks.productId, productId));
          if (now.status === 'passed') {
            return { alert: await askUrgently(tx, now, { gameId, cause, within: within() }) };
          }
          await tx
            .update(productChecks)
            .set({ reviewSince: new Date(), reviewCause: cause })
            .where(eq(productChecks.productId, productId));
          // 待っている間に届いた「使えない」も、人に回す。
          await requestCheck(tx, context, gameId, 'reports');
          return {};
        }
        if (left.length > 0 || now.status === 'passed') return {};
        if (hasNewServer(now.knownServers, servers)) {
          await tx
            .update(productChecks)
            .set({ reviewSince: new Date(), reviewCause: OUTSIDE_SERVER, note: null })
            .where(eq(productChecks.productId, productId));
          await requestCheck(tx, context, gameId, 'reports');
          return {};
        }
        await tx
          .update(productChecks)
          .set({ status: 'passed', passedAt: new Date(), note: null, askedAt: null })
          .where(eq(productChecks.productId, productId));
        await logCheck(tx, 'system', true, { gameId, productId, name: product.name, reason: null });
        // 待っている間に届いた「使えない」に答える。
        await requestCheck(tx, context, gameId, 'reports');
        return {};
      },
    );
    if (alert) await onOperatorAlert(alert);
    return answer;
  }

  /** 前と同じ手順で、いちどに動かす。 */
  async function runSteps(
    gameId: string,
    { url, files }: { url: string; files: GameFiles },
    batch: { target: Target; product: CheckedProduct }[],
    watches: ReadonlyMap<string, Watch>,
    kind: 'reports' | 'rest',
  ) {
    const stepsOf = ({ target }: (typeof batch)[number]) => watches.get(target.productId)?.steps;
    const [known, keys] = [await productKeys(db, gameId), await lockedKeys(gameId)];
    const album = await albums.open(
      { gameId, kind, hash: files.hash },
      batch.map((one) => ({
        ...{ productId: one.target.productId, keys: [one.product.id] },
        opens: trialsFor(one.product),
        steps: stepsOf(one) ?? null,
      })),
    );
    const ran = await tryAgain(
      { ...withCamera(album), fetchFile },
      {
        ...{ url, sdkUrls, files },
        steps: new Map(batch.map((one) => [one.product.id, stepsOf(one) as Steps])),
        before: new Map(batch.map((one) => [one.product.id, one.target.row?.evidence ?? []])),
        products: batch.map(({ product }) => product),
        known,
        keys,
      },
    ).catch(async (error: unknown) => {
      await album.close(({ productId }) => {
        const one = batch.find(({ target }) => target.productId === productId);
        return one ? { result: 'unsure', reason: 'crashed', tried: triedIds(one.product) } : null;
      });
      throw error;
    });
    return { ...ran, album };
  }

  /** 動かした結果を残す。続けて2回使えなければ決まるので、1回目の写真は、消える場所に置いておく。 */
  const closeSteps = (
    album: Album,
    batch: { target: Target; product: CheckedProduct }[],
    watches: ReadonlyMap<string, Watch>,
    { tried, ...at }: { tried: Tried[]; startedAt: Date; hasFailed: boolean; isOurs: boolean },
  ) =>
    album.close(({ productId }): RunOutcome | null => {
      const one = batch.find(({ target }) => target.productId === productId);
      if (!one) return null;
      const result = resultsOf(one.product, tried);
      const before = watches.get(one.target.productId)?.runs ?? {};
      const { broken: confirmed } = addResults(before, result, { ...at, waits: runWaits() });
      const broken = result.results.filter(({ verdict }) => verdict === 'broken');
      const { seen } = result;
      const idsOf = (some: typeof result.results) => some.map(({ id }) => id);
      const works = result.results.filter(({ verdict }) => verdict === 'works');
      const ran = { seen, tried: idsOf(result.results), working: idsOf(works) };
      if (works.length === result.results.length) return { ...ran, result: 'works' };
      const isSure = works.length + broken.length === result.results.length;
      const other = result.results.find(({ verdict }) => verdict !== 'works')?.verdict ?? null;
      if (at.isOurs || broken.length === 0) {
        // こちらの故障なら、使えなかったのは品のせいではない。
        const reason = at.isOurs ? null : other;
        return { ...ran, result: 'unsure', reason, isOurs: at.isOurs };
      }
      return {
        ...{ ...ran, result: 'broken', reason: broken[0]?.reason ?? null },
        items: idsOf(broken),
        // 決められなかった景品が混ざっていれば、人が見る。
        isFirst: isSure && confirmed.length === 0,
        // 売る前に使えないと分かった品は、開発者が直す。
        isPrivate: isSure && isSelfRun(one.target.row),
      };
    });

  /** 写真を受け取りながら動かす。 */
  const withCamera = ({ camera }: Album) => ({ ...settings(), ...(camera && { camera }) });

  /**
   * いまある記録で答えられる分に答え、残りをいつ動かすかを返す。missing は、使えないと分かった品。
   * 動かしても決められない分は、売っている品なら AI に手順を作り直させる(isForAi)。
   * 同じ中身を AI がもう見ていれば、何度見せても同じなので、人が決める。
   */
  async function answerFromRuns(
    tx: Transaction,
    { productId, product, reports }: Target,
    {
      row,
      runs,
      missing,
      hash,
      mayAskAi,
    }: { row: CheckRow; runs: ItemRuns; missing: string[]; hash: string; mayAskAi: boolean },
  ): Promise<{ plan: Plan; isForAi: boolean }> {
    const isLost = ({ got }: OpenReport) =>
      product.kind === 'gacha' ? missing.some((id) => id in got) : missing.length > 0;
    const plan = planRuns(
      product,
      reports.filter((report) => !isLost(report)),
      { runs, now: new Date(), waits: runWaits() },
    );
    const answer = (orderIds: string[], how: Omit<Parameters<typeof answerReports>[2], 'hash'>) =>
      answerReports(tx, inArray(itemReports.orderId, orderIds), { ...how, hash });
    await answer(
      reports.filter(isLost).map(({ orderId }) => orderId),
      { verdict: 'broken' },
    );
    await answer(plan.answered, { verdict: 'works' });
    await answer(plan.unknown, { verdict: 'unsure', cause: CONTENTS_CHANGED });
    const isForAi =
      mayAskAi &&
      row.reportedHash !== hash &&
      plan.unsure.some(({ why }) => why !== 'check_failed');
    if (!isForAi) {
      for (const { orderId, why } of plan.unsure) {
        await answer([orderId], { verdict: 'unsure', cause: why });
      }
    }
    await setWatch(tx, productId, { nextRunAt: plan.nextRunAt });
    if (plan.nextRunAt) askFor('checks', plan.nextRunAt);
    return { plan, isForAi };
  }

  /** AI が「動く」と確かめた品の知らせに答える。確かめていない品を受け取った人には、そう答えない。 */
  async function answerWorks(
    tx: Transaction,
    { gameId, product, reports }: Target,
    hash: string,
  ): Promise<void> {
    const tried = triedIds(product);
    const isTried = ({ got }: OpenReport) =>
      product.kind !== 'gacha' || Object.keys(got).every((id) => tried.includes(id));
    const gone = reports.filter((report) => isGone(product, report));
    const rest = reports.filter((report) => !gone.includes(report));
    await answerReports(tx, theirs({ reports: gone }), {
      ...{ verdict: 'unsure', cause: CONTENTS_CHANGED, hash },
    });
    await answerReports(tx, theirs({ reports: rest.filter(isTried) }), { verdict: 'works', hash });
    // 1回で動かせる数を超えた分は、次の仕事で動かす。
    if (!rest.every(isTried)) await requestCheck(tx, context, gameId, 'reports');
  }

  async function decideForReports(
    target: Target,
    result: Tried,
    {
      hash,
      jobId,
      startedAt,
      hasFailed,
      isOurs,
      code,
    }: {
      hash: string;
      jobId: string;
      startedAt: Date;
      hasFailed: boolean;
      isOurs: boolean;
      code: CodeFile[];
    },
  ): Promise<'decided' | 'undecided'> {
    const { productId, gameId, promise, row: known } = target;
    return db.transaction(async (tx) => {
      const now = await lockProduct(tx, productId);
      const watch = await watchOf(tx, productId);
      const current = await describe(tx, gameId, productId, now?.hint ?? null);
      const isSame = now?.status === known?.status && now?.contentHash === hash;
      // 動かしている間に、内容か、売るかどうかが変わった。いまの内容で、もう一度決める。
      if (!now || !watch || !isSame || !mayRun(now) || current?.promise !== promise) {
        await requestCheck(tx, context, gameId, 'reports');
        return 'decided';
      }
      const added = withoutOurs(
        addResults(watch.runs, result, {
          ...{ startedAt, hasFailed, waits: runWaits() },
        }),
        result,
        isOurs,
      );
      // 場所やキーの操作は、外れても分からない。止める前に1回だけ、AI に手順を作り直させる。
      const isUnsure = isBlind(watch.steps as Steps | null, code);
      // 景品ごとに、いまの手順で動いたかを見る。
      const isShown = added.broken.every(({ id }) => {
        const { askedOn, at } = added.runs[id] ?? {};
        return askedOn === hash && at !== undefined;
      });
      const mustAsk = isUnsure && isAutomatic(now) && !isShown;
      // 止めたガチャで、手順を作ったあとにページが変わっていれば、外れただけかもしれない。返金せず、人が見る。
      const isOld = isUnsure && isHalfSeen(now) && watch.provenHash !== hash;
      const broken = mustAsk || isOld ? [] : added.broken;
      const runs =
        mustAsk || isOld
          ? giveUp(
              added.runs,
              added.broken.map(({ id }) => id),
              startedAt,
              hash,
            )
          : added.runs;
      await setWatch(tx, productId, { runs });
      await keepServers(tx, now, hash, result);
      if (broken.length > 0) await stopForReports(tx, target, now, broken, { hash, jobId });
      const missing = [...missingOf(now), ...(broken.length > 0 ? unusable(target, broken) : [])];
      const { plan, isForAi } = await answerFromRuns(tx, target, {
        ...{ row: now, runs, missing, hash },
        mayAskAi: isAutomatic(now) && broken.length === 0,
      });
      if (isForAi) return 'undecided';
      // すぐに動かしてよい分が残っていれば、続けて仕事を頼む。
      if (plan.due.length > 0) await requestCheck(tx, context, gameId, 'reports');
      return 'decided';
    });
  }

  /** 続けて2回動かしても使えなかった品を止めて、受け取った人に返金する。 */
  async function stopForReports(
    tx: Transaction,
    target: Target,
    now: CheckRow,
    broken: Tried['results'],
    { hash, jobId }: { hash: string; jobId: string },
  ): Promise<void> {
    const { productId, gameId, product } = target;
    const isGacha = product.kind === 'gacha';
    const missing = [...missingOf(now), ...unusable(target, broken)];
    const item = isGacha ? namesOf(product.items.filter(({ id }) => missing.includes(id))) : null;
    const reason = isGacha ? 'prize_missing' : (broken[0]?.reason ?? 'no_effect');
    const selling = now.status === 'passed';
    await tx
      .update(productChecks)
      .set({
        ...{ status: 'stopped', reason, item, missing, checkedAt: new Date(), contentHash: hash },
        ...{ advice: null, byPerson: false, mayKeep: false, askedAt: null, note: null },
        ...(isGacha ? { unproven: [...new Set([...now.unproven, ...missing])] } : {}),
      })
      .where(eq(productChecks.productId, productId));
    // 運営の一覧にも出す。ガチャでは、使えない景品を受け取った人の分だけ。
    const receivers = tx
      .select({ orderId: itemGrants.orderId })
      .from(itemGrants)
      .innerJoin(items, eq(items.id, itemGrants.itemId))
      .where(inArray(items.key, missing));
    await tx
      .update(itemReports)
      .set({ verdict: 'broken' })
      .where(
        and(
          ...[eq(itemReports.productId, productId), eq(itemReports.status, 'person')],
          isGacha ? inArray(itemReports.orderId, receivers) : undefined,
        ),
      );
    // もう止めてあるガチャで、別の景品も使えないと分かっただけなら、同じ知らせを送り直さない。
    if (isHalfSeen(now)) return;
    await logCheck(tx, 'system', false, { gameId, productId, name: product.name, reason });
    await tellBroken(tx, { gameId, productId, reason, item, selling, key: jobId });
    if (selling) await tellBuyers(tx, gameId, productId);
  }

  /** 動かす時刻が来た「使えない」の仕事を頼む。 */
  async function wakeRuns(): Promise<void> {
    await db.transaction(async (tx) => {
      const due = await tx
        .update(fileWatches)
        .set({ nextRunAt: null })
        .from(products)
        .where(and(eq(products.id, fileWatches.productId), lte(fileWatches.nextRunAt, new Date())))
        .returning({ gameId: products.gameId });
      for (const gameId of new Set(due.map((one) => one.gameId))) {
        // 買った人を待たせていなければ、急がない。しばらく売れていない商品まで、AI で見直さない。
        const isAsked = await tx.$count(
          itemReports,
          and(
            eq(itemReports.status, 'checking'),
            inArray(
              itemReports.productId,
              tx.select({ id: products.id }).from(products).where(eq(products.gameId, gameId)),
            ),
          ),
        );
        await requestCheck(tx, context, gameId, isAsked > 0 ? 'reports' : 'files');
      }
    });
  }

  async function decideAgain(
    target: Target,
    before: Watch,
    result: Replayed,
    { hash, jobId }: { hash: string; jobId: string },
  ): Promise<'decided' | 'undecided'> {
    const { productId, gameId, product, promise } = target;
    return db.transaction(async (tx) => {
      const now = await lockProduct(tx, productId);
      const watch = await watchOf(tx, productId);
      // 動かしている間に、内容かファイルの様子が変わった。次に見たときに決める。
      if (!now || !watch || now.status !== target.row?.status) return 'decided';
      if (isDecidedSince(now, target.row)) return 'decided';
      if (watch.found !== before.found || watch.isWanted !== before.isWanted) return 'decided';
      if ((await describe(tx, gameId, productId, now.hint))?.promise !== promise) return 'decided';
      const isSamePage = watch.provenHash === hash;
      // 前は渡せていたのに、ゲームがいまも頼み、渡せなかったファイル。
      const lost = lostIn(watch, product, result);
      if (lost.length > 0 || (isSamePage && result.verdict === 'broken')) {
        // 人が前に通した品は、渡せないと言い切れるときだけ、自動で止める。
        const isSure = lost.length > 0 || now.overruled.length === 0;
        // ファイルは全部戻ったのに使えない景品がある。ファイルのせいではないので、ふつうの確認で決める。
        if (lost.length === 0 && now.unproven.length > 0 && wasFine(watch)) return 'undecided';
        if (!isSure || now.overruled.includes(FILES_MISSING)) return 'undecided';
        const { missing } = result;
        await stopForFiles(tx, target, now, watch, { missing, lost, hash, jobId });
        return 'decided';
      }
      if (result.verdict !== 'works' || !isSamePage) return 'undecided';
      // 前に使えないと分かった景品が残っていれば、ふつうの確認に任せる。
      const proven = triedIds(product);
      const unproven = now.unproven.filter((id) => !proven.includes(id));
      if (product.items.some(({ id }) => unproven.includes(id))) return 'undecided';
      const isBack = now.status === 'stopped';
      const isRest = restOf(product, ranAt(proven, new Date())).length > 0;
      // 残りの景品を動かす手順がない。
      if (isBack && isRest && !watch.steps) return 'undecided';
      // 名前や置き場所が変わった。もう頼まれないファイルは、見張りから外す。取れなかったものは、残しておく。
      await startWatch(tx, productId, {
        files: together(result.paid, unreadIn(watch, product, result)),
        ...{ steps: null, provenHash: hash, promise },
        runs: keepTimes(
          ranAt(proven, new Date()),
          watch.runs,
          product.items.map(({ id }) => id),
        ),
      });
      if (isRest) await requestCheck(tx, context, gameId, 'files');
      const outside = addServers(now.outside, hash, result);
      const isAsking = isBack && !isRest && hasNewServer(now.knownServers, outside);
      const isSold = isBack && !isRest && !isAsking;
      await tx
        .update(productChecks)
        .set({
          ...{ lockedFiles: result.locked, unopened: [], missing: [], unproven, outside },
          ...{ note: null, askedAt: null },
          ...(isSold ? { status: 'passed', reason: null, passedAt: new Date() } : {}),
          ...(isBack && !isSold ? { status: 'waiting', reason: null } : {}),
          ...(isBack || isAboutFiles(now.reviewCause)
            ? { reviewSince: null, reviewCause: null, reviewBy: null }
            : {}),
          ...(isAsking ? { reviewSince: new Date(), reviewCause: OUTSIDE_SERVER } : {}),
        })
        .where(eq(productChecks.productId, productId));
      const { name } = product;
      if (isSold) await logCheck(tx, 'system', true, { gameId, productId, name, reason: null });
      return 'decided';
    });
  }

  /** 買った人にファイルを渡せないので、販売を止める。戻れば自動でまた売る。買った人への知らせは、しばらく待つ。 */
  async function stopForFiles(
    tx: Transaction,
    target: Pick<Target, 'productId' | 'gameId' | 'product' | 'reports'>,
    now: CheckRow,
    watch: Watch,
    {
      missing: seen,
      lost,
      hash,
      jobId,
    }: { missing: string[]; lost: WatchedFile[]; hash: string; jobId: string },
  ): Promise<void> {
    const { productId, gameId, product } = target;
    const at = new Date();
    const isNew = watch.stoppedAt === null;
    const some = [...new Set([...seen, ...lost.flatMap(({ item }) => item ?? [])])];
    const isAll = some.length === 0 && product.kind === 'grant';
    const missing = isAll ? product.items.map(({ id }) => id) : some;
    await tx
      .update(productChecks)
      .set({
        ...{ status: 'stopped', reason: FILES_MISSING, item: null, missing, checkedAt: at },
        ...{ advice: null, byPerson: false, mayKeep: false, askedAt: null, contentHash: hash },
        note: !isNew && now.askedAt ? 'same_content' : null,
        // どの景品がファイルのせいで使えないかは、言い切れないことがある。戻ったら、もう一度動かして確かめる。
        ...(product.kind === 'gacha'
          ? { unproven: [...new Set([...now.unproven, ...missing, ...triedIds(product)])] }
          : {}),
        ...{ reviewSince: null, reviewCause: null, reviewBy: null },
      })
      .where(eq(productChecks.productId, productId));
    const stoppedAt = watch.stoppedAt ?? at;
    const nextLookAt = isNew ? new Date(at.getTime() + (waits().stopped[0] ?? DAY)) : null;
    await setWatch(tx, productId, {
      ...{ stoppedAt, countedFrom: watch.countedFrom ?? at },
      ...{ isWanted: false, goneAt: null, pendingAt: null, tried: watch.found },
      // 止め直しただけなら、次に見る時刻はそのまま。
      ...(isNew ? { nextLookAt, toldAt: null } : {}),
    });
    if (nextLookAt) askFor('checks', nextLookAt);
    await answerReports(tx, theirs(target), { verdict: 'broken', hash });
    await tx
      .update(itemReports)
      .set({ verdict: 'broken' })
      .where(
        and(
          ...[eq(itemReports.productId, productId), eq(itemReports.status, 'person')],
          // サーバーのことで答えを待つ分は、ファイルが戻ったあとも、人が決めるまで残す。
          isNull(itemReports.answerBy),
        ),
      );
    // ほかのわけで止まっていた品なら、直し方が変わったので知らせる。
    if (!isNew && now.reason === FILES_MISSING) return;
    const reason = FILES_MISSING;
    const selling = now.status === 'passed';
    await logCheck(tx, 'system', false, { gameId, productId, name: product.name, reason });
    const files = (lost.length > 0 ? lost : watch.files).map(({ path }) => path);
    await tellBroken(tx, {
      ...{ gameId, productId, reason, item: null, selling, key: jobId, files },
    });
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
    // 人に回すと、期限までに見なければ販売が止まる。その前に、こちらの故障でないかを見る。
    if (reason === 'check_failed' && (await isOurFault(new Date()))) return waitForUs(job);
    await finish(job, 'failed');
    await handOver(targets, reason);
    const isSelling = ({ row, promise }: Target) =>
      row?.status === 'passed' && row.promise === promise;
    for (const { productId } of targets.filter(isSelling)) {
      await keepWithLimit(job.gameId, productId, reason);
    }
    // まだ売れない品は、人が見る。
    // 開けないために止めた品は、開けたのに確かめられなければ、もう自動では戻らない。
    const isLeftStopped = ({ row }: Target) =>
      row?.status === 'stopped' && !(reason === 'check_failed' && row.reason === UNREACHABLE);
    const stuck = targets.filter((target) => !isSelling(target) && !isLeftStopped(target));
    if (stuck.length === 0 && targets.every(({ reports }) => reports.length === 0)) return;
    for (const target of stuck) {
      const answer = await holdIfDoubtful(target, [], { hash: null, jobId: job.id });
      if (answer === 'held') continue;
      await db.transaction(async (tx) => {
        const now = await lockProduct(tx, target.productId);
        await askOperator(tx, target.productId, reason);
        if (now?.status !== 'stopped' || now.reason !== UNREACHABLE) return;
        await tx
          .update(productChecks)
          .set({ status: 'waiting', reason: null })
          .where(eq(productChecks.productId, target.productId));
      });
    }
    await onOperatorAlert({ kind: 'check_failed', gameId: job.gameId, reason });
  }

  /** 思わぬ失敗のあと、まだ結果の出ていない品だけをやり直す。 */
  async function retryAfter(job: Job): Promise<void> {
    const { targets } = await targetsOf(job.gameId);
    const page = await db.query.gamePages.findFirst({ where: eq(gamePages.gameId, job.gameId) });
    const watches = await watchesOf(job.gameId);
    const isSettled = ({ productId, row, promise, reports }: Target) =>
      reports.length === 0 &&
      !watches.get(productId)?.isWanted &&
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

  /** 売っている品のうち、内容かページが変わったものが、決まりで売れない品になっていないかだけを見る。ゲームは動かさない。 */
  async function screenOnSale(targets: Target[], files: GameFiles, jobId: string): Promise<void> {
    const page = risksOnPage(files.code);
    for (const target of targets) {
      const { row, productId, promise } = target;
      const screened = screenOf(promise, files.hash);
      if (row?.status !== 'passed' || row.screened === screened) continue;
      if ((await holdIfDoubtful(target, page, { hash: files.hash, jobId })) !== null) continue;
      await db
        .update(productChecks)
        .set({ screened })
        .where(eq(productChecks.productId, productId));
    }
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
      // 確かめている間に、運営が売らないと決めた。その答えは、もう届けてある。
      if (now?.status === 'stopped' && !isBanned(now) && isDecidedSince(now, known)) return;
      // 確かめている間に、鍵を作り直した。前の鍵で見た結果は使わない。
      if (isWaitingForFiles(product, await oldFiles(tx, gameId))) {
        return void (await answerReports(tx, theirs(target), {
          ...{ verdict: 'unsure', cause: KEYS_LOST, hash: null },
        }));
      }
      const selling = now?.status === 'passed' && now.promise === promise;
      const watch = await watchOf(tx, productId);
      const isWatched = selling || (watch?.stoppedAt != null && now?.promise === promise);
      const lost = watch && !wasFine(watch) ? lostIn(watch, product, finding) : [];
      // 運営が、確かめている間に売らないと決めていれば、下でその結果を残す。
      if (now && !isBanned(now) && watch && isWatched && lost.length > 0) {
        // ここで初めて分かった。差し替えの途中かもしれないので、もう一度見てから決める。
        if (isBeforeSecondLook(watch)) return;
        if (!now.overruled.includes(FILES_MISSING)) {
          const missing = finding.verdict === 'broken' ? finding.missing : [];
          return stopForFiles(tx, target, now, watch, { missing, lost, hash, jobId });
        }
      }
      /** 前に買った人にファイルを渡せないまま、商品の内容が変わった。いまの内容だけを見て、片付いたとはしない。 */
      const isMoved =
        watch?.stoppedAt != null && (lost.length > 0 || isMovedAway(watch, product, promise));
      /** 有料のファイルが変わったので、確かめ直している。 */
      const isByFiles = isWatched && watch?.isWanted === true;
      const read = { files: finding.paid.slice(0, MAX_WATCHED), steps: finding.steps };
      if (watch?.isWanted) {
        await setWatch(tx, productId, {
          ...{ isWanted: false, goneAt: null, pendingAt: null, tried: watch.found },
        });
      }
      // 人が「動いている」と決めるかもしれないので、まだ売れない品の分も残す。
      if (!selling && !watch?.stoppedAt && read.files.length > 0) {
        await startWatch(tx, productId, { ...read, provenHash: null, promise });
      }
      /** この仕事の前の見回りで、開かないと分かっているファイル。 */
      const left = now?.unopened ?? [];
      // 前に使えないと分かった景品は、使えると確かめるまで忘れない。商品から外した分も、戻せば思い出す。
      const isBad =
        finding.verdict === 'broken' &&
        product.kind === 'gacha' &&
        finding.reason !== KEPT_AFTER_REFUND;
      const proven =
        finding.verdict === 'works'
          ? triedIds(product)
          : finding.verdict === 'broken'
            ? finding.proven
            : [];
      const unproven = [
        ...new Set([...(now?.unproven ?? []), ...(isBad ? triedIds(product) : [])]),
      ].filter((id) => !proven.includes(id));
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
        unproven,
        ...{ advice: null, byPerson: false },
        mayKeep: finding.verdict === 'works' && finding.mayKeep,
        outside: addServers(now?.outside ?? null, hash, finding),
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
      // ゲームのサーバーのことで届いた「使えない」は、確かめ直しても、人が答えるまで残す。もう使わなくなって動けば、要らない。
      const isOver = finding.verdict === 'works' && common.outside === null;
      if (isOver) {
        await tx
          .update(itemReports)
          .set({ answerBy: null })
          .where(eq(itemReports.productId, productId));
      }
      const answerBy = await answerDue(tx, productId);
      const isAsked = answerBy !== null;
      const save = (values: Partial<typeof productChecks.$inferInsert>) =>
        tx
          .insert(productChecks)
          .values({ productId, ...common, ...values })
          .onConflictDoUpdate({ target: productChecks.productId, set: { ...common, ...values } });
      const settled = { reviewSince: null, reviewCause: null, reviewBy: null };

      // 人が前に退けたのと同じ判断なら、自動では止めずに、もう一度人が見る。
      const overruled = now?.overruled ?? [];
      const isKnown = (reason: string) =>
        overruled.includes(reason) || (isByFiles && overruled.includes(FILES_MISSING));
      const isSame = finding.verdict === 'broken' && isKnown(finding.reason);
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
      // 1回で動かせる数を超えた景品は、続けて同じ手順で動かす。
      const isRest =
        finding.verdict === 'works' &&
        restOf(product, ranAt(triedIds(product), startedAt)).length > 0;
      const isLeft = finding.verdict === 'works' && isMoved;
      // 人が期限までに答えなかった品は、答えるまで売り始めない。
      const isOverdue = answerBy !== null && answerBy.getTime() <= Date.now();
      const isHeld = finding.verdict === 'works' && isOverdue && now?.status !== 'passed';
      if (finding.verdict === 'unsure' || isSame || isPartly || isLeft || isHeld) {
        const cause =
          finding.verdict === 'unsure'
            ? finding.reason
            : isPartly
              ? 'file_unopened'
              : isLeft
                ? FILES_LEFT
                : isHeld
                  ? OUTSIDE_SERVER
                  : 'passed_by_person';
        const isUnknown = isByFiles && selling && finding.verdict === 'unsure';
        const shown = isUnknown ? FILES_CHANGED : cause;
        await answerReports(tx, theirs(target), { verdict: 'unsure', cause, hash });
        // 運営の一覧に、前の「動かない」や「動く」を残さない。
        if (isPartly) {
          await tx
            .update(itemReports)
            .set({ verdict: 'unsure' })
            .where(and(eq(itemReports.productId, productId), eq(itemReports.status, 'person')));
        }
        // 人が「動いている」と決めたら、いま使っているファイルを見張る。
        if (watch && (isWatched || watch.stoppedAt) && read.files.length > 0) {
          const added = watch.stoppedAt
            ? read.files.map((file) => ({ ...file, isNew: true }))
            : read.files;
          const files = together(watch.files, added);
          await setWatch(tx, productId, { files, ...(isByFiles && { tried: markOf(files) }) });
        }
        // 売っている品は、動かないと分かったときだけ止める。
        const kept = selling
          ? {}
          : { status: 'waiting' as const, reason: null, item: null, reviewBy: null };
        if (cause === 'not_sure' && !selling && hint === null) {
          await save({ ...kept, reason: 'needs_hint', ...settled });
        } else {
          const reviewSince = now?.reviewSince ?? new Date();
          await save({ ...kept, reviewSince, reviewCause: doubted ?? shown, suspects });
          // 前に動くと分かったのは、前の中身のこと。変わったあとを誰も見ないまま、売り続けることはしない。
          // 「使えない」が届いていれば、答えるときに、もっと短い期限を付ける。
          if (selling && (doubted || reports.length === 0)) {
            return askUrgently(tx, now, { gameId, cause: doubted ?? shown, within: within() });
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
      // ファイルがすべて戻っているなら、動かないのはページのせい。
      const isFilesFault = isByFiles && !wasFine(watch);
      if (isFilesFault && verdict === 'broken' && isFirm && finding.verdict === 'broken') {
        const { missing } = finding;
        return stopForFiles(tx, target, now, watch, { missing, lost, hash, jobId });
      }
      // 前と同じファイルが戻った。ページが壊れていても、ファイルのために売上を待たせるのは終わりにする。
      const isBack = watch?.files.every(({ isNew, last }) => isNew || last?.state === 'same');
      if (watch?.stoppedAt && !works && isBack) await setWatch(tx, productId, calm);
      // 開かないファイルがあれば、「動いています」とは答えず、人に回す。
      const isUnopened = verdict === 'works' && !isAllOpened;
      if (verdict === 'works' && !isUnopened) await answerWorks(tx, target, hash);
      else {
        await answerReports(tx, theirs(target), {
          hash,
          verdict: isFirm && !isUnopened ? verdict : 'unsure',
          cause: isUnopened ? 'file_unopened' : isFirm ? null : 'broken_after_person',
        });
      }
      // 人が見ている分は、運営の一覧に出す結果だけを新しくする。サーバーのことで答えを待つ間は、そのままにする。
      await tx
        .update(itemReports)
        .set({ verdict: isUnopened ? 'unsure' : verdict })
        .where(
          and(
            ...[eq(itemReports.productId, productId), eq(itemReports.status, 'person')],
            isNull(itemReports.answerBy),
          ),
        );
      // 売る前のガチャは、残りの景品も使えると分かるまで、売り始めない。
      const isHeldBack = isRest && !selling;
      // 買った人だけが使うサーバーの中身は見られないので、全部を動かし終えてから、人が1回見る。
      const isAsking =
        works && !isRest && !selling && hasNewServer(now?.knownServers ?? [], common.outside);
      const review =
        !works && overruled.length > 0
          ? { reviewSince: new Date(), reviewCause: 'broken_after_person', reviewBy: null }
          : isAsking
            ? {
                reviewSince: now?.reviewSince ?? new Date(),
                ...{ reviewCause: OUTSIDE_SERVER, reviewBy: null },
              }
            : settled;
      await save({
        ...{
          status: !works ? 'stopped' : isHeldBack || isAsking ? 'waiting' : 'passed',
          reason,
          item,
          ...review,
        },
        ...(works ? { overruled: [] } : {}),
        ...(works && !isHeldBack && !isAsking ? { passedAt: new Date() } : {}),
        suspects,
      });
      if (works) {
        // 今回は読まなかったファイルも見張り続ける。ファイルが変わったあとなら、いま使っているものだけにする。
        const kept = watch
          ? isByFiles || watch.stoppedAt
            ? unreadIn(watch, product, finding)
            : filesFor(watch.files, product.items)
          : [];
        const files = together(read.files, kept);
        const before = watch?.runs ?? {};
        const ids = product.items.map(({ id }) => id);
        const ran = keepTimes(ranAt(triedIds(product), startedAt), before, ids);
        const runs = keepAsked(ran, before, hash);
        await startWatch(tx, productId, { ...read, files, provenHash: hash, promise, runs });
        if (isRest) await requestCheck(tx, context, gameId, 'files');
      }
      if (isHeldBack || isAsking) return;
      if (works && selling && doubted) {
        return askUrgently(tx, now, { gameId, cause: doubted, within: within() });
      }
      // 売っている間に付いた期限は、そのまま続ける。
      if (works && isAsked && now?.status === 'passed' && now.reviewBy) {
        await askUrgently(tx, now, { gameId, cause: OUTSIDE_SERVER, within: within() });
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

  /**
   * 「使えない」に人が答える期限がある品を、期限のないまま売り続けない。
   * 止まった品がまた売られたり、ほかのわけの期限が外れたりしても、ここで元の期限に戻す。過ぎていれば、次の見直しで止まる。
   */
  async function keepDeadlines(): Promise<void> {
    const due = db
      .select({ productId: itemReports.productId })
      .from(itemReports)
      .where(and(eq(itemReports.status, 'person'), isNotNull(itemReports.answerBy)));
    const rows = await db
      .select({ productId: productChecks.productId, gameId: products.gameId })
      .from(productChecks)
      .innerJoin(products, eq(products.id, productChecks.productId))
      .where(
        and(
          eq(productChecks.status, 'passed'),
          or(inArray(productChecks.productId, due), eq(productChecks.reviewCause, OUTSIDE_SERVER)),
        ),
      );
    for (const { productId, gameId } of rows) {
      const alert = await db.transaction(async (tx) => {
        const now = await lockProduct(tx, productId);
        if (now?.status !== 'passed') return;
        const until = await answerDue(tx, productId);
        if (!until) {
          // ほかの画面から返金したなどで、答えを待つ知らせがもうない。
          if (now.reviewCause !== OUTSIDE_SERVER) return;
          await tx
            .update(productChecks)
            .set({ reviewSince: null, reviewCause: null, reviewBy: null })
            .where(eq(productChecks.productId, productId));
          return;
        }
        if (now.reviewBy && now.reviewBy <= until) return;
        // 鍵を作り直した品は、もう売っていない。
        if (await waitsForFiles(tx, gameId, productId)) return;
        return askUrgently(tx, now, { gameId, cause: now.reviewCause ?? OUTSIDE_SERVER, until });
      });
      if (alert) await onOperatorAlert(alert);
    }
  }

  /**
   * こちらの仕組みが壊れている間は、運営の期限を数えない。
   * 直ったら、そのために人に回した「使えない」を確かめ直す。運営が先に答えた分は、そのままにする。
   */
  const pauseDeadlines = (): Promise<void> =>
    pause(async (tx, { from, to, isOver }) => {
      const later = (until: AnyPgColumn, since: AnyPgColumn) =>
        sql`${until} + greatest(${to.toISOString()}::timestamptz - greatest(${from.toISOString()}::timestamptz, ${since}), interval '0')`;
      await tx
        .update(productChecks)
        .set({ reviewBy: later(productChecks.reviewBy, productChecks.reviewSince) })
        .where(isNotNull(productChecks.reviewBy));
      await tx
        .update(itemReports)
        .set({ answerBy: later(itemReports.answerBy, itemReports.createdAt) })
        .where(and(eq(itemReports.status, 'person'), isNotNull(itemReports.answerBy)));
      if (!isOver) return;
      /** 運営がまだ答えていない、2日待っても答えられなかった知らせと、そのせいで人を待つ知らせ。 */
      const isOurs = and(
        ...[eq(itemReports.status, 'person'), eq(itemReports.verdict, 'unsure')],
        inArray(itemReports.cause, [LATE, 'in_review']),
      );
      const isOthers = tx
        .select({ one: sql`1` })
        .from(itemReports)
        .innerJoin(orders, eq(orders.id, itemReports.orderId))
        .where(
          and(
            eq(itemReports.productId, productChecks.productId),
            inArray(orders.status, DELIVERED),
            ...[eq(itemReports.status, 'person'), eq(itemReports.verdict, 'unsure')],
            // 期限が付いたあとに人に回した分だけを見る。前の分の期限は、もう片付いている。
            sql`${itemReports.answeredAt} > ${productChecks.reviewSince} - interval '1 minute'`,
            // 中身が変わった分は、期限を付けずに運営が見る。
            notInArray(itemReports.cause, [LATE, 'in_review', CONTENTS_CHANGED]),
          ),
        );
      // ほかのわけでも人を待っている商品は、期限を残す。
      const held = await tx
        .select({
          id: productChecks.productId,
          unproven: productChecks.unproven,
          gameId: products.gameId,
        })
        .from(productChecks)
        .innerJoin(products, eq(products.id, productChecks.productId))
        .where(
          and(
            or(eq(productChecks.status, 'passed'), eq(productChecks.reason, UNREACHABLE)),
            eq(productChecks.reviewCause, LATE),
            notExists(isOthers),
          ),
        )
        .for('update', { of: productChecks });
      const freed: string[] = [];
      for (const { id, unproven, gameId } of held) {
        // 動くと言えていない景品を売っている品は、人が見る。
        const now = unproven.length > 0 ? await describe(tx, gameId, id, null) : null;
        if (!now?.product.items.some((item) => unproven.includes(item.id))) freed.push(id);
      }
      await tx
        .update(productChecks)
        .set({ reviewSince: null, reviewCause: null, reviewBy: null })
        .where(inArray(productChecks.productId, freed));
      const again = await tx
        .update(itemReports)
        .set({
          ...{ status: 'checking', verdict: null, cause: null, answeredAt: null },
          ...{ answerBy: null, createdAt: to },
        })
        .where(and(isOurs, or(eq(itemReports.cause, LATE), inArray(itemReports.productId, freed))))
        .returning({ productId: itemReports.productId });
      const ids = [...freed, ...again.map((one) => one.productId)];
      const rows = await tx
        .selectDistinct({ gameId: products.gameId })
        .from(products)
        .where(inArray(products.id, [...new Set(ids)]));
      for (const { gameId } of rows) await requestCheck(tx, context, gameId, 'reports');
    });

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
        // ファイルを渡せないかもしれないまま止まる。その間の売上は、振り込まずに待つ。
        await holdForFiles(tx, row.productId, { isTold: false });
        await suspend(tx, row, UNREVIEWED);
      });
    }
  }

  /**
   * ページを開けなかった。時間をおいて2回続いたら止め、開けるようになればまた売る。
   * ほかのゲームも開けていなければ、こちらの故障かもしれないので、人が通した品だけを止め、ほかは期限を付けて人に回す。
   * 人が「開けないが動いている」と決めた品は、開けないことでは止めない。
   * 売れるたびに見に行くので、前に数えてから restMs たっていない回は、数えない。
   * 同じ回を2つのワーカーが見に行くことがある。見に行く前に読んだ known から変わっていれば、もう済んだ回として数えない。
   */
  async function markUnreachable(
    gameId: string,
    known: PageTimes | null,
    restMs: number,
  ): Promise<void> {
    /** 前に開けなかった時刻。今回が1回目なら null。 */
    const before = await db.transaction(async (tx): Promise<Date | null> => {
      const failedAt = new Date();
      const [first] = await tx
        .insert(gamePages)
        .values({ gameId, hash: '', failedAt, triedAt: failedAt })
        .onConflictDoNothing()
        .returning();
      if (first) return null;
      const page = one(
        await tx.select().from(gamePages).where(eq(gamePages.gameId, gameId)).for('update'),
      );
      const isSame = (key: keyof PageTimes) => page[key]?.getTime() === known?.[key]?.getTime();
      const isCounted =
        page.failedAt === null || page.failedAt.getTime() + restMs <= failedAt.getTime();
      const isNew = known && isSame('seenAt') && isSame('failedAt');
      if (!isNew || !isCounted) {
        await tx.update(gamePages).set({ triedAt: failedAt }).where(eq(gamePages.gameId, gameId));
        return null;
      }
      await tx
        .update(gamePages)
        .set({ failedAt, triedAt: failedAt })
        .where(eq(gamePages.gameId, gameId));
      return page.failedAt;
    });
    if (!before) return;
    const isOwn = await isItsOwnFault(db, gameId, before);
    const rows = await db
      .select({ productId: productChecks.productId })
      .from(productChecks)
      .innerJoin(products, eq(products.id, productChecks.productId))
      .where(and(eq(products.gameId, gameId), eq(productChecks.status, 'passed')));
    for (const { productId } of rows) {
      const isStopped = await db.transaction(async (tx) => {
        const now = await lockProduct(tx, productId);
        if (now?.status !== 'passed' || (!isOwn && now.overruled.length === 0)) return false;
        if (now.overruled.includes(UNREACHABLE)) return true;
        await suspend(tx, { productId, gameId }, UNREACHABLE);
        return true;
      });
      if (!isStopped) await keepWithLimit(gameId, productId, UNREACHABLE);
    }
  }

  /** また開けるようになった。中身が前と同じなら、開けないために止めた品を売り始め、付けた期限も外す。 */
  async function markReachable(gameId: string, hash: string, lookedAt: Date): Promise<void> {
    await savePage(db, gameId, hash, lookedAt);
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

  /** ゲームを1本見に行き、変わっていたら見直しを頼む。ここでは AI を使わない。 */
  async function seeGame(
    gameId: string,
    known: PageTimes | null,
    keep: (error: unknown) => void,
    { restMs, ...options }: StepOptions & { restMs: number },
  ): Promise<void> {
    const site = await visit(gameId);
    if (!site) return;
    const { url, files, lookedAt } = site;
    if (!files) {
      await markUnreachable(gameId, known, restMs);
      return lookAtFiles(gameId, site);
    }
    await markReachable(gameId, files.hash, lookedAt);
    const isWaited = await lookAtOldFiles(gameId, url).catch((error: unknown) => {
      keep(error);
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
    // 途中で止まっていた、残りの景品の確認も続ける。
    const watches = await watchesOf(gameId);
    const isWaiting = (target: (typeof targets)[number]) =>
      hasRest(target, watches.get(target.productId), files.hash);
    if (targets.some(isWaiting)) await requestCheck(db, context, gameId, 'files');
    await sendAsked();
    // 1つのゲームでうまくいかなくても、残りは続ける。
    await lookAtFiles(gameId, site, {
      ...options,
      then: 'request',
    }).catch(keep);
  }

  /** 売れたゲームを見に行く。毎日の見回りは待たない。 */
  async function lookAtSales(options: StepOptions): Promise<void> {
    const failures: unknown[] = [];
    for (const gameId of await gamesToSee()) {
      if (options.signal?.aborted) return;
      const page = await db.query.gamePages.findFirst({ where: eq(gamePages.gameId, gameId) });
      const keep = (error: unknown) => void failures.push(error);
      await seeGame(gameId, page ?? null, keep, { ...options, restMs: REST }).catch(keep);
      options.onStep?.();
    }
    if (failures.length > 0) throw new AggregateError(failures, 'some games failed');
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
      const failures: unknown[] = [];
      const isPaused = await pauseDeadlines().then(
        () => true,
        (error: unknown) => void failures.push(error),
      );
      await keepDeadlines();
      // 期限を延ばせなかったときは、次の回まで止めない。
      if (isPaused) {
        await remindOperator();
        await stopOverdue();
      }
      const options = { ...(signal && { signal }), ...(onStep && { onStep }) };
      await lookAgain(options).catch((error: unknown) => failures.push(error));
      let hasLooked = false;
      for (let done = 0; ; done += 1) {
        await wakeRuns().catch((error: unknown) => failures.push(error));
        const job = signal?.aborted ? null : await claim();
        if (!job && !hasLooked) {
          // 届いた「使えない」に答え終えてから、売れたゲームを見に行く。変わっていれば、続けて確かめる。
          hasLooked = true;
          await lookAtSales(options).catch((error: unknown) => failures.push(error));
          done -= 1;
          continue;
        }
        if (!job) {
          await answerAll();
          await settleSales(options).catch((error: unknown) => failures.push(error));
          await keepDeadlines();
          if (failures.length > 0) throw new AggregateError(failures, 'some checks failed');
          return done;
        }
        const site = await visit(job.gameId);
        const look = async (then: 'mark' | null = null) => {
          if (site) await lookAtFiles(job.gameId, site, { ...options, then });
        };
        const keep = (error: unknown) => void failures.push(error);
        // 前の見回りのあとで、ファイルが渡せなくなったか、直ったかもしれない。いまの様子で決める。
        await look('mark').catch(keep);
        await work(job, site, keep).catch(async (error: unknown) => {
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
        await look().catch(keep);
        await sendAsked();
      }
    },

    /**
     * 1日1回、ゲームのファイルを見に行き、変わっていたら見直しを頼む。ここでは AI を使わない。
     * restMs より前に見たゲームだけを見るので、途中で止まっても、続きから動かせる。
     */
    async watchPages({
      restMs = REST,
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
        .leftJoin(fileWatches, eq(fileWatches.productId, products.id))
        .where(
          and(
            or(eq(products.active, true), isNotNull(fileWatches.stoppedAt)),
            isNotNull(productChecks.checkedAt),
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
        await seeGame(gameId, known, (error) => void failures.push(error), {
          restMs,
          ...(signal && { signal }),
          ...(onStep && { onStep }),
        });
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
        const isDoubt = isDoubted(row);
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
            // 景品が使えるかも、人が見て決めた。
            ...(sell
              ? {
                  ...{ passedAt: new Date(), unproven: [] },
                  outside: passServers(row.outside, new Date()),
                  knownServers: [...new Set([...row.knownServers, ...(row.outside?.hosts ?? [])])],
                }
              : { outside: unpassServers(row.outside), knownServers: [] }),
          })
          .where(eq(productChecks.productId, productId));
        const watch = await watchOf(tx, productId);
        // いまのファイルのままで売ると、人が決めた。また変わったら、確かめ直す。
        if (sell && watch) {
          const provenHash = found.hash ?? row.contentHash;
          const isKnown = row.reason === FILES_MISSING || isAboutFiles(row.reviewCause);
          const set = { provenHash, promise, refused: null, ...whenApproved(watch, isKnown) };
          await setWatch(tx, productId, set);
        }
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
        const selling = row.status === 'passed';
        const mustTell = selling && !works && !isForbidden(reason);
        if (!sell) await holdForFiles(tx, productId, { isTold: mustTell });
        if (!sell && watch) {
          const refused = isForbidden(reason) ? null : markOf(watch.files);
          await setWatch(tx, productId, { refused, isWanted: false });
        }
        const isTold =
          row.status === 'stopped' && isKnown && (!isForbidden(reason) || row.byPerson);
        if (reason === null || (isTold && !advice)) return false;
        await tellBroken(tx, {
          ...{ gameId, productId, reason, item, advice, selling, byPerson: true },
          key: String(Date.now()),
        });
        if (mustTell) await tellBuyers(tx, gameId, productId);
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

/** 開いてみたゲームのサイト。開けなければ、files が null。 */
interface Site {
  url: string;
  files: GameFiles | null;
  /** 見に行き始めた時刻。 */
  lookedAt: Date;
}

const unlockedName = (path: string) => path.slice(0, -LOCKED.length);

/** 新しく読んだものを先に、前からのものを足す。 */
const together = (now: WatchedFile[], before: WatchedFile[]): WatchedFile[] =>
  [...now, ...before.filter(({ path }) => !now.some((file) => file.path === path))].slice(
    ...[0, MAX_WATCHED],
  );

/** 前は渡せていたのに、ゲームがいまも頼み、渡せなかったファイル。 */
const lostIn = ({ files }: Watch, { items }: CheckedProduct, { lost }: { lost: string[] }) =>
  filesFor(files, items).filter(({ path }) => lost.some((asked) => isSamePath(path, asked)));

/** 渡せないままのファイルの分が、いまの商品の内容からなくなったか。守っていないファイルは、どの品のものか分からない。 */
const isMovedAway = (watch: Watch, { items }: CheckedProduct, promise: string): boolean =>
  watch.files.some(({ item, last }) =>
    (last?.state ?? 'same') === 'same'
      ? false
      : item === null
        ? watch.promise !== promise
        : !items.some(({ id }) => id === item),
  );

/** ゲームがいまも頼んでいるが、今回は取れずに分からなかったファイル。 */
const unreadIn = ({ files }: Watch, { items }: CheckedProduct, { unread }: { unread: string[] }) =>
  filesFor(files, items).filter(({ path }) => unread.some((asked) => isSamePath(path, asked)));

/** 前に読んだあとで、人が、売るか売らないかを決めたか。 */
const isDecidedSince = (now: CheckRow, before: CheckRow | null) =>
  now.byPerson && now.checkedAt?.getTime() !== before?.checkedAt?.getTime();

/** 渡せないファイルを見つけて、もう一度見るのを待っているか。 */
const isBeforeSecondLook = (watch: Watch | undefined) =>
  watch !== undefined && !watch.stoppedAt && watch.goneAt !== null && watch.nextLookAt !== null;

interface Target {
  productId: string;
  gameId: string;
  gameName: string;
  product: CheckedProduct;
  promise: string;
  row: CheckRow | null;
  /** まだ答えていない「使えない」。 */
  reports: (OpenReport & { symptom: string; comment: string })[];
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
      .map(({ orderId, symptom, comment, createdAt }) => ({
        ...{ orderId, symptom: reportSymptoms.ja[symptom], comment, at: createdAt },
        got: Object.fromEntries(
          received.filter((one) => one.orderId === orderId).map(({ id, count }) => [id, count]),
        ),
      }));
  const received =
    waiting.length === 0
      ? []
      : await db
          .select({
            ...{ orderId: itemGrants.orderId, id: items.key },
            count: sql<number>`sum(${itemGrants.quantity})::int`,
          })
          .from(itemGrants)
          .innerJoin(items, eq(items.id, itemGrants.itemId))
          .where(
            inArray(
              itemGrants.orderId,
              waiting.map(({ orderId }) => orderId),
            ),
          )
          .groupBy(itemGrants.orderId, items.key);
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
        // 開けないために止めたか、期限を付けた品は、しばらく売れていなくても、開けたら確かめ直す。
        const idle =
          row?.checkedAt != null &&
          ![row.reason, row.reviewCause].includes(UNREACHABLE) &&
          row.checkedAt < quiet &&
          ((await lastSoldAt(db, productId)) ?? quiet) <= quiet;
        const reports = reportsOf(productId);
        const product = withFirst(current.product, [
          ...(row?.unproven ?? []),
          ...reports.flatMap(({ got }) => Object.keys(got)),
        ]);
        return { ...{ productId, gameId, gameName, row, idle, ...current }, product, reports };
      }),
  );
  return targets.filter((target) => target !== null);
}

/**
 * 景品の多いガチャは、先頭からの一部だけを確かめる。
 * 使えないと分かっている景品と、知らせた人が受け取った景品を、先に並べる。
 */
function withFirst(product: CheckedProduct, asked: string[]): CheckedProduct {
  if (product.kind !== 'gacha') return product;
  const { items } = product;
  const isFirst = new Set(asked);
  const first = [...isFirst].flatMap((id) => items.find((item) => item.id === id) ?? []);
  return { ...product, items: [...first, ...items.filter(({ id }) => !isFirst.has(id))] };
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
        ...[row.suspects, row.evidence, row.unproven, row.outside?.hosts],
      ]),
    )
    .digest('hex');

/** 1回で見る分。1つだけで目安を超えるガチャも、1つは見る。 */
function firstBatch<T extends { product: CheckedProduct }>(due: T[]): T[] {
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

/** 開発者が、テスト購入か「この内容で売る」まで済ませた商品。 */
async function testedProducts(db: Database, gameId: string): Promise<Set<string>> {
  const confirmed = await db
    .select({ productId: products.id })
    .from(products)
    .where(and(eq(products.gameId, gameId), isNotNull(products.confirmedAt)));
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
  return new Set([...rows, ...confirmed].map(({ productId }) => productId));
}

async function lastSoldAt(db: Database, productId: string): Promise<Date | null> {
  const [row] = await db
    .select({ held: max(orders.heldAt), paid: max(orders.paidAt) })
    .from(orders)
    .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
    .where(and(eq(productVersions.productId, productId), eq(orders.isTest, false)));
  const times = [row?.held, row?.paid].flatMap((at) => at?.getTime() ?? []);
  return times.length > 0 ? new Date(Math.max(...times)) : null;
}

/** 確かめ始める前に届いていた分だけに答える。確かめている間に届いた分は、次の仕事で見る。 */
const theirs = ({ reports }: Pick<Target, 'reports'>) =>
  inArray(
    itemReports.orderId,
    reports.map(({ orderId }) => orderId),
  );

/** 買った人が使えると、自動で確かめた品。人が決めた品と、人が見ている品は除く。 */
const isAutomatic = (row: CheckRow | null) =>
  (row?.status === 'passed' || row?.reason === KEPT_AFTER_REFUND) &&
  row.overruled.length === 0 &&
  row.reviewSince === null;

/** 景品が使えないと分かって、自動で止めたガチャ。ほかの景品は、まだ動かしていないかもしれない。 */
const isHalfSeen = (row: CheckRow | null) =>
  row?.status === 'stopped' &&
  row.reason === 'prize_missing' &&
  !row.byPerson &&
  row.reviewSince === null;

/** AI が「動く」と確かめ、残りの景品を動かし終えるのを待っているガチャ。 */
const isSelfRun = (row: CheckRow | null) =>
  row?.status === 'waiting' && row.reason === null && row.reviewSince === null && !row.byPerson;

/** 売っているか、売り始めるのを待っているガチャに、いまの中身でまだ動かしていない景品があるか。 */
const hasRest = (
  { row, promise, product }: Pick<Target, 'row' | 'promise' | 'product'>,
  watch: Watch | undefined,
  hash: string,
): watch is Watch =>
  watch?.steps != null &&
  row !== null &&
  ((row.status === 'passed' && isAutomatic(row)) || isSelfRun(row)) &&
  row.promise === promise &&
  row.contentHash === hash &&
  watch.provenHash === hash &&
  watch.promise === promise &&
  // 渡せないファイルがあるかもしれない品は、ファイルの見張りが決める。
  watch.stoppedAt === null &&
  !isUneasy(watch) &&
  row.unopened.length === 0 &&
  restOf(product, watch.runs).length > 0;

/** 人が見るのは、動くかどうかではなく、決まりで売れない品かどうか。 */
const isDoubted = ({ reviewCause, status, reason }: CheckRow): boolean =>
  isForbidden(reviewCause) || (status === 'stopped' && isForbidden(reason));

/**
 * 人が見るガチャに、いまの中身で使えると自動で確かめていない景品があるか。
 * 人が通した品と、有料のファイルの様子が変わった品は、動かした記録がいまの中身のものと言えないので、あるとみなす。
 */
export function hasUnseenPrize(
  row: CheckRow,
  watch: Watch | undefined,
  { product, promise }: { product: CheckedProduct; promise: string },
): boolean {
  if (product.kind !== 'gacha' || isDoubted(row)) return false;
  const isProven =
    !row.byPerson &&
    row.overruled.length === 0 &&
    row.contentHash !== null &&
    row.promise === promise &&
    watch?.promise === promise &&
    watch.provenHash === row.contentHash &&
    watch.stoppedAt === null &&
    !isUneasy(watch) &&
    wasFine(watch);
  return !isProven || row.unproven.length > 0 || restOf(product, watch.runs).length > 0;
}

/** 「使えない」が届いたときに、前と同じ手順で動かしてよい品。 */
const mayRun = (row: CheckRow | null) => isAutomatic(row) || isHalfSeen(row);

const hasCanvas = (text: string) => /canvas/i.test(text);

const runsOf = (watch: Watch | undefined) => Object.values(watch?.runs ?? {});

/** 手順が外れても、外れたと分からないか。場所やキーの操作と、絵の中のボタンを押す操作がそう。 */
const isBlind = (steps: Steps | null, code: CodeFile[]): boolean =>
  steps !== null &&
  [...steps.open, ...steps.use].some(
    (step) =>
      step.do === 'tap' ||
      step.do === 'press' ||
      (step.do === 'click' && [step.target, ...code.map((file) => file.code)].some(hasCanvas)),
  );

/** もう使えないと分かっている景品。 */
const missingOf = (row: CheckRow) => (isHalfSeen(row) ? row.missing : []);

/** 使えないと出た結果から、受け取っても使えない品の ID。 */
const unusable = ({ product }: Target, broken: Tried['results']): string[] =>
  (product.kind === 'gacha' ? broken : product.items).map(({ id }) => id);

/**
 * 守ったファイルだけを直しても、ページの中身は変わって見えない。
 * 自動の確認で止めた商品と、開かないファイルのある商品は、開発者に頼まれたときに、同じ中身でも見直す。
 */
const mayHaveNewFiles = ({ row, product }: Target, keys: ReadonlyMap<string, string>) =>
  row !== null &&
  row.askedAt !== null &&
  // ファイルのために止めた品は、ファイルを見るだけで分かる。
  row.reason !== FILES_MISSING &&
  // 開かないために人を待っている品は、売っていても、止めていても、直ったかを見る。
  (row.reviewCause === 'file_unopened' ||
    (row.status === 'stopped' &&
      !row.byPerson &&
      row.reviewSince === null &&
      isUseless(row.reason))) &&
  product.items.some(({ id }) => keys.has(id));

/** AI の手順で確かめた結果。売る前に使えないと分かった品は、開発者が直すので、写真を残さない。 */
function outcomeOf(finding: Finding, { row }: Target, isOurs: boolean): RunOutcome {
  const { seen, lost, steps, verdict } = finding;
  const isOur = isOurs && verdict !== 'works';
  const base = { seen, lost, steps, isOurs: isOur };
  if (verdict === 'works') return { ...base, result: 'works' };
  if (isOur) return { ...base, result: 'unsure' };
  if (verdict === 'unsure') return { ...base, result: 'unsure', reason: finding.reason };
  return {
    ...{ ...base, result: 'broken', reason: finding.reason, items: finding.missing },
    isPrivate: row?.status !== 'passed',
  };
}

/** 動かした結果。結果が出なかった品も、そのままにしない。 */
function resultsOf(product: CheckedProduct, tried: Tried[]): Tried {
  const seen = tried.find((one) => one.product === product.id)?.results ?? [];
  const results = triedIds(product).map(
    (id) =>
      seen.find((one) => one.id === id) ??
      ({ id, name: '', verdict: 'unsure', reason: 'no_effect' } as const),
  );
  const {
    outside = [],
    paidOutside = [],
    seen: notes = [],
  } = tried.find((one) => one.product === product.id) ?? {};
  return { product: product.id, outside, paidOutside, results, seen: notes };
}

/** ゲームが頼んだのに、確認では通信しなかったサーバーを覚える。 */
async function keepServers(
  tx: Transaction,
  { productId, outside }: CheckRow,
  hash: string,
  found: Pick<Tried, 'outside' | 'paidOutside'>,
): Promise<OutsideServers | null> {
  if (found.outside.length === 0) return addServers(outside, hash, found);
  const servers = addServers(outside, hash, found);
  await tx
    .update(productChecks)
    .set({ outside: servers })
    .where(eq(productChecks.productId, productId));
  return servers;
}

/** 中身が前と同じ品の「使えない」に、AI を使わずに返す答え。 */
function knownAnswer(
  row: CheckRow | null,
  isShaky: boolean,
): {
  verdict: 'works' | 'broken' | 'unsure';
  cause?: string;
} {
  if (row?.reviewSince) return { verdict: 'unsure', cause: 'in_review' };
  // ページは同じでも、守ったファイルが開かなくなっている。前の「動く」では答えず、人に回す。人が決めた品でも同じ。
  const isUsable = row?.status === 'passed' || row?.reason === KEPT_AFTER_REFUND;
  if (isUsable && (row.unopened.length > 0 || isShaky))
    return { verdict: 'unsure', cause: 'file_unopened' };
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
    // サーバーのことは、中身とサーバーごとに覚える。ほかの判断は、自動のままにする。
    ...(reviewCause && reviewCause !== OUTSIDE_SERVER ? [reviewCause] : []),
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

const savePage = (db: Database, gameId: string, hash: string, lookedAt: Date) => {
  const seenAt = new Date();
  const values = { hash, seenAt, lookedAt, failedAt: null, triedAt: seenAt };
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

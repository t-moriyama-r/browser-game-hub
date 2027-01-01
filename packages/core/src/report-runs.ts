import type { CheckedProduct, Tried } from '@game-api/checks';
import type { ItemRun } from '@game-api/db';
import type { Routine, RunWaits } from './context.ts';

/** 「使えない」が届いた品を、いつ動かし、どの結果で答えるかを決める。データベースは見ない。 */
export type ItemRuns = Record<string, ItemRun>;

const HOUR = 60 * 60_000;
export const defaultRunWaits: RunWaits = { fresh: HOUR, every: 6 * HOUR, again: HOUR / 6 };
/** 買ったあとで商品の中身が変わり、いまの商品が動いても、受け取った品が使えるかは分からない知らせ。 */
export const CONTENTS_CHANGED = 'contents_changed';
/** ファイルが取れない回が、これだけ続いたら人に回す。 */
const MAX_MISSES = 3;
/** 前に使えないと出てから、これより後なら、1回目から数え直す。 */
const SAME_TROUBLE = 24 * HOUR;

type Why = NonNullable<NonNullable<ItemRun['missed']>['why']>;

export interface OpenReport {
  orderId: string;
  at: Date;
  /** この注文で受け取った品の ID と個数。 */
  got: Record<string, number>;
}

/**
 * 受け取ったものが、いまの商品の中身と違うか。いまの中身が動いても、受け取った品が使えるかは分からない。
 * 品が増えただけでも、動いたのは増えた品のほうかもしれない。ガチャは、景品がまだ出るかだけを見る。
 */
export const isGone = ({ kind, items }: CheckedProduct, { got }: OpenReport): boolean => {
  const ids = Object.keys(got);
  const now = new Map(items.map(({ id, count }) => [id, count]));
  if (kind === 'gacha') return ids.some((id) => !now.has(id));
  return ids.length !== now.size || ids.some((id) => now.get(id) !== got[id]);
};

/** この知らせに答えるために、動かす品。 */
const itemsToRun = ({ kind, id, items }: CheckedProduct, { got }: OpenReport): string[] =>
  kind === 'gacha' ? Object.keys(got).filter((one) => items.some((item) => item.id === one)) : [id];

/** 知らせの直前か、そのあとに動かして、使えると分かっているか。 */
const isFresh = (run: ItemRun | undefined, { at }: OpenReport, { fresh }: RunWaits): boolean =>
  run?.at !== undefined &&
  !run.brokenAt &&
  !run.missed &&
  Date.parse(run.at) >= at.getTime() - fresh;

/** 動かしても決められず、もう動かさないわけ。しばらくたったら、また動かしてみる。 */
const stuckOf = (run: ItemRun | undefined, now: Date, { every }: RunWaits): Why | undefined =>
  run?.missed && Date.parse(run.missed.at) + every >= now.getTime() ? run.missed.why : undefined;

/** 動かして、使えると分かったままか。 */
export const isProvenRun = (run: ItemRun | undefined): boolean =>
  run?.at !== undefined && !run.brokenAt && !run.missed;

/** ガチャの景品のうち、いまの中身でまだ使えると確かめていないもの。 */
export const restOf = ({ kind, items }: CheckedProduct, runs: ItemRuns): CheckedProduct['items'] =>
  kind === 'gacha' ? items.filter(({ id }) => !isProvenRun(runs[id])) : [];

const DAY = 24 * HOUR;
/** 見回りは1日に1回ほどなので、7日と30日を過ぎないように、1日早く動かす。 */
export const defaultRoutine: Routine = { recent: 6 * DAY, rest: 29 * DAY, again: DAY / 2 };

/**
 * 前に動くと確かめてから時間がたち、もう一度動かす品。長くたった順に並べる。
 * got は、このところ買った人が受け取った品。うまくいかなかった品は、ほかの決まりで動かし直す。
 */
export function oldOf(
  { kind, id, items }: CheckedProduct,
  runs: ItemRuns,
  { now, got, routine }: { now: Date; got: ReadonlySet<string>; routine: Routine },
): string[] {
  const since = (at: string | undefined) => now.getTime() - Date.parse(at ?? '');
  const age = (one: string) => since(runs[one]?.at);
  const isOld = (one: string): boolean => {
    const run = runs[one];
    if (!isProvenRun(run) || isResting(run, now, routine)) return false;
    return age(one) >= (got.has(one) || kind !== 'gacha' ? routine.recent : routine.rest);
  };
  const ids = kind === 'gacha' ? items.map((one) => one.id) : got.size > 0 ? [id] : [];
  return ids.filter(isOld).sort((a, b) => age(b) - age(a));
}

/** うまくいかず、もう一度動かす品。ガチャでは、まだ動かしていない景品も入る。 */
export const leftOf = (product: CheckedProduct, runs: ItemRuns): string[] =>
  product.kind === 'gacha'
    ? restOf(product, runs).map(({ id }) => id)
    : runs[product.id] && !isProvenRun(runs[product.id])
      ? [product.id]
      : [];

/** いまの中身で、前に動くと確かめたことがあるか。まだ確かめていない景品と、AI か人に任せた品は入らない。 */
const hasWorked = (run: ItemRun | undefined): boolean => run?.at !== undefined;

/** 動かせなかったので、次の見回りまで待つ品か。 */
export const isResting = (run: ItemRun | undefined, now: Date, { again }: Routine): boolean =>
  run?.skippedAt !== undefined && now.getTime() - Date.parse(run.skippedAt) < again;

/**
 * 前に動くと確かめた品が動かせなかった回は、使えない回に数えず、次の見回りでまた試す。
 * こちらの仕組みが動かなかった(hasCrashed)のではなく、ゲームのファイルを取れない回が続いたら、そこでやめて人に回す。
 */
export function skipped(
  before: ItemRuns,
  { results }: Tried,
  {
    startedAt,
    hasFailed,
    hasCrashed,
  }: { startedAt: Date; hasFailed: boolean; hasCrashed: boolean },
): { ids: string[]; runs: ItemRuns } {
  const at = startedAt.toISOString();
  const ids = results
    .filter(({ id, verdict }) => hasFailed && verdict === 'unsure' && hasWorked(before[id]))
    .map(({ id }) => id);
  const marked = ids.map((id): [string, ItemRun] => {
    const skips = (before[id]?.skips ?? 0) + (hasCrashed ? 0 : 1);
    const missed = { count: skips, at, why: 'check_failed' as const };
    const isOver = skips >= MAX_MISSES;
    return [id, { ...before[id], skippedAt: at, skips, ...(isOver && { missed }) }];
  });
  return { ids, runs: { ...before, ...Object.fromEntries(marked) } };
}

/** 次に動かしてよい時刻。 */
export function readyAt(run: ItemRun | undefined, { every, again }: RunWaits): number {
  const tried = [run?.brokenAt, run?.missed?.at].flatMap((at) => (at ? [Date.parse(at)] : []));
  if (tried.length > 0) return Math.max(...tried) + again;
  return run?.at === undefined ? 0 : Date.parse(run.at) + every;
}

export interface Plan {
  /** いまある結果で「使えます」と答えられる注文。 */
  answered: string[];
  /** 受け取った品がもう商品になく、動かして確かめられない注文。 */
  unknown: string[];
  /** 動かしても決められず、AI か人に任せる注文。 */
  unsure: { orderId: string; why: Why }[];
  /** いま動かす品。先に届いた知らせの分から並べる。 */
  due: string[];
  /** 残りを次に動かす時刻。なければ null。 */
  nextRunAt: Date | null;
}

export function planRuns(
  product: CheckedProduct,
  reports: OpenReport[],
  { runs, now, waits }: { runs: ItemRuns; now: Date; waits: RunWaits },
): Plan {
  const plan: Plan = { answered: [], unknown: [], unsure: [], due: [], nextRunAt: null };
  const waiting: number[] = [];
  for (const report of reports) {
    const { orderId } = report;
    const left = itemsToRun(product, report).filter((id) => !isFresh(runs[id], report, waits));
    const [why] = left.flatMap((id) => stuckOf(runs[id], now, waits) ?? []);
    if (why) {
      plan.unsure.push({ orderId, why });
      continue;
    }
    if (left.length === 0) plan[isGone(product, report) ? 'unknown' : 'answered'].push(orderId);
    for (const id of left) {
      const at = readyAt(runs[id], waits);
      if (at > now.getTime()) waiting.push(at);
      else if (!plan.due.includes(id)) plan.due.push(id);
    }
  }
  if (waiting.length > 0) plan.nextRunAt = new Date(Math.min(...waiting));
  return plan;
}

/** 動かした結果を足した記録と、続けて2回使えなかった品。 */
export function addResults(
  before: ItemRuns,
  { results }: Tried,
  {
    startedAt,
    hasFailed,
    waits,
    mayRetry = false,
  }: { startedAt: Date; hasFailed: boolean; waits: RunWaits; mayRetry?: boolean },
): { runs: ItemRuns; broken: Tried['results'] } {
  const runs = { ...before };
  const broken: Tried['results'] = [];
  const at = startedAt.toISOString();
  for (const result of results) {
    const { id, verdict } = result;
    const known = before[id] ?? {};
    const asked = known.askedOn ? { askedOn: known.askedOn } : {};
    if (verdict === 'works') {
      runs[id] = { at, ...asked };
      continue;
    }
    if (verdict === 'broken') {
      const gap = known.brokenAt ? startedAt.getTime() - Date.parse(known.brokenAt) : null;
      // 同時に動かした2回は、続けて2回とは数えない。
      const isTooSoon = gap !== null && gap < waits.again;
      if (gap !== null && !isTooSoon && gap <= SAME_TROUBLE) broken.push(result);
      const brokenAt = isTooSoon ? known.brokenAt : at;
      runs[id] = { ...(known.at && { at: known.at }), ...(brokenAt && { brokenAt }), ...asked };
      continue;
    }
    const count = (known.missed?.count ?? 0) + 1;
    // 取れないファイルがあっただけなら、時間をおいてやり直す。
    const failed = count >= MAX_MISSES ? 'check_failed' : undefined;
    // 前に動いた品なら、たまたま決められなかっただけかもしれない。1回だけ、時間をおいて動かし直す。
    const isLenient = mayRetry && hasWorked(known);
    const unsure = verdict === 'changed' ? 'text_changed' : 'not_sure';
    const why = hasFailed ? failed : isLenient && count === 1 ? undefined : unsure;
    // 動かせたなら、動かせなかった回は数え直す。
    const skips = hasFailed ? {} : { skips: 0 };
    runs[id] = { ...known, missed: { count, at, ...(why && { why }) }, ...skips };
  }
  return { runs, broken };
}

/** もう動かさずに、AI か人に任せる。動いた時刻は、もう一度動くまで消しておく。hash は、いまの中身。 */
export const giveUp = (runs: ItemRuns, ids: string[], at: Date, hash: string): ItemRuns => ({
  ...runs,
  ...Object.fromEntries(
    ids.map((id) => {
      const brokenAt = runs[id]?.brokenAt;
      const missed = { count: 1, at: at.toISOString(), why: 'not_sure' as const };
      return [id, { ...(brokenAt && { brokenAt }), missed, askedOn: hash }];
    }),
  ),
});

/** この中身で、AI に見せることにした印を、新しい記録にも残す。 */
export const keepAsked = (runs: ItemRuns, before: ItemRuns, hash: string): ItemRuns => {
  const asked = Object.entries(before).filter(([, { askedOn }]) => askedOn === hash);
  return {
    ...runs,
    ...Object.fromEntries(asked.map(([id]) => [id, { ...runs[id], askedOn: hash }])),
  };
};

/** いま動くと確かめた品の記録。 */
export const ranAt = (ids: string[], at: Date): ItemRuns =>
  Object.fromEntries(ids.map((id) => [id, { at: at.toISOString() }]));

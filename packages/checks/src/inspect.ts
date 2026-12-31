import { difference, isChanged, remains, type Pair } from './evidence.ts';
import { ordersReviewer, type FetchedFile, type FetchFile, type GameFiles } from './files.ts';
import type { ForbiddenReason } from './forbidden.ts';
import { lockedFiles, type LockedKeys } from './locked.ts';
import {
  BROKEN_REASONS,
  judgementSchema,
  KEPT_AFTER_REFUND,
  planSchema,
  type BrokenReason,
  type CheckedProduct,
  type Labeled,
  type Material,
  type Observation,
  type Reviewer,
} from './reviewer.ts';
import type { Runner, Trace, Trial } from './runner.ts';

/** 1つのガチャで確かめる品の数。多いガチャは、割合の順ではなく先頭から見る。 */
const MAX_PRIZES = 20;
/** 何もしなくても動いている所がこれより広い画面では、違いがなくても「変わらない」とは言えない。 */
const MAX_RESTLESS = 0.1;
/** 1回の確認で、ゲームから取ってよい量。 */
const MAX_TOTAL = 200 * 1024 * 1024;

/** 決められなかったわけ。not_sure は AI が決められなかったもの、no_evidence は「動く」と答えたのに違いが記録にないもの。 */
export type UnsureReason =
  | 'not_sure'
  | 'no_evidence'
  | 'addressed_reviewer'
  /** 読ませなかった、よその部品やサーバーがあり、動かないのがそのせいかもしれない。 */
  | 'unseen_parts'
  /** 大きすぎて、確かめられない。 */
  | 'too_large';

export type Finding = {
  product: string;
  /** 人が見て決めるときの手がかり。品がないときには出ない文。 */
  evidence: { item: string; bought: string[]; reopened: string[] }[];
  /** ゲームが読んだ、守ったファイルの場所。守る前の名前で書く。開けなかったものも入る。 */
  locked: string[];
  /** そのうち、いまの鍵で開かなかったもの。 */
  unopened: string[];
  /** ほかのサイトに置いたものも入れて、全部が開いたか。1つも読まなければ true。 */
  isAllOpened: boolean;
  /** 決まりで売れない品に見えると、AI が答えた。 */
  forbidden: ForbiddenReason | null;
} &
  /** mayKeep は、返金したあとも使えるかもしれないが、言い切れない。 */
  (
    | { verdict: 'works'; mayKeep: boolean }
    /** item は、ガチャで出てこなかった品の名前。どれも出てこないときは null。 */
    | {
        verdict: 'broken';
        reason: BrokenReason | typeof KEPT_AFTER_REFUND;
        item: string | null;
        /** 持っていても何も変わらないか、開き直すと消えると、AI の答えとは別に記録できた品の ID。 */
        missing: string[];
      }
    | { verdict: 'unsure'; reason: UnsureReason }
  );

/** コードを直せば直る、売らないわけ。 */
export const FIXABLE_REASONS = [...BROKEN_REASONS, KEPT_AFTER_REFUND] as const;

export interface InspectRequest {
  url: string;
  sdkUrls: string[];
  files: GameFiles;
  gameName: string;
  products: CheckedProduct[];
  /** このゲームに登録してある、すべての商品の ID。 */
  known: string[];
  /** 守ったファイルのある品の鍵。買った人と同じように開いて確かめる。 */
  keys?: LockedKeys;
}

/**
 * 品が本当に動くかを確かめる。販売のことは何も知らず、変えもしない。
 * AI の答えは形を確かめ、「動く」は、別に記録した違いがあるときだけ認める。
 */
export async function inspect(
  { reviewer, runner, fetchFile }: { reviewer: Reviewer; runner: Runner; fetchFile: FetchFile },
  { url, sdkUrls, files, gameName, products, known, keys = new Map() }: InspectRequest,
): Promise<{ findings: Finding[]; cost: number }> {
  if (files.isTooLarge) {
    const findings = products.map(({ id }): Finding => ({
      ...{
        product: id,
        evidence: [],
        locked: [],
        unopened: [],
        isAllOpened: true,
        forbidden: null,
      },
      ...{ verdict: 'unsure', reason: 'too_large' },
    }));
    return { findings, cost: 0 };
  }
  const material: Material = {
    ...{ gameName, code: files.code },
    // 買った人の一言でも、結果を指図する文は渡さない。
    products: products.map(({ reports = [], ...product }) => ({
      ...product,
      reports: reports.map(({ symptom, comment }) => ({
        ...{ symptom, comment: ordersReviewer(comment) ? '' : comment },
      })),
    })),
  };
  const planned = await reviewer.plan(material);
  const plans = planSchema.safeParse(planned.answer).data ?? [];

  // 2回ずつ、乱数と時刻を変えて動かす。品があるときとないときは、同じ組み合わせでそろえる。
  const startedAt = Date.now();
  const twice = (trial: Omit<Trial, 'seed' | 'now'>): Trial[] =>
    [1, 2].map((seed) => ({ ...trial, seed, now: startedAt + seed * 100_003 }));
  const work = products.map((product) => {
    const { open = [], use = [] } = plans.find((plan) => plan.product === product.id) ?? {};
    const trials = twice({ owned: [], buys: null, open, use });
    const outcomes = outcomesOf(product);
    for (const { gives } of outcomes) {
      trials.push(
        ...twice({ owned: [], buys: { product: product.id, gives }, open, use }),
        ...twice({ owned: gives, buys: null, open, use }),
      );
    }
    return { product, outcomes, trials };
  });
  const site = remember(fetchFile);
  const { openFile, askedFor } = lockedFiles(site.fetchFile, { page: url, keys });
  const play = async (trials: Trial[]) => {
    const traces = await runner.run({ url, sdkUrls, fetchFile: site.fetchFile, openFile, trials });
    if (traces.length !== trials.length) throw new Error('a trace is missing');
    return traces;
  };
  const traces = await play(work.flatMap(({ trials }) => trials));
  const refused = new Set<string>();
  /** 持っていないときと、持って開き直したとき。ガチャは、最初の1つだけを見る。 */
  const states = new Map<string, { without: Pair; having: Pair }>();
  let position = 0;
  const observed = work.flatMap(({ product: { id }, outcomes, trials }) => {
    const own = traces.slice(position, (position += trials.length));
    if (own.some((trace) => trace.refused.length > 0)) refused.add(id);
    const [first, second, ...rest] = own;
    if (!first || !second) throw new Error('a trace is missing');
    const [, , reopened, again] = rest;
    if (reopened && again) states.set(id, { without: [first, second], having: [reopened, again] });
    return outcomes.map(({ item }, index) =>
      observe(id, item, [first, second], rest.slice(index * 4, index * 4 + 4), known),
    );
  });

  const judged = await reviewer.judge(material, observed);
  const answers = judgementSchema.safeParse(judged.answer).data ?? [];
  const findings = work.map(({ product: { id, kind, items }, outcomes }): Finding => {
    const own = observed.filter(({ product }) => product === id);
    const evidence = own.map(({ item, bought, reopened }) => ({
      ...{ item: item.name, bought, reopened },
    }));
    const answer = answers.find(({ product }) => product === id);
    const base = {
      product: id,
      evidence,
      ...askedFor(items),
      forbidden: answer?.forbidden ?? null,
    };
    if (files.addressesReviewer) {
      return { ...base, verdict: 'unsure', reason: 'addressed_reviewer' };
    }
    const missing = own.filter((seen) => !isProven(seen)).map(({ item }) => item.name);
    if (answer?.verdict === 'works' && own.length > 0 && missing.length === 0) {
      return { ...base, verdict: 'works', mayKeep: answer.keeps === true };
    }
    if (refused.has(id)) return { ...base, verdict: 'unsure', reason: 'unseen_parts' };
    if (answer?.verdict === 'works') return { ...base, verdict: 'unsure', reason: 'no_evidence' };
    if (answer?.verdict !== 'broken' || !answer.reason) {
      return { ...base, verdict: 'unsure', reason: 'not_sure' };
    }
    const isSome = kind === 'gacha' && missing.length < own.length;
    const item = isSome ? missing.slice(0, 3).join('、') || null : null;
    const lost = outcomes.filter((_, index) => own[index] && isLost(own[index]));
    return {
      ...{ ...base, verdict: 'broken', reason: answer.reason, item },
      missing: [...new Set(lost.flatMap(({ gives }) => gives.map((given) => given.id)))],
    };
  });

  // 動くと分かった品だけ、返金すると使えなくなるかも試す。
  const working = work.flatMap(({ product: { id }, outcomes: [outcome], trials: [plain] }) => {
    const works = findings.some(({ product, verdict }) => product === id && verdict === 'works');
    const seen = states.get(id);
    if (!works || !outcome || !plain || !seen) return [];
    const buys = { product: id, gives: outcome.gives };
    const { open, use } = plain;
    const again = { owned: [], takenBack: true, open, use };
    return [
      { id, seen, trials: [...twice({ ...again, buys }), ...twice({ ...again, buys: null })] },
    ];
  });
  const returned = working.length > 0 ? await play(working.flatMap(({ trials }) => trials)) : [];
  const settled = findings.map((finding): Finding => {
    const index = working.findIndex(({ id }) => id === finding.product);
    const seen = working[index]?.seen;
    const [one, other, plain, plainAgain] = returned.slice(index * 4, index * 4 + 4);
    if (finding.verdict !== 'works' || !seen) return finding;
    if (!one || !other || !plain || !plainAgain) return finding;
    const left = remains({ ...seen, takenBack: [one, other], replayed: [plain, plainAgain] });
    if (left === 'none') return finding;
    // 読ませなかった通信の先で、返金を確かめているのかもしれない。
    const isSure = left === 'all' && !refused.has(finding.product) && one.refused.length === 0;
    if (!isSure) return { ...finding, mayKeep: true };
    const { product, evidence, locked, unopened, isAllOpened, forbidden } = finding;
    return {
      ...{
        product,
        evidence,
        locked,
        unopened,
        isAllOpened,
        forbidden,
        verdict: 'broken',
        reason: KEPT_AFTER_REFUND,
      },
      ...{ item: null, missing: [] },
    };
  });
  // 取れないファイルがあったせいで動かないのかもしれない。決める前に、時間をおいてやり直す。
  if (site.hasFailed() && settled.some(({ verdict }) => verdict !== 'works')) {
    throw new Error('some files could not be fetched');
  }
  return { findings: settled, cost: planned.cost + judged.cost };
}

/** 比べる間に中身が変わらないように、同じファイルは1回だけ取る。 */
function remember(fetchFile: FetchFile) {
  const kept = new Map<string, Promise<FetchedFile | null>>();
  let size = 0;
  let failed = false;
  const load = async (url: string) => {
    try {
      if (size > MAX_TOTAL) throw new Error('the game is too large');
      const file = await fetchFile(url);
      size += file?.body.byteLength ?? 0;
      return file;
    } catch (error) {
      failed = true;
      throw error;
    }
  };
  return {
    hasFailed: () => failed,
    fetchFile: (url: string) => {
      const file = kept.get(url) ?? load(url);
      kept.set(url, file);
      return file;
    },
  };
}

/** 購入の画面が開き、買った直後も、開き直したあとも、品がないときと違って見えたか。 */
const isProven = ({ called, ...seen }: Observation) =>
  called &&
  isChanged({ lines: seen.bought, area: seen.boughtArea }) &&
  isChanged({ lines: seen.reopened, area: seen.reopenedArea });

/**
 * 持っていても変わらないか、開き直すと消えると言い切れるか。人を待たずに返金してよいかは、これで決まる。
 * 買うボタンを見つけられなかったときの「買った直後」は、まだ買えていないだけなので数えない。
 */
const isLost = ({ called, failsFromStart, restless, ...seen }: Observation) =>
  !failsFromStart &&
  restless <= MAX_RESTLESS &&
  (!isChanged({ lines: seen.reopened, area: seen.reopenedArea }) ||
    (called && !isChanged({ lines: seen.bought, area: seen.boughtArea })));

/** 商品を買うと付くもの。ガチャは1つずつ、必ず出る結果を決めて確かめる。 */
const outcomesOf = (
  product: CheckedProduct,
): { item: Labeled; gives: CheckedProduct['items'] }[] =>
  product.kind === 'gacha'
    ? product.items.slice(0, MAX_PRIZES).map((item) => ({ item, gives: [{ ...item, count: 1 }] }))
    : [{ item: product, gives: product.items }];

/** 1つの商品を確かめるのに、ゲームを動かす回数。最後の4は、返金したあとの分。 */
export const trialsFor = (product: CheckedProduct) => 2 + outcomesOf(product).length * 4 + 4;

function observe(
  product: string,
  item: Labeled,
  without: Pair,
  [bought, boughtAgain, reopened, reopenedAgain]: Trace[],
  known: string[],
): Observation {
  if (!bought || !boughtAgain || !reopened || !reopenedAgain) throw new Error('a trace is missing');
  const after = difference(without, [bought, boughtAgain]);
  const again = difference(without, [reopened, reopenedAgain]);
  // 品がなくても出るエラーは、買ったこととは関係がない。
  const usual = without.flatMap(({ errors }) => errors);
  // こちらが通信を断ったために出たエラーも、本物の画面では出ない。
  const isOurs = (error: string) =>
    [bought, reopened].some(({ refused }) => refused.length > 0) && /failed to fetch/i.test(error);
  const errors = [...new Set([...bought.errors, ...reopened.errors])].filter(
    (error) => !usual.includes(error) && !isOurs(error),
  );
  const [first] = without;
  return {
    ...{ product, item, errors },
    called: [bought, boughtAgain].every(({ called }) => called.includes(product)),
    unknownIds: [...new Set(bought.called)].filter((id) => !known.includes(id)).slice(0, 5),
    failsFromStart: usual.length > 0,
    ...{ bought: after.lines, boughtArea: after.area },
    ...{ reopened: again.lines, reopenedArea: again.area },
    restless: Math.max(after.restless, again.restless),
    screens:
      first.screen !== null && bought.screen !== null && reopened.screen !== null
        ? { without: first.screen, bought: bought.screen, reopened: reopened.screen }
        : null,
  };
}

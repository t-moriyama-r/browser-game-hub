import { difference, isAsBefore, isChanged, remains, type Pair } from './evidence.ts';
import { ordersReviewer, type FetchedFile, type FetchFile, type GameFiles } from './files.ts';
import type { ForbiddenReason } from './forbidden.ts';
import { isSamePath, lockedFiles, plainPaid, type LockedKeys, type PaidFile } from './locked.ts';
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
  type Steps,
} from './reviewer.ts';
import type { Camera, Scene } from './pictures.ts';
import type { Runner, RunRequest, Trace, Trial } from './runner.ts';
import { readable } from './words.ts';

/** 1つのガチャで確かめる品の数。多いガチャは、割合の順ではなく先頭から見る。 */
export const MAX_PRIZES = 20;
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

/** 品を持っているときだけゲームが読んだファイル。 */
export interface PaidFiles {
  /** 渡せたもの。守ったファイルも、守っていないファイルも入る。 */
  paid: PaidFile[];
  /** 頼まれたのに、渡せなかった場所。ほかの商品のものも混ざる。 */
  lost: string[];
  /** 頼まれたのに、通信に失敗して分からなかった場所。 */
  unread: string[];
}

/** 1つの品を動かして見えたこと。あとから、なぜそう決めたかを読むために残す。 */
export interface Seen {
  id: string;
  name: string;
  /** 購入の画面が開いたか。 */
  called: boolean;
  /** 押せなかった操作の数。 */
  missed: number;
  errors: string[];
  /** 品がないときと比べた違いの大きさ。文の数と、変わった絵の広さ(0〜1)。文には人の名前もありうるので、残さない。 */
  bought: { lines: number; area: number };
  reopened: { lines: number; area: number };
  /** 何もしなくても動いていて、比べられなかった広さ(0〜1)。 */
  restless: number;
}

const seenIn = (own: Observation[]): Seen[] =>
  own.map(({ item: { id, name }, called, missed, errors, restless, ...one }) => ({
    ...{ id, name, called, missed, restless },
    errors: errors.slice(0, 5).map((error) => readable(error, 300)),
    bought: { lines: one.bought.length, area: one.boughtArea },
    reopened: { lines: one.reopened.length, area: one.reopenedArea },
  }));

/** 確かめるときに使うもの。camera を渡すと、乱数をそろえた2回のうち1回目の画面を、写真で受け取れる。 */
export interface InspectDeps {
  runner: Runner;
  fetchFile: FetchFile;
  camera?: Camera;
}

export type Finding = {
  product: string;
  /** 動かした手順。ファイルだけが変わったとき、AI を使わずに同じ手順で動かす。 */
  steps: Steps | null;
  /** 人が見て決めるときの手がかり。品がないときには出ない文。 */
  evidence: { item: string; bought: string[]; reopened: string[]; missed?: number }[];
  /** ゲームが読んだ、守ったファイルの場所。守る前の名前で書く。開けなかったものも入る。 */
  locked: string[];
  /** そのうち、いまの鍵で開かなかったもの。 */
  unopened: string[];
  /** ほかのサイトに置いたものも入れて、全部が開いたか。1つも読まなければ true。 */
  isAllOpened: boolean;
  /** ゲームが使うサーバー。 */
  outside: string[];
  /** そのうち、品を持っているときだけ使う住所のあるもの。 */
  paidOutside: string[];
  /** 判定のもとになった、品ごとの見え方。1度も動かしていなければ空。 */
  seen: Seen[];
  /** 決まりで売れない品に見えると、AI が答えた。 */
  forbidden: ForbiddenReason | null;
} & PaidFiles &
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
        /** ガチャで、使えると記録できた品の ID。 */
        proven: string[];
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
  { reviewer, ...deps }: InspectDeps & { reviewer: Reviewer },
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
        ...{ outside: [], paidOutside: [] },
        seen: [],
        forbidden: null,
        ...{ steps: null, paid: [], lost: [], unread: [] },
      },
      ...{ verdict: 'unsure', reason: 'too_large' },
    }));
    return { findings, cost: 0 };
  }
  const material: Material = {
    ...{ gameName, code: files.code },
    // 結果を指図する文は渡さない。
    products: products.map(({ reports = [], effect, ...product }) => ({
      ...product,
      effect: effect !== null && ordersReviewer(effect) ? null : effect,
      reports: reports.map(({ symptom, comment }) => ({
        ...{ symptom, comment: ordersReviewer(comment) ? '' : comment },
      })),
    })),
  };
  const planned = await reviewer.plan(material);
  const plans = planSchema.safeParse(planned.answer).data ?? [];

  const played = await perform(deps, {
    ...{ url, sdkUrls, files, products, known, keys },
    stepsOf: (id) => plans.find((plan) => plan.product === id),
  });
  const { work, observed, refused, filesOf } = played;

  const judged = await reviewer.judge(material, observed);
  const answers = judgementSchema.safeParse(judged.answer).data ?? [];
  const findings: Finding[] = [];
  for (const one of work) findings.push(settle(one, await filesOf(one)));
  const settled = await afterRefund(played, findings);
  // 取れないファイルがあったせいで動かないのかもしれない。決める前に、時間をおいてやり直す。
  if (played.hasFailed() && settled.some(({ verdict }) => verdict !== 'works')) {
    throw new Error('some files could not be fetched');
  }
  return { findings: settled, cost: planned.cost + judged.cost };

  function settle({ product: { id, kind }, outcomes, steps }: Work, read: ReadFiles): Finding {
    const own = observed.filter(({ product }) => product === id);
    const evidence = own.map(({ item, bought, reopened, missed }) => ({
      missed,
      ...{ item: item.name, bought, reopened },
    }));
    const answer = answers.find(({ product }) => product === id);
    const base = {
      product: id,
      ...{ evidence, steps, ...read, seen: seenIn(own) },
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
    return {
      ...{ ...base, verdict: 'broken', reason: answer.reason, item },
      missing: missingItems(outcomes, own),
      proven: own.filter(isProven).map(({ item: one }) => one.id),
    };
  }
}

/** 前と同じ手順で動かした結果。 */
export type Replayed = ReadFiles & {
  product: string;
  /** works は、買うと使え、返金すると消えると記録できたとき。broken は、使えないと言い切れるとき。 */
  verdict: 'works' | 'broken' | 'unsure';
  missing: string[];
  seen: Seen[];
};

/**
 * ゲームのページは前と同じで、有料のファイルだけが変わった品を、前と同じ手順で動かす。
 * AI は使わず、記録した違いだけで決める。言い切れなければ unsure にして、ふつうの確認に任せる。
 */
export async function replay(
  deps: InspectDeps,
  { steps, ...request }: Omit<InspectRequest, 'gameName'> & { steps: ReadonlyMap<string, Steps> },
): Promise<{ results: Replayed[]; hasFailed: boolean }> {
  const played = await perform(deps, { ...request, stepsOf: (id) => steps.get(id) });
  const { observed, refused, filesOf } = played;
  const results: Replayed[] = [];
  const working: Finding[] = [];
  for (const one of played.work) {
    const { id } = one.product;
    const own = observed.filter(({ product }) => product === id);
    const read = await filesOf(one);
    const isWorking = own.length > 0 && own.every(isProven) && read.isAllOpened;
    const missing = missingItems(one.outcomes, own);
    const isBroken = missing.length > 0 && !refused.has(id) && !played.hasFailed();
    results.push({
      ...{ product: id, ...read, missing, seen: seenIn(own) },
      verdict: isWorking ? 'works' : isBroken ? 'broken' : 'unsure',
    });
    if (!isWorking) continue;
    working.push({
      ...{ product: id, steps: one.steps, evidence: [], ...read, seen: [], forbidden: null },
      ...{ verdict: 'works', mayKeep: false },
    });
  }
  // 返金したあとも使えるように見えたら、言い切れない。
  const settled = await afterRefund(played, working);
  const isKept = (id: string) =>
    settled.some((one) => one.product === id && (one.verdict !== 'works' || one.mayKeep));
  // ファイルを渡さなくても同じ画面なら、ファイルが使えているとは言い切れない。
  const unread = await withoutFiles(played, working);
  return {
    results: results.map((one) =>
      one.verdict === 'works' && (isKept(one.product) || unread.has(one.product))
        ? { ...one, verdict: 'unsure' }
        : one,
    ),
    hasFailed: played.hasFailed(),
  };
}

/** 出る結果ごとの、前と同じ手順で動かした結果。ガチャは出る品、ほかの商品は商品そのもの。 */
export interface Tried {
  product: string;
  /** ゲームが使うサーバーと、そのうち、品を持っているときだけ使う住所のあるもの。 */
  outside: string[];
  paidOutside: string[];
  results: (Labeled & {
    /** changed は、動いたが、前に「動く」と確かめたときと違う文が出た。 */
    verdict: 'works' | 'broken' | 'changed' | 'unsure';
    /** broken のときの、止めるわけ。 */
    reason: BrokenReason;
  })[];
  seen: Seen[];
}

/**
 * 買った人が使えるかだけを、前と同じ手順で確かめる。AI は使わず、返金したあとのことも見ない。
 * before は、前に「動く」と確かめたときに見えたもの。
 */
export async function tryAgain(
  deps: InspectDeps,
  {
    steps,
    before,
    ...request
  }: Omit<InspectRequest, 'gameName'> & {
    steps: ReadonlyMap<string, Steps>;
    before: ReadonlyMap<string, Finding['evidence']>;
  },
): Promise<{ tried: Tried[]; hasFailed: boolean }> {
  const played = await perform(deps, { ...request, stepsOf: (id) => steps.get(id) });
  const hasFailed = played.hasFailed();
  const tried: Tried[] = [];
  for (const one of played.work) {
    const { id } = one.product;
    const { isAllOpened, outside, paidOutside } = await played.filesOf(one);
    const known = before.get(id) ?? [];
    const own = played.observed.filter(({ product }) => product === id);
    const results = own.map((seen): Tried['results'][number] => {
      const { id: itemId, name } = seen.item;
      const then = known.find((shown) => shown.item === name);
      const isSame = !then || isAsBefore(seen.reopened, then.reopened);
      const isWorking = isProven(seen) && isAllOpened;
      // 買うボタンまで進めないか、前は押せた要素がないなら、手順が合わなくなっただけかもしれない。
      const isFollowed = seen.called && seen.missed <= (then?.missed ?? 0);
      const isBroken = isFollowed && isLost(seen) && !played.refused.has(id) && !hasFailed;
      const isKeptShort = isChanged({ lines: seen.bought, area: seen.boughtArea });
      return {
        ...{ id: itemId, name },
        verdict: isWorking ? (isSame ? 'works' : 'changed') : isBroken ? 'broken' : 'unsure',
        reason: isKeptShort ? 'lost_on_reload' : 'no_effect',
      };
    });
    tried.push({ product: id, outside, paidOutside, results, seen: seenIn(own) });
  }
  return { tried, hasFailed };
}

/** 有料のファイルを渡さずに開き直しても、渡したときと画面が変わらない商品の ID。 */
async function withoutFiles(
  { startedAt, work, reopened, playWithout }: Played,
  working: Finding[],
): Promise<Set<string>> {
  // ガチャでは、出た品ごとに読むファイルが違う。ファイルを読んだ回だけを比べる。
  const uses = working.flatMap(({ product: id, paid }) => {
    const own = work.find(({ product }) => product.id === id);
    return (own?.outcomes ?? []).flatMap(({ gives }, index) => {
      const having = reopened.get(id)?.[index];
      const read = having?.[0].asked.map(pathOf) ?? [];
      const isUsed = paid.some(({ path, item }) =>
        item === null
          ? read.some((asked) => isSamePath(path, asked))
          : gives.some((given) => given.id === item),
      );
      const { open = [], use = [] } = own?.steps ?? {};
      const trials = twice({ owned: gives, buys: null, open, use }, startedAt);
      return having && isUsed ? [{ id, having, trials }] : [];
    });
  });
  if (uses.length === 0) return new Set();
  const hidden = working.flatMap(({ paid }) => paid);
  const traces = await playWithout(
    hidden,
    uses.flatMap(({ trials }) => trials),
  );
  const same = uses.filter(({ having }, index) => {
    const [one, other] = traces.slice(index * 2, index * 2 + 2);
    return !one || !other || !isChanged(difference([one, other], having));
  });
  return new Set(same.map(({ id }) => id));
}

/** サイトの中の場所。PaidFile と同じ書き方にそろえる。 */
const pathOf = (url: string) => {
  const { pathname, search } = new URL(url);
  return `${pathname}${search}`;
};

/** 持っていても何も変わらないか、開き直すと消えると言い切れる品の ID。 */
const missingItems = (outcomes: Work['outcomes'], own: Observation[]): string[] => [
  ...new Set(
    outcomes
      .filter((_, index) => own[index] && isLost(own[index]))
      .flatMap(({ gives }) => gives.map((given) => given.id)),
  ),
];

/** 1つの商品について、動かすこと。 */
interface Work {
  product: CheckedProduct;
  outcomes: ReturnType<typeof outcomesOf>;
  trials: Trial[];
  steps: Steps;
}

type ReadFiles = Pick<Finding, 'locked' | 'unopened' | 'isAllOpened' | 'outside' | 'paidOutside'> &
  PaidFiles;

interface Played {
  /** 開いたことにする時刻のもと。比べる回は、すべてこれにそろえる。 */
  startedAt: number;
  work: Work[];
  observed: Observation[];
  /** 読ませなかった、よその部品やサーバーのある商品。 */
  refused: Set<string>;
  /** 持っていないときと、持って開き直したとき。ガチャは、最初の1つだけを見る。 */
  states: Map<string, { without: Pair; having: Pair }>;
  /** 出る結果ごとの、持って開き直したとき。 */
  reopened: Map<string, Pair[]>;
  play: (trials: Trial[]) => Promise<Trace[]>;
  /** 渡せるはずのファイルを、ないことにして動かす。 */
  playWithout: (files: PaidFile[], trials: Trial[]) => Promise<Trace[]>;
  filesOf: (one: Work) => Promise<ReadFiles>;
  /** 取れないファイルがあったか。 */
  hasFailed: () => boolean;
  photograph: Photograph;
}

/** 2回ずつ動かすうちの1回目だけを、写真に撮る。 */
type Photograph = (product: string, item: string | null, scene: Scene, trials: Trial[]) => Trial[];

const photographer =
  (camera: Camera | undefined): Photograph =>
  (product, item, scene, [first, ...rest]) =>
    first && camera
      ? [{ ...first, onShot: (shot) => camera({ ...shot, product, item, scene }) }, ...rest]
      : [...(first ? [first] : []), ...rest];

/** `?` より後ろを除いた住所。 */
const placeOf = (address: string): string => address.split('?')[0] ?? address;

const hostOf = (address: string): string =>
  URL.canParse(address) ? new URL(address).host : address;

/** 2回ずつ、乱数と時刻を変えて動かす。品があるときとないときは、同じ組み合わせでそろえる。 */
const twice = (trial: Omit<Trial, 'seed' | 'now'>, startedAt: number): Trial[] =>
  [1, 2].map((seed) => ({ ...trial, seed, now: startedAt + seed * 100_003 }));

/** 持っていないとき、買った直後、開き直したあとの順に動かして、違いを記録する。 */
async function perform(
  { runner, fetchFile, camera }: InspectDeps,
  {
    url,
    sdkUrls,
    files,
    products,
    known,
    keys = new Map(),
    stepsOf,
  }: Omit<InspectRequest, 'gameName'> & { stepsOf: (id: string) => Steps | undefined },
): Promise<Played> {
  const startedAt = Date.now();
  const photograph = photographer(camera);
  const work = products.map((product): Work => {
    const { id } = product;
    const { open = [], use = [] } = stepsOf(id) ?? {};
    const without = twice({ owned: [], buys: null, open, use }, startedAt);
    const trials = photograph(id, null, 'before', without);
    const outcomes = outcomesOf(product);
    for (const { item, gives } of outcomes) {
      const buying = twice({ owned: [], buys: { product: id, gives }, open, use }, startedAt);
      const having = twice({ owned: gives, buys: null, open, use }, startedAt);
      trials.push(
        ...photograph(id, item.id, 'bought', buying),
        ...photograph(id, item.id, 'reopened', having),
      );
    }
    return { product, outcomes, trials, steps: { open, use } };
  });
  const site = remember(fetchFile);
  const locked = lockedFiles(site.fetchFile, { page: url, keys });
  const { openFile } = locked;
  const run = async (trials: Trial[], using: Pick<RunRequest, 'fetchFile' | 'openFile'>) => {
    const traces = await runner.run({ url, sdkUrls, ...using, trials });
    if (traces.length !== trials.length) throw new Error('a trace is missing');
    return traces;
  };
  const play = (trials: Trial[]) => run(trials, { fetchFile: site.fetchFile, openFile });
  const playWithout = (hidden: PaidFile[], trials: Trial[]) => {
    const isHidden = (asked: string) => hidden.some(({ path }) => isSamePath(path, pathOf(asked)));
    return run(trials, {
      fetchFile: (asked) => (isHidden(asked) ? Promise.resolve(null) : site.fetchFile(asked)),
      openFile: (asked, owned) =>
        isHidden(asked) ? Promise.resolve(null) : openFile(asked, owned),
    });
  };
  const traces = await play(work.flatMap(({ trials }) => trials));
  const refused = new Set<string>();
  const outside = new Map<string, Pick<ReadFiles, 'outside' | 'paidOutside'>>();
  const states: Played['states'] = new Map();
  const reopenedOf: Played['reopened'] = new Map();
  const asked = new Map<string, { having: string[]; without: string[] }>();
  let position = 0;
  const observed = work.flatMap(({ product: { id }, outcomes, trials }) => {
    const own = traces.slice(position, (position += trials.length));
    if (own.some((trace) => trace.refused.length > 0)) refused.add(id);
    const serversIn = (some: Trace[]) =>
      some.flatMap((trace) => trace.refused.filter((url) => !trace.cut?.includes(url)));
    const servers = serversIn(own);
    // 時刻などの毎回変わる印は、除いて比べる。
    const usual = new Set(serversIn(own.slice(0, 2)).map(placeOf));
    const paid = servers.filter((url) => !usual.has(placeOf(url)));
    const hostsOf = (urls: string[]) => [...new Set(urls.map(hostOf))].sort();
    outside.set(id, { outside: hostsOf(servers), paidOutside: hostsOf(paid) });
    const [first, second, ...rest] = own;
    if (!first || !second) throw new Error('a trace is missing');
    const [, , reopened, again] = rest;
    if (reopened && again) states.set(id, { without: [first, second], having: [reopened, again] });
    const pairs = outcomes.flatMap((_, index): Pair[] => {
      const [one, other] = rest.slice(index * 4 + 2, index * 4 + 4);
      return one && other ? [[one, other]] : [];
    });
    reopenedOf.set(id, pairs);
    const urlsIn = (some: Trace[]) => some.flatMap((trace) => trace.asked);
    asked.set(id, { having: urlsIn(rest), without: urlsIn([first, second]) });
    return outcomes.map(({ item }, index) =>
      observe(id, item, [first, second], rest.slice(index * 4, index * 4 + 4), known),
    );
  });
  const filesOf = async ({ product: { id, items } }: Work): Promise<ReadFiles> => {
    const { having, without } = asked.get(id) ?? { having: [], without: [] };
    const plain = await plainPaid(
      { having, without },
      { page: url, known: [...files.urls, ...sdkUrls], fetchFile: site.fetchFile },
    );
    return {
      ...locked.askedFor(items),
      ...(outside.get(id) ?? { outside: [], paidOutside: [] }),
      paid: [...locked.paidFor(items), ...plain.paid],
      lost: [...locked.lost(), ...plain.lost],
      unread: [...locked.unread(), ...plain.unread],
    };
  };
  const { hasFailed } = site;
  return {
    ...{ startedAt, work, observed, refused, states, reopened: reopenedOf },
    ...{ play, playWithout, filesOf, hasFailed, photograph },
  };
}

/** 動くと分かった品だけ、返金すると使えなくなるかも試す。 */
async function afterRefund(
  { startedAt, work, states, refused, play, photograph }: Played,
  findings: Finding[],
): Promise<Finding[]> {
  const working = work.flatMap(({ product: { id }, outcomes: [outcome], trials: [plain] }) => {
    const works = findings.some(({ product, verdict }) => product === id && verdict === 'works');
    const seen = states.get(id);
    if (!works || !outcome || !plain || !seen) return [];
    const buys = { product: id, gives: outcome.gives };
    const { open, use } = plain;
    const again = { owned: [], takenBack: true, open, use };
    const trials = [
      ...photograph(id, outcome.item.id, 'returned', twice({ ...again, buys }, startedAt)),
      ...twice({ ...again, buys: null }, startedAt),
    ];
    return [{ id, seen, trials }];
  });
  const returned = working.length > 0 ? await play(working.flatMap(({ trials }) => trials)) : [];
  return findings.map((finding): Finding => {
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
    const { product, steps, evidence, locked, unopened, isAllOpened, forbidden } = finding;
    const { paid, lost, unread, outside, paidOutside, seen: notes } = finding;
    return {
      ...{ product, steps, evidence, locked, unopened, isAllOpened, forbidden },
      ...{ paid, lost, unread, outside, paidOutside, seen: notes },
      ...{ verdict: 'broken', reason: KEPT_AFTER_REFUND, item: null, missing: [] },
      proven: [],
    };
  });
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

/** 確かめるときに動かす、出る結果の ID。ガチャは出る品、ほかの商品は商品そのもの。 */
export const triedIds = (product: CheckedProduct): string[] =>
  outcomesOf(product).map(({ item }) => item.id);

/** 1つの商品を確かめるのに、ゲームを動かす回数。最後の4は、返金したあとの分。 */
export const trialsFor = (product: CheckedProduct) => 2 + outcomesOf(product).length * 4 + 4;

/** 1つの商品を確かめるのに、いちばん多く動かす回数。 */
export const MOST_TRIALS = 2 + MAX_PRIZES * 4 + 4;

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
    missed: [bought, boughtAgain, reopened, reopenedAgain].reduce(
      (sum, trace) => sum + (trace.missed ?? 0),
      0,
    ),
    ...{ bought: after.lines, boughtArea: after.area },
    ...{ reopened: again.lines, reopenedArea: again.area },
    restless: Math.max(after.restless, again.restless),
    screens:
      first.screen !== null && bought.screen !== null && reopened.screen !== null
        ? { without: first.screen, bought: bought.screen, reopened: reopened.screen }
        : null,
  };
}

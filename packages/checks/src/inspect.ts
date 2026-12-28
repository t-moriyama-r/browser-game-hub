import { difference, isChanged, type Difference } from './evidence.ts';
import type { FetchedFile, FetchFile, GameFiles } from './files.ts';
import {
  judgementSchema,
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
/** 1回の確認で、ゲームから取ってよい量。 */
const MAX_TOTAL = 200 * 1024 * 1024;

/** 人が見る理由。not_sure は AI が決められなかったもの、no_evidence は「動く」と答えたのに違いが記録にないもの。 */
export type UnsureReason = 'not_sure' | 'no_evidence' | 'addressed_reviewer';

export type Finding = {
  product: string;
  /** 人が見て決めるときの手がかり。品がないときには出ない文。 */
  evidence: { item: string; bought: string[]; reopened: string[] }[];
} & (
  | { verdict: 'works' }
  /** item は、ガチャで出てこなかった品。 */
  | { verdict: 'broken'; reason: BrokenReason; item: string | null }
  | { verdict: 'unsure'; reason: UnsureReason }
);

export interface InspectRequest {
  url: string;
  sdkUrl: string;
  files: GameFiles;
  gameName: string;
  products: CheckedProduct[];
}

/**
 * 品が本当に動くかを確かめる。販売のことは何も知らず、変えもしない。
 * AI の答えは形を確かめ、「動く」は、別に記録した違いがあるときだけ認める。
 */
export async function inspect(
  { reviewer, runner, fetchFile }: { reviewer: Reviewer; runner: Runner; fetchFile: FetchFile },
  { url, sdkUrl, files, gameName, products }: InspectRequest,
): Promise<{ findings: Finding[]; cost: number }> {
  const material: Material = { gameName, products, code: files.code };
  const planned = await reviewer.plan(material);
  const plans = planSchema.safeParse(planned.answer).data ?? [];

  const targets = products.flatMap((product) => {
    const { open = [], use = [] } = plans.find((plan) => plan.product === product.id) ?? {};
    // ガチャは1つずつ、必ず出る結果を決めて確かめる。
    const outcomes =
      product.kind === 'gacha'
        ? product.items.slice(0, MAX_PRIZES).map((item) => [{ ...item, count: 1 }])
        : [product.items];
    return outcomes.map((gives) => {
      const item: Labeled = product.kind === 'gacha' ? (gives[0] ?? product) : product;
      const without: Trial = { owned: [], buys: null, open, use };
      const trials: Trial[] = [
        ...[without, without],
        { owned: [], buys: { product: product.id, gives }, open, use },
        { owned: gives, buys: null, open, use },
      ];
      return { product: product.id, item, trials };
    });
  });
  const site = remember(fetchFile);
  const traces = await runner.run({
    ...{ url, sdkUrl, fetchFile: site.fetchFile },
    trials: targets.flatMap(({ trials }) => trials),
  });
  const observed = targets.map(({ product, item }, index) =>
    observe(product, item, traces.slice(index * 4, index * 4 + 4)),
  );

  const judged = await reviewer.judge(material, observed);
  const answers = judgementSchema.safeParse(judged.answer).data ?? [];
  const findings = products.map(({ id, kind }): Finding => {
    const own = observed.filter(({ product }) => product === id);
    const evidence = own.map(({ item, bought, reopened }) => ({
      ...{ item: item.name, bought, reopened },
    }));
    const base = { product: id, evidence };
    if (files.addressesReviewer) {
      return { ...base, verdict: 'unsure', reason: 'addressed_reviewer' };
    }
    const answer = answers.find(({ product }) => product === id);
    if (answer?.verdict === 'broken' && answer.reason) {
      const missing = own.find((seen) => !isProven(seen))?.item.name ?? null;
      const item = kind === 'gacha' ? missing : null;
      return { ...base, verdict: 'broken', reason: answer.reason, item };
    }
    if (answer?.verdict !== 'works') return { ...base, verdict: 'unsure', reason: 'not_sure' };
    return own.length > 0 && own.every(isProven)
      ? { ...base, verdict: 'works' }
      : { ...base, verdict: 'unsure', reason: 'no_evidence' };
  });
  // 取れないファイルがあったせいで動かないのかもしれない。決める前に、時間をおいてやり直す。
  if (site.hasFailed() && findings.some(({ verdict }) => verdict !== 'works')) {
    throw new Error('some files could not be fetched');
  }
  return { findings, cost: planned.cost + judged.cost };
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

function observe(product: string, item: Labeled, traces: Trace[]): Observation {
  const [first, second, bought, reopened] = traces;
  if (!first || !second || !bought || !reopened) throw new Error('the runner lost a trace');
  const compare = (trace: Trace): Difference => difference([first, second], trace);
  const [after, again] = [compare(bought), compare(reopened)];
  // 品がなくても出るエラーは、買ったこととは関係がない。
  const errors = [...new Set([...bought.errors, ...reopened.errors])].filter(
    (error) => !first.errors.includes(error),
  );
  return {
    ...{ product, item, called: bought.called.includes(product), errors },
    failsFromStart: first.errors.length > 0,
    ...{ bought: after.lines, boughtArea: after.area },
    ...{ reopened: again.lines, reopenedArea: again.area },
    screens:
      first.screen !== null && bought.screen !== null && reopened.screen !== null
        ? { without: first.screen, bought: bought.screen, reopened: reopened.screen }
        : null,
  };
}

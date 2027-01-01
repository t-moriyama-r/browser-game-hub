import { SAMPLE_URL } from '@game-api/checks';
import type {
  BrokenReason,
  ForbiddenReason,
  Judgement,
  Plan,
  Reviewer,
  Runner,
} from '@game-api/checks';
import type { ReportInput } from '@game-api/contracts';
import type { AutoRefundRules, CheckOptions } from '@game-api/core';
import { sdkTag } from './harness.ts';

type Answer = 'works' | 'broken' | 'unsure';

/** 「使えない」を送るときの、いつもの中身。 */
export const complaint: ReportInput = { symptom: 'no_effect', comment: '' };

/** 自動で返す範囲。設計案と同じ値。 */
export const refundRules: AutoRefundRules = {
  ...{ perOrder: 1_500, perMember: { count: 3, days: 30 } },
  ...{ perGame: 10, perDay: 10_000 },
};

/**
 * 答えと、ゲームの中身を、テストから決められる確認の仕組み。
 * seen は動かして見えた違い、answers は AI の答え。どちらも書かなければ、動く品とする。
 */
export function scriptedChecks(rules: Partial<CheckOptions> = {}) {
  const answers: Record<string, Answer> = {};
  /** 「動かない」のわけ。書かなければ、開き直すと消える。 */
  const reasons: Record<string, BrokenReason> = {};
  /** 決まりで売れない品に見えるという答え。 */
  const forbidden: Record<string, ForbiddenReason> = {};
  const seen: Record<string, boolean> = {};
  /** 返金したあとも使える品。some は、一部だけが残る。 */
  const kept: Record<string, 'all' | 'some'> = {};
  /** 持っていても、ゲームに出てこない品。 */
  const lost: string[] = [];
  /** AI に手がかりとして渡した「使えない」。 */
  const hints: { symptom: string; comment: string }[] = [];
  /** AI に見せた品。1回の確認が1つの行になる。 */
  const reviewed: string[][] = [];
  const state = {
    ...{ page: 'v1', reachable: true, runnable: true, cost: 0 },
    /** ページを取りに行くたびに、先に待つもの。 */
    before: () => Promise.resolve() as Promise<unknown>,
    /** 撮れた画面の写真。null なら撮れない。 */
    shot: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]) as Uint8Array | null,
    /** 品を持って開いたときに、ゲームが出すエラー。 */
    errors: [] as string[],
    /** 読ませなかった通信。 */
    refused: [] as string[],
    /** 品を持って開いたときだけ、読ませなかった住所。 */
    paidRefused: [] as string[],
    /** その品を持って開いたときだけ、読ませなかった住所。 */
    refusedFor: {} as Record<string, string>,
    /** 頼む数の上限を超えて、取らなかったもの。 */
    cut: [] as string[],
    /** 1回目の確認の途中で、1度だけ呼ばれる。 */
    during: null as null | (() => Promise<unknown>),
  };

  const reviewer: Reviewer = {
    name: 'scripted',
    plan: ({ products }) => {
      reviewed.push(products.map(({ id }) => id).sort());
      hints.push(...products.flatMap(({ reports = [] }) => reports));
      const answer: Plan = products.map(({ id }) => ({ product: id, open: [], use: [] }));
      return Promise.resolve({ answer, cost: 0 });
    },
    judge: ({ products }) => {
      const answer: Judgement = products.map(({ id }) => {
        const verdict = answers[id] ?? 'works';
        return {
          product: id,
          verdict,
          reason: verdict === 'broken' ? (reasons[id] ?? 'lost_on_reload') : null,
          forbidden: forbidden[id] ?? null,
        };
      });
      return Promise.resolve({ answer, cost: state.cost });
    },
  };
  const runner: Runner = {
    name: 'scripted',
    run: async ({ trials, url }) => {
      for (const { onShot } of trials)
        if (state.shot) onShot?.({ step: 0, isMissed: false, jpeg: state.shot });
      // 落ちるのはゲームのせいで、こちらの見本は動く。
      if (!state.runnable && url !== SAMPLE_URL) throw new Error('crashed');
      const { during } = state;
      state.during = null;
      await during?.();
      // ないとき2回のあとに、買った直後と開き直したあとが2回ずつ続く。商品は、次の組の買う回で分かる。
      let product = '';
      const trace = (
        called: string[],
        lines: string[],
        errors: string[] = [],
        refused: string[] = state.refused,
      ) => ({
        ...{
          called,
          errors,
          refused,
          cut: state.cut,
          asked: [],
          screen: null,
        },
        moments: [{ lines, cells: [] }],
      });
      return trials.map((trial, index) => {
        if (trial.takenBack) {
          // 1度も買わずに遊び続けた分では、何も変わらない。
          const left = trial.buys && kept[trial.buys.product];
          return trace(
            [],
            [...(left === 'all' ? [] : ['使えません']), ...(left ? ['使えます'] : [])],
          );
        }
        const isFirst = !trial.buys && trial.owned.length === 0 && trial.seed === 1;
        if (isFirst) product = trials[index + 2]?.buys?.product ?? '';
        const own = trial.buys?.gives ?? trial.owned;
        const has = own.some(({ id }) => !lost.includes(id)) && (seen[product] ?? true);
        return trace(
          trial.buys ? [product] : [],
          [has ? '使えます' : '使えません'],
          own.length > 0 ? state.errors : [],
          own.length > 0
            ? [
                ...[...state.refused, ...state.paidRefused],
                ...own.flatMap(({ id }) => state.refusedFor[id] ?? []),
              ]
            : state.refused,
        );
      });
    },
  };
  const checks: CheckOptions = {
    ...{ reviewer, runner },
    fetchFile: async () => {
      await state.before();
      return state.reachable
        ? {
            body: new TextEncoder().encode(`${sdkTag('x')}<p>${state.page}</p>`),
            contentType: 'text/html',
          }
        : Promise.reject(new Error('unreachable'));
    },
    gatherMs: 0,
    ...{
      perDay: 5,
      opensPerDay: 10_000,
      idleDays: 30,
      monthlyBudget: null,
      reporters: 2,
      falseReports: 3,
    },
    refunds: refundRules,
    // 待つ時間は、tests/report-runs.test.ts で確かめる。
    runWaits: { fresh: 0, every: 0, again: 0 },
    ...rules,
  };
  return { checks, answers, reasons, forbidden, seen, kept, lost, hints, reviewed, state };
}

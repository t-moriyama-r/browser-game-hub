import type { Judgement, Plan, Reviewer, Runner } from '@game-api/checks';
import type { CheckOptions } from '@game-api/core';
import { sdkTag } from './harness.ts';

type Answer = 'works' | 'broken' | 'unsure';

/**
 * 答えと、ゲームの中身を、テストから決められる確認の仕組み。
 * seen は動かして見えた違い、answers は AI の答え。どちらも書かなければ、動く品とする。
 */
export function scriptedChecks(rules: Partial<CheckOptions> = {}) {
  const answers: Record<string, Answer> = {};
  const seen: Record<string, boolean> = {};
  /** AI に見せた品。1回の確認が1つの行になる。 */
  const reviewed: string[][] = [];
  const state = {
    ...{ page: 'v1', reachable: true, runnable: true, cost: 0 },
    /** 1回目の確認の途中で、1度だけ呼ばれる。 */
    during: null as null | (() => Promise<unknown>),
  };

  const reviewer: Reviewer = {
    name: 'scripted',
    plan: ({ products }) => {
      reviewed.push(products.map(({ id }) => id).sort());
      const answer: Plan = products.map(({ id }) => ({ product: id, open: [], use: [] }));
      return Promise.resolve({ answer, cost: 0 });
    },
    judge: ({ products }) => {
      const answer: Judgement = products.map(({ id }) => {
        const verdict = answers[id] ?? 'works';
        return { product: id, verdict, reason: verdict === 'broken' ? 'lost_on_reload' : null };
      });
      return Promise.resolve({ answer, cost: state.cost });
    },
  };
  const runner: Runner = {
    name: 'scripted',
    run: async ({ trials }) => {
      if (!state.runnable) throw new Error('crashed');
      const { during } = state;
      state.during = null;
      await during?.();
      let product = '';
      return trials.map((trial, index) => {
        // 4つで1組。3つめで、どの商品を買うかが分かる。
        product = trials[index - (index % 4) + 2]?.buys?.product ?? '';
        const has = (trial.buys ?? trial.owned.length > 0) && (seen[product] ?? true);
        return {
          ...{ called: trial.buys ? [product] : [], errors: [], screen: null },
          moments: [{ lines: has ? ['使えます'] : ['使えません'], cells: [] }],
        };
      });
    },
  };
  const checks: CheckOptions = {
    ...{ reviewer, runner },
    fetchFile: () =>
      state.reachable
        ? Promise.resolve({
            body: new TextEncoder().encode(`${sdkTag('x')}<p>${state.page}</p>`),
            contentType: 'text/html',
          })
        : Promise.reject(new Error('unreachable')),
    ...{ perDay: 5, idleDays: 30, monthlyBudget: null, reporters: 2, falseReports: 3 },
    ...rules,
  };
  return { checks, answers, seen, reviewed, state };
}

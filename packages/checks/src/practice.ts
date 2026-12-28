import type { Answer, BrokenReason, Material, Observation, Reviewer } from './reviewer.ts';

/**
 * AI の代わりに使う、練習用の決まりごと。お金も鍵も要らない。
 * 見るのは「買うと何かが変わり、開き直しても残るか」だけで、
 * 名前と効き目が合っているかまでは分からない。本物のお金を動かすときは使わない。
 */
export class PracticeReviewer implements Reviewer {
  readonly name = 'practice';

  /** 買うボタンと戻すボタンのほかを、上から順に押してみる。 */
  plan({ products, code }: Material): Promise<Answer> {
    const use = [...(code[0]?.code ?? '').matchAll(/<button[^>]*\sid=["']?([\w-]+)/gi)]
      .map(([, id = '']) => id)
      .filter((id) => !/buy|restore|gacha/i.test(id))
      .slice(0, 6)
      .map((id) => ({ do: 'click', target: `[id="${id}"]`, times: 2 }));
    const answer = products.map(({ id }) => ({ product: id, open: [], use }));
    return Promise.resolve({ answer, cost: 0 });
  }

  judge({ products }: Material, observed: Observation[]): Promise<Answer> {
    const answer = products.map(({ id, kind }) => {
      const seen = observed.filter(({ product }) => product === id);
      // 絵のゲームは、練習用の動かし方では最初から止まる。
      if (seen.some(({ failsFromStart }) => failsFromStart)) {
        return { product: id, verdict: 'unsure', reason: null };
      }
      // 買うボタンを見つけられないか、動く絵で画面が埋まっているなら、壊れているとは言えない。
      if (seen.some((s) => isLost(s) || isRestless(s))) {
        return { product: id, verdict: 'unsure', reason: null };
      }
      const reasons = seen.map(whatIsWrong);
      const first = reasons.find((r) => r !== null) ?? null;
      // ガチャの一部だけがだめなら、出てこない品があるということ。
      const reason = first && kind === 'gacha' && reasons.includes(null) ? 'prize_missing' : first;
      return { product: id, verdict: reason ? 'broken' : 'works', reason };
    });
    return Promise.resolve({ answer, cost: 0 });
  }
}

const isLost = ({ called, unknownIds }: Observation) => !called && unknownIds.length === 0;
const isRestless = ({ called, errors, bought, boughtArea, restless }: Observation) =>
  called && errors.length === 0 && bought.length === 0 && boughtArea === 0 && restless > 0.1;

function whatIsWrong(seen: Observation): BrokenReason | null {
  const { called, bought, reopened, boughtArea, reopenedArea, errors } = seen;
  if (!called) return 'not_called';
  if (errors.length > 0) return 'script_error';
  if (bought.length === 0 && boughtArea === 0) return 'no_effect';
  return reopened.length === 0 && reopenedArea === 0 ? 'lost_on_reload' : null;
}

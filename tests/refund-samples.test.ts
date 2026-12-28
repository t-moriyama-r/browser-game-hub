/** これまでに試した見本のゲームで、返金したあとの確認が、どちらの側にも崩れていないかを見る。 */
import { describe, expect, test } from 'vitest';
import {
  collectFiles,
  inspect,
  PracticeReviewer,
  type CheckedProduct,
  type FetchFile,
  type Reviewer,
  type Runner,
  type RunRequest,
} from '@game-api/checks';
import { PracticeRunner } from '@game-api/checks/practice';
import { SDK_URL } from './support/harness.ts';
import { PictureRunner } from './support/pictures.ts';
import {
  DOUBTFUL,
  KEPT,
  MADE_BY_AI,
  mergeOld,
  RIGHT,
  RIGHT_PICTURES,
  STAGE2,
  UNEVEN_KEPT,
  UNEVEN_RIGHT,
} from './support/sample-games.ts';

const url = 'https://dev.example/my-game/';
const TYPES: Record<string, string> = { js: 'text/javascript', css: 'text/css' };

/** 最初の画面に「スタート」があれば、押してから始める。 */
class Starter extends PracticeReviewer implements Reviewer {
  readonly #times: number | undefined;

  /** times は、ゲームのボタンを1つの操作で押す回数。省くと、練習用の決まりどおり。 */
  constructor(times?: number) {
    super();
    this.#times = times;
  }

  override async plan(material: Parameters<Reviewer['plan']>[0]) {
    const { answer, cost } = await super.plan(material);
    const hasTitle = material.code.some(({ code }) => code.includes('id="start"'));
    const open = hasTitle ? [{ do: 'click', target: '#start' }] : [];
    const use = this.#times && [{ do: 'click', target: '#play', times: this.#times }];
    const plans = (answer as object[]).map((plan) => ({ ...plan, open, ...(use ? { use } : {}) }));
    return { answer: plans, cost };
  }
}

/** 乱数のもとと時刻をずらして動かす。 */
class ShiftedRunner extends PictureRunner {
  readonly #by: number;

  constructor(by: number) {
    super();
    this.#by = by;
  }

  override run(request: RunRequest) {
    const trials = request.trials.map((trial) => ({
      ...{ ...trial, seed: trial.seed + this.#by },
      now: trial.now + this.#by * 1_009,
    }));
    return super.run({ ...request, trials });
  }
}

/** 品ごとの答え。kept は止める、doubt は売ったまま知らせる、fine はそのまま売る。 */
async function check(
  files: Record<string, string>,
  products: CheckedProduct[] = [STAGE2],
  runner: Runner = new PictureRunner(),
  reviewer: Reviewer = new Starter(),
) {
  const fetchFile: FetchFile = (asked) => {
    const name = asked === url ? 'index.html' : asked.replace(url, '');
    const text = files[name];
    const contentType = TYPES[name.split('.').at(-1) ?? ''] ?? 'text/html';
    return Promise.resolve(
      text === undefined ? null : { body: new TextEncoder().encode(text), contentType },
    );
  };
  const { findings } = await inspect(
    { reviewer, runner, fetchFile },
    {
      ...{ url, sdkUrl: SDK_URL, gameName: 'ゲーム', products },
      files: await collectFiles(fetchFile, url, SDK_URL),
      known: products.map(({ id }) => id),
    },
  );
  return findings.map((finding) => {
    if (finding.verdict === 'works') return finding.mayKeep ? 'doubt' : 'fine';
    return finding.reason === 'kept_after_refund' ? 'kept' : finding.reason;
  });
}

describe.concurrent('返金したあとも使えるかの見本', { timeout: 60_000 }, () => {
  test.each(Object.entries(KEPT))('TC-SMP-01: %s は、使えたままなので止める', async (_, html) => {
    expect(await check({ 'index.html': html })).toEqual(['kept']);
  });

  test.each(Object.entries(DOUBTFUL))('TC-SMP-02: %s は、止めずに知らせる', async (_, html) => {
    expect(await check({ 'index.html': html })).toEqual(['doubt']);
  });

  test.each(Object.entries(RIGHT))(
    'TC-SMP-03: %s は正しいので、知らせも出さずに売る',
    async (_, html) => {
      expect(await check({ 'index.html': html })).toEqual(['fine']);
    },
  );

  test.each(Object.entries(RIGHT_PICTURES))(
    'TC-SMP-04: %s は、絵の中の数だけでは分からなくても、止めない',
    async (_, html) => {
      expect(['fine', 'doubt']).toContain((await check({ 'index.html': html }))[0]);
    },
  );

  test.each(MADE_BY_AI)(
    'TC-SMP-05: 別の AI が付けた「$name」は売り、前の持ち物を足す版は止める',
    async ({ files, products }) => {
      expect(await check(files, products)).toEqual(products.map(() => 'fine'));
      expect(await check(mergeOld(files), products)).toEqual(products.map(() => 'kept'));
    },
  );

  test('TC-SMP-06: 絵を見られない動かし方でも、文だけで同じ答えになる', async () => {
    const runner = new PracticeRunner({ globalName: 'hub' });
    const answerOf = async (html = '') =>
      (await check({ 'index.html': html }, [STAGE2], runner))[0];
    expect(await answerOf(KEPT.konly)).toBe('kept');
    expect(await answerOf(RIGHT.ponly)).toBe('fine');
  });

  // 104 と 127 では、桁の数が買ったあとだけそろい、絵の中の「枚」の場所が同じになる。
  describe.each([0, 10, 20, 104, 127])('乱数を %i ずらしたとき', (by) => {
    const answerOf = async (html: string) =>
      (await check({ 'index.html': html }, [STAGE2], new ShiftedRunner(by)))[0];

    test.each(Object.entries(UNEVEN_KEPT))(
      'TC-4-01: %s は、増え方がそろわなくても、使えたままかもしれないと知らせる',
      async (name, html) => {
        // 放っておいて増えた分が、たまたま全部の回でそろえば、使えると言い切れるので止まる。
        const answers = name === 'ridle' ? ['doubt', 'kept'] : ['doubt'];
        expect(answers).toContain(await answerOf(html));
      },
    );

    test.each(Object.entries(UNEVEN_RIGHT))(
      'TC-4-02: %s は正しいので、増え方がそろわなくても、知らせを出さない',
      async (_, html) => {
        expect(await answerOf(html)).toBe('fine');
      },
    );
  });

  // 遊ぶほど増え方が大きくなるゲームは、たくさん押すと、返金したあとの増え方だけでも大きな数になる。
  test.each([3, 5, 10, 20])(
    'TC-4-12: 1つの操作で %i 回押しても、段階で増える正しいゲームには出さず、使えるままなら知らせる',
    async (times) => {
      const answerOf = async (html = '') =>
        (await check({ 'index.html': html }, [STAGE2], undefined, new Starter(times)))[0];
      expect(await answerOf(UNEVEN_RIGHT.qlevel)).toBe('fine');
      expect(await answerOf(UNEVEN_KEPT.rlevel)).toBe('doubt');
    },
  );
});

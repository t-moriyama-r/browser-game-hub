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
  type Trial,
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
} from './support/sample-games.ts';

const url = 'https://dev.example/my-game/';
const TYPES: Record<string, string> = { js: 'text/javascript', css: 'text/css' };

/** 最初の画面に「スタート」があれば、押してから始める。 */
class Starter extends PracticeReviewer implements Reviewer {
  override async plan(material: Parameters<Reviewer['plan']>[0]) {
    const { answer, cost } = await super.plan(material);
    const hasTitle = material.code.some(({ code }) => code.includes('id="start"'));
    const open = hasTitle ? [{ do: 'click', target: '#start' }] : [];
    const plans = (answer as object[]).map((plan) => ({ ...plan, open }));
    return { answer: plans, cost };
  }
}

/** 持っているか、返金したあとかなど、試し方ごとに決めた回数だけ、動く絵を進める。実際の時間では動かさない。 */
class TickingRunner implements Runner {
  readonly name = 'ticking';
  readonly #inner = new PictureRunner();
  readonly #ticksFor: (trial: Trial) => number;

  constructor(ticksFor: (trial: Trial) => number) {
    this.#ticksFor = ticksFor;
  }

  async run(request: RunRequest) {
    const runs = request.trials.map((trial) => {
      const ticks = `setInterval = (work) => { for (let i = 0; i < ${this.#ticksFor(trial)}; i += 1) work(); };`;
      const fetchFile: FetchFile = async (address) => {
        const file = await request.fetchFile(address);
        if (!file || address !== request.url) return file;
        const html = new TextDecoder().decode(file.body);
        const body = html.replace('<meta', `<script>${ticks}</script><meta`);
        return { ...file, body: new TextEncoder().encode(body) };
      };
      return this.#inner.run({ ...request, trials: [trial], fetchFile });
    });
    return (await Promise.all(runs)).flat();
  }
}

/** 品ごとの答え。kept は止める、doubt は売ったまま知らせる、fine はそのまま売る。 */
async function check(
  files: Record<string, string>,
  products: CheckedProduct[] = [STAGE2],
  runner: Runner = new PictureRunner(),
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
    { reviewer: new Starter(), runner, fetchFile },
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

  // 込み合うと、動く絵の進む回数が、開くたびに変わる。並びは、買わない、持っている、返金したあと、買わずに開き直す。
  test.each([
    [3, 3, 3, 3],
    [3, 4, 5, 3],
    [3, 4, 3, 3],
    [1, 2, 3, 1],
    [0, 1, 0, 1],
    [9, 2, 7, 4],
  ])(
    'TC-25-01: 絵の進み方が %i、%i、%i、%i 回と違っても、使えたままなら止める',
    async (none, owned, back, replayed) => {
      const runner = new TickingRunner(({ buys, takenBack, owned: items }) => {
        if (takenBack) return buys ? back : replayed;
        return buys || items.length > 0 ? owned : none;
      });
      expect(await check({ 'index.html': KEPT.kanim ?? '' }, [STAGE2], runner)).toEqual(['kept']);
    },
  );
});

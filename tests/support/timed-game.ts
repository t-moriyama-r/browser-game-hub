/** 本番と同じ間隔で品を動かすゲーム。時刻を進めて確かめる。 */
import { vi } from 'vitest';
import { SAMPLE_URL, type Steps } from '@game-api/checks';
import { defaultRunWaits as runWaits } from '../../packages/core/src/report-runs.ts';
import { checkedGame } from './checked-game.ts';

export const PRIZES = Array.from(
  { length: 30 },
  (_, index) => `p${String(index + 1).padStart(2, '0')}`,
);

/** 本番と同じ間隔で、売り始めたところ。時刻は at で決める。 */
export async function setup(rules: Parameters<typeof checkedGame>[0] = {}) {
  /** 次のガチャで出る品の、何番目か。 */
  const next = { prize: 0 };
  const t = await checkedGame(
    { runWaits, ...rules },
    { random: () => Math.round(((next.prize + 0.5) * 100_000) / PRIZES.length) },
  );
  const played = vi.spyOn(t.checks.runner, 'run');
  const startedAt = Date.now();
  const at = (ms: number) =>
    vi.useFakeTimers({ toFake: ['Date'], now: startedAt + ms }) as unknown as void;
  const sell = async (id = 'stage2') => {
    await t.tryOut(id);
    await t.core.runChecks();
    played.mockClear();
    t.reviewed.length = 0;
  };
  /** 30種類の品が、同じ割合で出るガチャを登録する。 */
  const putBig = (name = '30種類のガチャ', { withStage = false } = {}) =>
    t.core.putCatalog(t.developer, t.game.id, {
      items: Object.fromEntries(PRIZES.map((id) => [id, { name: `品${id}` }])),
      products: {
        ...(withStage && { stage2: { name: 'ステージ2', price: 300 } }),
        'gacha-big': {
          ...{ name, prices: { 1: 100 } },
          odds: Object.fromEntries(PRIZES.map((id, index) => [id, index < 10 ? 3.4 : 3.3])),
        },
      },
    });
  const sellBig = async () => {
    await putBig();
    await sell('gacha-big');
  };
  const reportOne = async (id?: string) => {
    const [made] = await t.report(1, id);
    if (!made) throw new Error('nothing was made');
    await t.core.runChecks();
    return made;
  };
  const broken = (id = 'stage2') => void (t.seen[id] = false);
  const refunded = async () => (await t.refundsAsked()).map(({ orderId }) => orderId);
  /** 売る品を動かした回数。見本は数えない。 */
  const ofGames = () => played.mock.calls.filter(([{ url }]) => url !== SAMPLE_URL);
  const runs = () => ofGames().length;
  /** 見本を動かした回数。 */
  const sampled = () => played.mock.calls.length - runs();
  /** 動かす仕組みを落とす。games なら、見本は動く。 */
  const crash = (which: 'all' | 'games') => {
    const run = t.checks.runner.run.bind(t.checks.runner);
    t.checks.runner.run = (request) =>
      which === 'all' || request.url !== SAMPLE_URL
        ? Promise.reject(new Error('crashed'))
        : run(request);
  };
  /** その商品を買ってみた、ひとまとまりの回数。 */
  const runsOf = (id: string) =>
    ofGames().filter(([{ trials }]) => trials.some(({ buys }) => buys?.product === id)).length;
  return {
    ...t,
    next,
    at,
    sell,
    putBig,
    sellBig,
    reportOne,
    broken,
    refunded,
    runs,
    runsOf,
    sampled,
    played,
    crash,
  };
}

/** AI が、決まった手順を答えるゲームにする。 */
export const playWith = (t: Awaited<ReturnType<typeof setup>>, steps: Partial<Steps>) => {
  const plan = t.checks.reviewer.plan.bind(t.checks.reviewer);
  t.checks.reviewer.plan = async (material) => {
    const { cost } = await plan(material);
    const all = { open: [], use: [], ...steps };
    return { answer: material.products.map(({ id }) => ({ product: id, ...all })), cost };
  };
};

/** 場所を押す手順。外れても分からない。 */
export const tap = { do: 'tap', x: 0.5, y: 0.5, times: 1 } as const;

/** 1つのゲームを、確認のために1日に開く回数の上限。 */
import { eq, sum } from 'drizzle-orm';
import { MOST_TRIALS, trialsFor, type CheckedProduct } from '@game-api/checks';
import { schema } from '@game-api/db';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { dayStart } from '../packages/core/src/calendar.ts';
import { fitting } from '../packages/core/src/daily-opens.ts';
import { playWith, PRIZES, setup as timedGame, tap } from './support/timed-game.ts';

const HOUR = 60 * 60_000;

afterEach(() => void vi.useRealTimers());

async function setup(opensPerDay: number, monthlyBudget: number | null = null) {
  const t = await timedGame({ opensPerDay, perDay: 50, monthlyBudget });
  const startedAt = Date.now();
  /** 何日めかの、日本時間のこの時刻にして、頼まれた分を済ませる。 */
  const goTo = (day: number, hour: number) =>
    t.at(dayStart(new Date(startedAt), 1 + day).getTime() - startedAt + hour * HOUR);
  const check = async (day: number, hour: number) => {
    goTo(day, hour);
    await t.core.runChecks();
  };
  /** その日に開いた回数。 */
  const opened = async () => {
    const [row] = await t.db
      .select({ opens: sum(schema.checkRuns.opens).mapWith(Number) })
      .from(schema.checkRuns)
      .where(eq(schema.checkRuns.gameId, t.game.id));
    return row?.opens ?? 0;
  };
  /** 動かしたガチャの景品。 */
  const prizesRun = () => {
    const ids = t.played.mock.calls
      .flatMap(([{ trials }]) => trials)
      .flatMap(({ buys }) => (buys?.product === 'gacha-big' ? buys.gives : []))
      .map(({ id }) => id);
    return [...new Set(ids)];
  };
  return { ...t, goTo, check, opened, prizesRun };
}

describe('1日に開く回数の上限', { timeout: 60_000 }, () => {
  test('TC-236-01: 景品の多いガチャは、今日の分を使い切ったら、残りを翌日に動かしてから売り始める', async () => {
    const t = await setup(100);
    t.goTo(0, 9);
    await t.putBig();
    await t.tryOut('gacha-big');
    await t.check(0, 9);
    expect(t.prizesRun()).toEqual(PRIZES.slice(0, 22));
    expect(await t.opened()).toBe(100);
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'waiting', note: 'tomorrow' });
    await t.check(0, 23);
    expect(await t.opened()).toBe(100);
    await t.check(1, 1);
    expect(t.prizesRun()).toEqual(PRIZES);
    expect(await t.opened()).toBe(138);
    expect(await t.stateOf('gacha-big')).toMatchObject({ state: 'passed', note: null });
  });

  test('TC-236-02: 売る前の確認で使い切っても、「使えない」には答える。その分だけで使い切ったら、翌日に答える', async () => {
    const t = await setup(10);
    t.goTo(0, 1);
    await t.sell();
    expect(await t.opened()).toBe(10);
    t.goTo(0, 8);
    const first = await t.reportOne();
    expect(await t.opened()).toBe(20);
    expect(await t.reportState(first)).toBe('answered');
    t.goTo(0, 16);
    const second = await t.reportOne();
    await t.check(0, 23);
    expect(await t.opened()).toBe(20);
    expect(await t.reportState(second)).toBe('checking');
    await t.check(1, 1);
    expect(await t.opened()).toBe(30);
    expect(await t.reportState(second)).toBe('answered');
  });

  test('TC-236-03: AI で確かめる商品も、今日の分を使い切ったら翌日に回す', async () => {
    const t = await setup(15);
    t.goTo(0, 1);
    await t.sell();
    await t.tryOut('gacha');
    await t.check(0, 2);
    expect(await t.stateOf('gacha')).toMatchObject({ state: 'waiting', note: 'tomorrow' });
    expect(await t.opened()).toBe(10);
    await t.check(1, 1);
    expect(await t.stateOf('gacha')).toMatchObject({ state: 'passed' });
  });

  test('TC-236-06: AI で確かめ直す「使えない」は、売る前の確認で使い切っていても断らない', async () => {
    const t = await setup(10);
    t.goTo(0, 1);
    await t.sell();
    // 前に動かした手順がないと、AI に作らせる。
    await t.db.update(schema.fileWatches).set({ steps: null });
    t.goTo(0, 8);
    const made = await t.reportOne();
    expect(t.reviewed).toHaveLength(1);
    expect(await t.reportState(made)).toBe('answered');
  });

  test('TC-236-07: 翌日に続きを動かして決められなければ、「明日、確認します」を消して人に回す', async () => {
    const t = await setup(100);
    t.goTo(0, 9);
    await t.putBig();
    await t.tryOut('gacha-big');
    await t.check(0, 9);
    expect(await t.stateOf('gacha-big')).toMatchObject({ note: 'tomorrow' });
    t.state.runnable = false;
    for (const day of [1, 2, 3, 4])
      for (const hour of [1, 2, 3]) await t.check(day, hour).catch(() => undefined);
    expect(await t.stateOf('gacha-big')).toMatchObject({ inReview: true, note: null });
  });

  test('TC-236-09: 動かして決められなかった景品は、AI の費用が上限に近くても、急ぐ分として見る', async () => {
    const t = await setup(300, 100);
    playWith(t, { use: [tap] });
    t.goTo(0, 9);
    await t.putBig();
    await t.tryOut('gacha-big');
    t.lost.push('p25');
    await t.check(0, 9);
    await t.db
      .update(schema.gameChecks)
      .set({ cost: 84, reviewedAt: new Date() })
      .where(
        eq(
          schema.gameChecks.id,
          t.db
            .select({ id: schema.gameChecks.id })
            .from(schema.gameChecks)
            .where(eq(schema.gameChecks.gameId, t.game.id))
            .limit(1),
        ),
      );
    t.reviewed.length = 0;
    await t.check(0, 10);
    expect(t.reviewed).toEqual([['gacha-big']]);
  });

  test('TC-236-08: 翌日に続きを動かすとき、しばらく売れていない商品は見直さない', async () => {
    const t = await setup(100);
    t.goTo(0, 1);
    await t.sell();
    t.goTo(40, 9);
    await t.putBig(undefined, { withStage: true });
    await t.tryOut('gacha-big');
    await t.check(40, 9);
    await t.check(41, 1);
    t.reviewed.length = 0;
    t.state.page = 'v2';
    t.goTo(42, 9);
    await t.core.watchPages();
    t.played.mockClear();
    await t.core.runChecks();
    // 売っている間に中身が変わった分も、今日の分に収まらない景品は翌日に回る。
    expect(t.prizesRun()).toHaveLength(22);
    await t.check(43, 1);
    expect(t.prizesRun()).toHaveLength(30);
    expect(t.reviewed.flat()).toEqual(['gacha-big']);
  });

  test('TC-236-04: 中身が変わっても、前に動かしたのが古い景品から動かす', async () => {
    const t = await setup(100);
    t.goTo(0, 9);
    await t.putBig();
    await t.tryOut('gacha-big');
    await t.check(0, 9);
    await t.check(1, 1);
    const rest = [];
    for (const day of [2, 3, 4]) {
      t.played.mockClear();
      t.state.page = `v${day}`;
      t.goTo(day, 9);
      await t.core.watchPages();
      await t.core.runChecks();
      rest.push(t.prizesRun().filter((id) => !PRIZES.slice(0, 20).includes(id)));
    }
    expect(new Set(rest.flat()).size).toBe(6);
  });

  test('TC-236-05: 残りの回数に収まる分だけを選ぶ。ガチャは景品を減らす', () => {
    const item = (id: string) => ({ id, name: id, count: 1 });
    const one = (kind: CheckedProduct['kind'], count: number) => ({
      product: {
        ...{ id: `${kind}${count}`, kind, name: 'x' },
        items: Array.from({ length: count }, (_, i) => item(`i${i}`)),
      } as CheckedProduct,
    });
    const plain = one('grant', 2);
    expect(trialsFor(plain.product)).toBe(10);
    expect(trialsFor(one('gacha', 99).product)).toBe(MOST_TRIALS);
    expect(fitting([plain, plain], 19)).toEqual([plain]);
    expect(fitting([plain], 9)).toEqual([]);
    const [cut] = fitting([one('gacha', 30)], 50);
    expect(cut?.product.items).toHaveLength(11);
    expect(fitting([one('gacha', 30)], 9)).toEqual([]);
    expect(fitting([one('gacha', 30), plain], 90)).toHaveLength(1);
  });
});

/** 使えなかった品と、決められなかった品の、そのときの画面を残す。 */
import { asc, eq } from 'drizzle-orm';
import { choosePictures, type Picture, type Scene } from '@game-api/checks';
import { schema } from '@game-api/db';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { checkedGame } from './support/checked-game.ts';
import { memoryPictures } from './support/picture-store.ts';

afterEach(() => void vi.useRealTimers());

async function setup() {
  const store = memoryPictures();
  const t = await checkedGame({ pictures: store.pictures });
  const runs = async (key = 'stage2') => {
    const id = await t.productId(key);
    const rows = await t.db
      .select()
      .from(schema.checkRuns)
      .where(eq(schema.checkRuns.productId, id))
      .orderBy(asc(schema.checkRuns.startedAt));
    return rows.map(({ kind, result, pictures, shots, isOurs, details }) => ({
      ...{ kind, result, pictures, isOurs, details },
      scenes: shots.map(({ scene }) => scene),
      keys: shots.map(({ key: one }) => one),
    }));
  };
  /** 売り始めてから、持っていても出てこない品にする。 */
  const breakLater = async () => {
    await t.passed();
    t.seen.stage2 = false;
    await t.db.delete(schema.checkRuns);
    store.files.clear();
  };
  return { ...t, store, runs, breakLater };
}
const THREE = ['before', 'bought', 'reopened'];

describe('残す写真を選ぶ', () => {
  const shot = (scene: Scene, step: number, item: string | null, isMissed = false): Picture => ({
    ...{ product: 'x', item: scene === 'before' ? null : item, scene, step, isMissed },
    jpeg: new Uint8Array(),
  });
  const nameOf = ({ item, scene, step }: Picture) => `${item ?? '-'} ${scene} ${step}`;

  test('TC-232-01: 多いときは、各場面の最初、最後、押せなかった操作を先に残し、見る順に並べる', () => {
    const all = (['before', 'bought', 'reopened'] as const).flatMap((scene) =>
      Array.from({ length: 9 }, (_, step) =>
        shot(scene, step, 'a', scene === 'bought' && step === 4),
      ),
    );
    expect(choosePictures(all, { max: 7 }).map(nameOf)).toEqual([
      ...['- before 0', '- before 8', 'a bought 0', 'a bought 4', 'a bought 8'],
      ...['a reopened 0', 'a reopened 8'],
    ]);
    expect(choosePictures(all, { max: 100 })).toHaveLength(27);
  });

  test('TC-232-02: ガチャでは、使えなかった景品の画面を先に残す', () => {
    const all = ['a', 'b', 'c'].flatMap((item) => [
      ...(item === 'a' ? [shot('before', 0, null)] : []),
      ...[shot('bought', 0, item), shot('reopened', 0, item)],
    ]);
    expect(choosePictures(all, { max: 3, first: ['c'] }).map(nameOf)).toEqual([
      ...['- before 0', 'c bought 0', 'c reopened 0'],
    ]);
  });
});

describe('結果と写真を残す', { timeout: 60_000 }, () => {
  test('TC-232-03: 使えた回は、文字の記録だけを残す', async () => {
    const t = await setup();
    await t.passed();
    const [run] = await t.runs();
    expect(run).toMatchObject({ kind: 'review', result: 'works', pictures: 'not_needed' });
    expect(run?.details?.seen).toMatchObject([{ id: 'stage2', called: true }]);
    expect(t.store.files.size).toBe(0);
  });

  test('TC-232-04: 2回続けて使えなければ、1回目と2回目の両方を残す', async () => {
    const t = await setup();
    await t.breakLater();
    await t.report();
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
    const runs = await t.runs();
    expect(runs.map(({ result, pictures }) => [result, pictures])).toEqual([
      ['broken', 'kept'],
      ['broken', 'kept'],
    ]);
    for (const { scenes, keys } of runs) {
      expect(scenes).toEqual(THREE);
      for (const key of keys) {
        expect(key).toMatch(/^kept\/[0-9a-f-]{36}\.jpg$/);
        expect(t.store.files.has(key)).toBe(true);
      }
    }
  });

  test('TC-232-05: 1回目だけ使えなかった品の写真は、1日で消える場所に置いたままにする', async () => {
    const t = await setup();
    await t.breakLater();
    await t.report();
    // 1回目のあと、2回目の前に直る。
    let times = 0;
    const { runner } = t.checks;
    const run = runner.run.bind(runner);
    vi.spyOn(runner, 'run').mockImplementation(async (request) => {
      times += 1;
      if (times === 2) t.seen.stage2 = true;
      return run(request);
    });
    await t.core.runChecks();
    expect((await t.runs()).map(({ result, pictures }) => [result, pictures])).toEqual([
      ['broken', 'not_needed'],
      ['works', 'not_needed'],
    ]);
    expect([...t.store.files.keys()].filter((key) => !key.startsWith('waiting/'))).toEqual([]);
  });

  test('TC-232-06: 途中で落ちた回は「決められなかった」とし、そこまでの写真を残す', async () => {
    const t = await setup();
    await t.tryOut('stage2');
    t.state.runnable = false;
    await t.core.runChecks();
    const [run] = await t.runs();
    expect(run).toMatchObject({
      result: 'unsure',
      pictures: 'kept',
      details: { reason: 'crashed' },
    });
    expect(run?.scenes.length).toBeGreaterThan(0);
    expect(await t.stateOf()).not.toMatchObject({ state: 'passed' });
  });

  test('TC-232-07: 写真を保存できなくても、3回試してから文字だけを残し、止めて返金する', async () => {
    const t = await setup();
    await t.breakLater();
    const [made] = await t.report();
    t.store.state.refuses = Infinity;
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
    expect(await t.reportState(made)).toBe('refunding');
    const runs = await t.runs();
    expect(runs.map(({ result, pictures, keys }) => [result, pictures, keys])).toEqual([
      ['broken', 'failed', []],
      ['broken', 'failed', []],
    ]);
    expect(t.store.state.tries).toBe(6);
    expect(t.alerts.filter(({ kind }) => kind === 'pictures_lost')).toHaveLength(1);
  });

  test('TC-232-08: 写真が撮れなければ、そう書く。JPEG でないものや大きすぎるものは残さない', async () => {
    for (const shot of [null, new Uint8Array([1, 2, 3]), bigPicture()]) {
      const t = await setup();
      await t.breakLater();
      await t.report();
      t.state.shot = shot;
      await t.core.runChecks();
      expect(await t.stateOf()).toMatchObject({ state: 'broken' });
      expect((await t.runs()).map(({ pictures }) => pictures)).toEqual(['not_taken', 'not_taken']);
      expect(t.store.files.size).toBe(0);
    }
  });

  test('TC-232-09: 1つのゲームで1日に写真を残すのは20件まで。超えた分は文字だけを残す', async () => {
    const t = await setup();
    await t.breakLater();
    const add = (count: number, gameId: string | null) =>
      t.db.insert(schema.checkRuns).values(
        Array.from({ length: count }, () => ({
          ...({ gameId, kind: 'files', contentHash: '', startedAt: new Date() } as const),
          ...({ finishedAt: new Date(), result: 'unsure', pictures: 'kept' } as const),
        })),
      );
    await add(19, t.game.id);
    await add(5, null);
    await t.report();
    await t.core.runChecks();
    const states = async () => (await t.runs()).map(({ result, pictures }) => [result, pictures]);
    expect(await states()).toEqual([
      ['broken', 'kept'],
      ['broken', 'over_limit'],
    ]);
  });

  test('TC-232-10: 売る前の確認では、人が見る品の写真だけを残す', async () => {
    for (const [answer, pictures] of [
      ['broken', 'not_needed'],
      ['unsure', 'kept'],
    ] as const) {
      const t = await setup();
      t.answers.stage2 = answer;
      if (answer === 'broken') t.seen.stage2 = false;
      await t.tryOut('stage2');
      await t.core.runChecks();
      expect(await t.runs()).toMatchObject([{ result: answer, pictures }]);
    }
  });

  test('TC-232-11: 見本も動かなければ、こちらの故障と書き、見本の写真も残す', async () => {
    const t = await setup();
    await t.breakLater();
    await t.report();
    for (const id of ['sample-stage', 'sample-gacha']) t.seen[id] = false;
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    const last = (await t.runs()).at(-1);
    expect(last).toMatchObject({ result: 'unsure', isOurs: true, pictures: 'kept' });
    const samples = await t.db
      .select()
      .from(schema.checkRuns)
      .where(eq(schema.checkRuns.kind, 'sample'));
    expect(samples.length).toBeGreaterThan(0);
    for (const sample of samples)
      expect(sample).toMatchObject({ gameId: null, result: 'broken', pictures: 'kept' });
  });

  test('TC-232-12: 置き場所がなければ写真は撮らず、確認は前と同じに進める', async () => {
    const t = await checkedGame();
    const shots = vi.fn();
    const { runner } = t.checks;
    const run = runner.run.bind(runner);
    vi.spyOn(runner, 'run').mockImplementation((request) => {
      for (const { onShot } of request.trials) if (onShot) shots();
      return run(request);
    });
    await t.passed();
    t.seen.stage2 = false;
    await t.report();
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
    expect(shots).not.toHaveBeenCalled();
  });
});

const bigPicture = () => {
  const jpeg = new Uint8Array(500_001);
  jpeg.set([0xff, 0xd8, 0xff]);
  return jpeg;
};

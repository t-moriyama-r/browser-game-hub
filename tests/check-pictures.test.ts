/** 使えなかった品と、決められなかった品の、そのときの画面を残す。 */
import { asc, eq, sql } from 'drizzle-orm';
import {
  choosePictures,
  collectPictures,
  type Picture,
  type Scene,
  type Seen,
} from '@game-api/checks';
import { schema } from '@game-api/db';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { checkRunService, type RunOutcome } from '../packages/core/src/check-runs.ts';
import { checkedGame } from './support/checked-game.ts';
import { memoryPictures } from './support/picture-store.ts';
import { setup as timedGame } from './support/timed-game.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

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

  test('TC-232-15: まとめて開ける商品でも、3つの場面を全部残す', () => {
    const all = (['before', 'bought', 'reopened'] as const).flatMap((scene) =>
      Array.from({ length: 16 }, (_, step) => shot(scene, step, 'pack')),
    );
    const chosen = choosePictures(all, { max: 15, first: ['stage-a', 'stage-b'] });
    expect(new Set(chosen.map(({ scene }) => scene))).toEqual(new Set(THREE));
  });

  test('TC-232-16: 1つの場面で持つ写真は5枚まで。多すぎるときは、最初と最後だけにする', () => {
    const fill = (size: number) => {
      const album = collectPictures();
      for (let step = 0; step < 21; step += 1) {
        const jpeg = new Uint8Array(size);
        jpeg.set([0xff, 0xd8, 0xff]);
        for (let item = 0; item < 40; item += 1) {
          album.add({ ...shot('bought', step, `i${item}`, step === 9), jpeg });
        }
      }
      return album.all().filter(({ item }) => item === 'i0');
    };
    const few = fill(100);
    expect(few).toHaveLength(5);
    expect(few.map(({ step }) => step)).toEqual(expect.arrayContaining([0, 9, 20]));
    expect(fill(400_000).map(({ step }) => step)).toEqual([0, 20]);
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
    expect(runs.map(({ result, pictures }) => [result, pictures])).toEqual([
      ['broken', 'failed'],
      ['broken', 'failed'],
    ]);
    expect(t.store.files.size).toBe(0);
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

  test('TC-232-09: 1つのゲームで1日に写真を残す回数には上限がある。超えた分は文字だけを残す', async () => {
    const t = await setup();
    await t.breakLater();
    const add = (count: number, gameId: string | null) =>
      t.db.insert(schema.checkRuns).values(
        Array.from({ length: count }, () => ({
          ...({ gameId, kind: 'reports', contentHash: '', startedAt: new Date() } as const),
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
    expect(last).toMatchObject({
      ...{ result: 'unsure', isOurs: true, pictures: 'kept' },
      details: { reason: null },
    });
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

describe('記録に失敗しても、確認は止めない', { timeout: 60_000 }, () => {
  test('TC-232-17: ゲームが出した読めない文字や長い文があっても、結果を残す', async () => {
    const t = await setup();
    await t.breakLater();
    await t.report();
    t.state.errors = [`\u0000${'😀'.repeat(400)}`, '\ud83d'];
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
    const runs = await t.runs();
    expect(runs.map(({ result }) => result)).toEqual(['broken', 'broken']);
    expect(JSON.stringify(runs)).not.toContain('\\u0000');
  });

  test('TC-232-18: 記録を書けなくても、止めて返金し、運営に知らせる', async () => {
    const t = await setup();
    await t.breakLater();
    const [made] = await t.report();
    await t.ownerDb.execute(
      sql`alter table check_runs add constraint broken_on_purpose check (false) not valid`,
    );
    try {
      await t.core.runChecks();
    } finally {
      await t.ownerDb.execute(sql`alter table check_runs drop constraint broken_on_purpose`);
    }
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
    expect(await t.reportState(made)).toBe('refunding');
    expect(t.alerts.filter(({ kind }) => kind === 'pictures_lost').length).toBeGreaterThan(0);
  });

  test('TC-232-19: 置き場所が答えなくても、決めた時間で待つのをやめて先へ進む', async () => {
    const t = await setup();
    await t.breakLater();
    await t.report();
    t.store.state.hangs = true;
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken' });
    expect((await t.runs()).map(({ pictures }) => pictures)).toEqual(['failed', 'failed']);
  });

  test('TC-232-20: 1回目の写真を残す場所へ移せなかったときも、運営に1回だけ知らせる', async () => {
    const t = await setup();
    await t.breakLater();
    await t.report();
    t.store.state.keepsNothing = true;
    await t.core.runChecks();
    expect((await t.runs()).map(({ pictures }) => pictures)).toEqual(['failed', 'kept']);
    expect(t.alerts.filter(({ kind }) => kind === 'pictures_lost')).toHaveLength(1);
  });

  /** 30種類のガチャを売り、p25 と p03 を5分ずらして1回ずつ動かしたところ。 */
  const twoPrizes = async () => {
    const t = await timedGame({ pictures: memoryPictures().pictures });
    await t.sellBig();
    for (const [minutes, prize] of [
      [0, 24],
      [5, 2],
    ] as const) {
      t.at(DAY + minutes * MINUTE);
      t.lost.push(...(minutes === 0 ? ['p25', 'p03'] : []));
      t.next.prize = prize;
      await t.reportOne('gacha-big');
    }
    const runs = async () => {
      const rows = await t.db
        .select()
        .from(schema.checkRuns)
        .where(eq(schema.checkRuns.productId, await t.productId('gacha-big')))
        .orderBy(asc(schema.checkRuns.startedAt));
      return rows
        .filter(({ kind }) => kind === 'reports')
        .map(({ details, pictures, isOurs }) => [details?.items.join(), pictures, isOurs]);
    };
    return { ...t, runs };
  };

  test('TC-232-24: ガチャでは、1回目の写真を景品ごとに待たせて、それぞれの2回目で決める', async () => {
    const waiting = [
      ['p25', 'waiting', false],
      ['p03', 'waiting', false],
    ];
    const both = await twoPrizes();
    expect(await both.runs()).toEqual(waiting);
    both.at(DAY + 16 * MINUTE);
    await both.core.runChecks();
    expect((await both.runs()).slice(0, 2).map(([, pictures]) => pictures)).toEqual([
      'kept',
      'kept',
    ]);

    const one = await twoPrizes();
    one.lost.splice(one.lost.indexOf('p03'), 1);
    one.at(DAY + 16 * MINUTE);
    await one.core.runChecks();
    expect(await one.stateOf('gacha-big')).toMatchObject({ state: 'broken' });
    const pictures = (await one.runs()).slice(0, 2).map((run) => run[1]);
    expect(pictures).toEqual(['kept', 'not_needed']);

    const ours = await twoPrizes();
    for (const id of ['sample-stage', 'sample-gacha']) ours.broken(id);
    ours.at(DAY + 16 * MINUTE);
    await ours.core.runChecks();
    expect((await ours.runs()).map((run) => run[2])).not.toContain(false);
  });

  test('TC-232-27: 売る前のガチャでも、決められない景品が混ざった回は、人が見るので写真を残す', async () => {
    for (const [isMixed, pictures] of [
      [false, 'not_needed'],
      [true, 'kept'],
    ] as const) {
      const t = await timedGame({ pictures: memoryPictures().pictures });
      const { runner } = t.checks;
      const run = runner.run.bind(runner);
      // p26 だけは、購入の画面を開くところまで進めない。
      runner.run = async (request) =>
        (await run(request)).map((trace, index) => {
          const buys = request.trials[index]?.buys;
          const isStuck = isMixed && buys?.gives.some(({ id }) => id === 'p26');
          return isStuck ? { ...trace, called: [] } : trace;
        });
      t.lost.push('p25', 'p26');
      if (!isMixed) t.lost.pop();
      await t.sellBig();
      const rows = await t.db
        .select()
        .from(schema.checkRuns)
        .where(eq(schema.checkRuns.productId, await t.productId('gacha-big')));
      const rest = rows.filter(({ kind }) => kind === 'rest');
      expect(rest.map((row) => [row.details?.items, row.pictures])).toEqual([[['p25'], pictures]]);
    }
  });

  test('TC-232-28: 1枚に2つの景品が写っていても、別々に使えるようになれば消えるのに任せる', async () => {
    const store = memoryPictures();
    const t = await setup();
    const productId = await t.productId('stage2');
    const { open } = checkRunService(
      { db: t.db, onOperatorAlert: () => Promise.resolve() } as unknown as Parameters<
        typeof checkRunService
      >[0],
      () => ({ ...t.checks, pictures: store.pictures }),
    );
    const once = async (outcome: RunOutcome) => {
      const at = { gameId: t.game.id, kind: 'rest', hash: 'x' } as const;
      const album = await open(at, [{ productId, keys: ['g'], steps: null }]);
      const shot = { step: 0, isMissed: false, jpeg: new Uint8Array([0xff, 0xd8, 0xff]) };
      album.camera?.({ ...shot, product: 'g', item: 'a', scene: 'bought' });
      await album.close(() => outcome);
    };
    const pictures = async () => (await t.runs()).map((run) => run.pictures);
    const both = ['a', 'b'];
    await once({ result: 'broken', tried: both, items: both, isFirst: true });
    await once({ result: 'works', tried: ['a'], working: ['a'] });
    expect(await pictures()).toEqual(['waiting', 'not_needed']);
    await once({ result: 'works', tried: ['b'], working: ['b'] });
    expect(await pictures()).toEqual(['not_needed', 'not_needed', 'not_needed']);
  });

  test('TC-232-25: 2回目でこちらの故障と分かったら、1回目の記録もそう書き直す', async () => {
    const store = memoryPictures();
    const t = await timedGame({ pictures: store.pictures });
    await t.sell();
    await t.db.delete(schema.checkRuns);
    t.at(DAY);
    t.broken();
    await t.reportOne();
    for (const id of ['sample-stage', 'sample-gacha']) t.broken(id);
    t.at(DAY + 11 * MINUTE);
    await t.core.runChecks();
    const rows = await t.db
      .select()
      .from(schema.checkRuns)
      .where(eq(schema.checkRuns.productId, await t.productId('stage2')));
    expect(rows.map(({ result, isOurs, details }) => [result, isOurs, details?.reason])).toEqual([
      ['unsure', true, null],
      ['unsure', true, null],
    ]);
  });

  test('TC-232-26: 知らせを送れなかったときは、次に残せなかったときに知らせ直す', async () => {
    const t = await setup();
    await t.breakLater();
    await t.report();
    t.store.state.refuses = Infinity;
    let times = 0;
    vi.spyOn(t.alerts, 'push').mockImplementation((alert) => {
      if (alert.kind === 'pictures_lost') times += 1;
      if (times === 1) throw new Error('the mail is down');
      return 0;
    });
    await t.core.runChecks();
    expect(times).toBe(2);
  });

  test('TC-232-21: 2回目の写真が撮れなくても、1回目の写真は残す', async () => {
    const t = await setup();
    await t.breakLater();
    await t.report();
    const { runner } = t.checks;
    const run = runner.run.bind(runner);
    let times = 0;
    vi.spyOn(runner, 'run').mockImplementation(async (request) => {
      times += 1;
      if (times === 2) t.state.shot = null;
      return run(request);
    });
    await t.core.runChecks();
    expect((await t.runs()).map(({ pictures }) => pictures)).toEqual(['kept', 'not_taken']);
  });

  test('TC-232-22: 売る前の確認でも、した操作を残す。画面に出た文そのものは残さない', async () => {
    const t = await setup();
    await t.passed();
    const [run] = await t.runs();
    expect(run?.details?.steps).toHaveProperty('use');
    const [seen] = (run?.details?.seen ?? []) as Seen[];
    expect(Object.values(seen?.bought ?? {}).map((one) => typeof one)).toEqual([
      'number',
      'number',
    ]);
  });

  test('TC-232-23: 買った人の「使えない」で動かした分の写真は、ほかの確認と別に数える', async () => {
    const t = await setup();
    await t.breakLater();
    await t.db.insert(schema.checkRuns).values(
      Array.from({ length: 30 }, () => ({
        ...({ gameId: t.game.id, kind: 'review', contentHash: '', startedAt: new Date() } as const),
        ...({ finishedAt: new Date(), result: 'unsure', pictures: 'kept' } as const),
      })),
    );
    await t.report();
    await t.core.runChecks();
    expect((await t.runs()).map(({ pictures }) => pictures)).toEqual(['kept', 'kept']);
  });
});

const bigPicture = () => {
  const jpeg = new Uint8Array(500_001);
  jpeg.set([0xff, 0xd8, 0xff]);
  return jpeg;
};

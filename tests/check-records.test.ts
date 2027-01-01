/** 商品を確かめた記録と写真を、運営の人だけが見て、1枚ずつ消せる。 */
import { and, eq } from 'drizzle-orm';
import { schema } from '@game-api/db';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { checkRunService } from '../packages/core/src/check-runs.ts';
import { checkedGame } from './support/checked-game.ts';
import { deskOf } from './support/operator-desk.ts';
import { Passkey } from './support/passkey.ts';
import { memoryPictures } from './support/picture-store.ts';
import { createService } from './support/service.ts';
import type { ProductRunsView } from '@game-api/contracts';

afterEach(() => void vi.useRealTimers());

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** 売ったあとで使えなくなり、2回動かして止めた商品と、運営の人。 */
async function setup() {
  const store = memoryPictures();
  const t = await checkedGame({ pictures: store.pictures, archive: store.archive });
  const service = createService(t);
  await t.passed();
  t.seen.stage2 = false;
  await t.report();
  await t.core.runChecks();
  const productId = await t.productId('stage2');
  const operator = async (name = '佐藤') => {
    const desk = deskOf(service.app);
    await desk.register(await service.operatorAuth.invite({ name }));
    return desk;
  };
  const me = await operator();
  const list = async () =>
    (await me.call('GET', `api/products/${productId}/runs`)).body as unknown as ProductRunsView;
  const failed = async () => {
    const run = (await list()).runs.find(({ shots }) => shots.length > 0);
    const [shot] = run?.shots ?? [];
    if (!run || !shot) throw new Error('no pictures');
    return {
      run,
      shot,
      view: `api/runs/${run.id}/view`,
      at: `api/runs/${run.id}/pictures/${shot.id}`,
    };
  };
  const logs = (action: 'check_run.viewed' | 'check_run.picture_removed') =>
    t.db.query.auditLogs.findMany({
      where: and(eq(schema.auditLogs.action, action), eq(schema.auditLogs.gameId, t.game.id)),
    });
  return { ...t, ...service, store, productId, operator, me, list, failed, logs };
}

describe('確認の記録を見る', { timeout: 60_000 }, () => {
  test('TC-234-01: 使えた回も使えなかった回も、新しい順に、見本の結果と並べて見られる', async () => {
    const t = await setup();
    const { name, gameName, runs } = await t.list();
    expect([name, gameName]).toEqual([expect.stringContaining('ステージ'), expect.any(String)]);
    const own = runs.filter(({ kind }) => kind !== 'sample');
    expect(own.map(({ kind, result, pictures }) => [kind, result, pictures])).toEqual([
      ['reports', 'broken', 'kept'],
      ['reports', 'broken', 'kept'],
      ['review', 'works', 'not_needed'],
    ]);
    expect(runs.some(({ kind, result }) => kind === 'sample' && result === 'works')).toBe(true);
    expect(own[0]?.shots.map(({ scene }) => scene)).toEqual(['before', 'bought', 'reopened']);
    // 置き場所の名前は、画面に渡さない。
    expect(JSON.stringify(runs)).not.toMatch(/kept\/|waiting\/|\.jpg/);
  });

  test('TC-234-02: 写真は、見た記録を残した人にだけ、5分の間渡す', async () => {
    const t = await setup();
    const { run, view, at } = await t.failed();
    expect((await t.me.ask('GET', at)).status).toBe(403);
    expect(await t.logs('check_run.viewed')).toEqual([]);

    expect((await t.me.call('POST', view, {})).status).toBe(204);
    expect(await t.logs('check_run.viewed')).toMatchObject([
      { actor: expect.stringMatching(/^operator:/) as string, subjectId: run.id },
    ]);
    const picture = await t.me.ask('GET', at);
    expect(picture.status).toBe(200);
    expect(picture.headers.get('content-type')).toBe('image/jpeg');
    expect(picture.headers.get('cache-control')).toBe('no-store');
    expect(picture.headers.get('x-content-type-options')).toBe('nosniff');
    expect([...new Uint8Array(await picture.arrayBuffer())].slice(0, 3)).toEqual([255, 216, 255]);

    const other = await t.operator('鈴木');
    expect((await other.ask('GET', at)).status).toBe(403);
    const stranger = deskOf(t.app);
    expect((await stranger.ask('GET', at)).status).toBe(401);
    expect((await stranger.call('GET', `api/products/${t.productId}/runs`)).status).toBe(401);

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6 * MINUTE });
    expect((await t.me.ask('GET', at)).status).toBe(403);
  });

  test('TC-234-03: 理由を書くと、写真を1枚だけ消せる。だれが消したかと、文字の記録は残る', async () => {
    const t = await setup();
    const { run, shot, view, at } = await t.failed();
    const before = t.store.files.size;
    expect((await t.me.call('POST', `${at}/remove`, { reason: ' ' })).status).toBe(400);
    const reason = '載せてはいけない絵が写っていた';
    t.store.state.refuses = 1;
    expect((await t.me.call('POST', `${at}/remove`, { reason })).status).toBe(500);
    expect((await t.failed()).shot.id).toBe(shot.id);
    expect(await t.logs('check_run.picture_removed')).toEqual([]);

    expect((await t.me.call('POST', `${at}/remove`, { reason })).status).toBe(204);
    expect(t.store.files.size).toBe(before - 1);
    expect([...t.store.files.keys()].some((key) => key.includes(shot.id))).toBe(false);
    const now = (await t.list()).runs.find(({ id }) => id === run.id);
    expect(now?.shots).toHaveLength(run.shots.length - 1);
    expect(now?.seen).toEqual(run.seen);
    expect(await t.logs('check_run.picture_removed')).toMatchObject([
      { subjectId: run.id, detail: { reason } },
    ]);
    await t.me.call('POST', view, {});
    expect((await t.me.ask('GET', at)).status).toBe(404);
    expect((await t.me.call('POST', `${at}/remove`, { reason })).status).toBe(404);
  });

  test('TC-234-04: 残す日数が過ぎた分は、消えたと分かる。文字の記録は残る', async () => {
    const t = await setup();
    await t.db
      .update(schema.checkRuns)
      .set({ startedAt: new Date(Date.now() - 181 * DAY) })
      .where(eq(schema.checkRuns.kind, 'reports'));
    const old = (await t.list()).runs.filter(({ kind }) => kind === 'reports');
    expect(old.map(({ pictures, shots, result }) => [pictures, shots, result])).toEqual([
      ['expired', [], 'broken'],
      ['expired', [], 'broken'],
    ]);
  });

  test('TC-234-07: 開発者の操作の記録には、写真を見たことも、消したことも出ない', async () => {
    const t = await setup();
    const { view, at } = await t.failed();
    await t.me.call('POST', view, {});
    await t.me.call('POST', `${at}/remove`, { reason: '消すわけ' });
    expect(await t.logs('check_run.viewed')).toHaveLength(1);
    expect(await t.logs('check_run.picture_removed')).toHaveLength(1);
    const logs = await t.core.listAuditLogs(t.developer.developerId, t.game.id);
    expect(logs.length).toBeGreaterThan(0);
    expect(JSON.stringify(logs)).not.toContain('check_run');
  });

  test('TC-234-08: 古い回にも、そのすぐあとに動かした見本の結果が並ぶ', async () => {
    const t = await setup();
    const old = Date.now() - 30 * DAY;
    const sample = { gameId: null, kind: 'sample', contentHash: '' } as const;
    await t.db
      .update(schema.checkRuns)
      .set({ startedAt: new Date(old) })
      .where(eq(schema.checkRuns.kind, 'review'));
    await t.db.insert(schema.checkRuns).values([
      { ...sample, startedAt: new Date(old + MINUTE), finishedAt: new Date(), result: 'broken' },
      // 少し前に動かした見本の結果を、使い回すことがある。
      {
        ...sample,
        startedAt: new Date(old - 30 * MINUTE),
        finishedAt: new Date(),
        result: 'works',
      },
      // 途中で落ちた分も、こちらの故障の手がかりになる。
      { ...sample, startedAt: new Date(old + 2 * MINUTE) },
      ...Array.from({ length: 60 }, (_, i) => ({
        ...{ ...sample, startedAt: new Date(old + DAY + i * MINUTE) },
        ...{ finishedAt: new Date(), result: 'works' as const },
      })),
    ]);
    const samples = (await t.list()).runs.filter(({ kind }) => kind === 'sample');
    const then = samples.filter(({ at }) => new Date(at).getTime() < old + DAY);
    expect(then.map(({ result }) => result)).toEqual([null, 'broken', 'works']);
  });

  test('TC-234-09: 取れなかったファイルがいくつあっても、切って残し、一覧は開ける', async () => {
    const t = await setup();
    const { open } = checkRunService(
      { db: t.db, onOperatorAlert: () => Promise.resolve() } as unknown as Parameters<
        typeof checkRunService
      >[0],
      () => t.checks,
    );
    const album = await open({ gameId: t.game.id, kind: 'files', hash: 'x' }, [
      { productId: t.productId, keys: ['stage2'], steps: null },
    ]);
    const lost = Array.from({ length: 1_000 }, (_, i) => `/${i}${'a'.repeat(7_000)}`);
    await album.close(() => ({ result: 'unsure', lost }));
    const [run] = (await t.list()).runs;
    expect(run?.lost).toHaveLength(20);
    expect(Math.max(...(run?.lost ?? []).map(({ length }) => length))).toBeLessThan(210);
  });

  test('TC-234-05: 画面では、初めは小さくぼかして出し、押すと大きくなり、理由を書いて消せる', async () => {
    const t = await setup();
    const key = new Passkey();
    const invite = await t.operatorAuth.invite({ name: '高橋' });
    const page = await t.device().openOps(key, `#/invite/${invite}`);
    await page.press('この端末を登録する');
    await page.see('運営: 高橋');
    const { defaultView } = page.document;
    if (defaultView) defaultView.location.hash = `#/runs/${t.productId}`;
    expect(await page.see('使えなかった')).toContain('「使えない」が届いたときの確認');
    expect(page.document.querySelector('img')).toBeNull();
    await page.press('画面を見る（3枚）');
    await page.see('中の文は、開発者が書いたものです');
    const images = [...page.document.querySelectorAll('img')];
    expect(images).toHaveLength(3);
    expect(images.every(({ className }) => className === 'hidden-shot')).toBe(true);
    expect(images[0]?.closest('a')).toBeNull();
    images[0]?.closest('button')?.click();
    expect(images[0]?.className).toBe('');
    expect(images[0]?.closest('figure')?.className).toBe('large');

    await page.press('消す');
    await page.type('reason', '個人の名前が写っていた');
    page.document.querySelector<HTMLFormElement>('form.confirm')?.requestSubmit();
    await page.see('画面を見る（2枚）');
    await page.press('操作の記録');
    const logs = await page.see('確認の写真を1枚消した');
    expect(logs).toContain('確認の写真を見た');
    expect(logs).toContain('個人の名前が写っていた');
  });
});

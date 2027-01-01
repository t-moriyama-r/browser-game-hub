/** AI に渡す説明と、お試しの一覧を、ファイルとして外に置く。開かれても、データベースを起こさない。 */
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { createApp } from '@game-api/api';
import { schema } from '@game-api/db';
import { by, catalog, GAME_ORIGIN, SERVICE_URL, temporaryHarness } from './support/harness.ts';
import { memoryQueue } from './support/memory-queue.ts';

/** 外の置き場所の代わり。log は、置いた名前と消した名前。 */
function outside() {
  const kept = new Map<string, string>();
  const log: string[] = [];
  const state: { beforePut: (name: string) => Promise<void> } = {
    beforePut: () => Promise.resolve(),
  };
  const files = {
    put: async (name: string, text: string) => {
      await state.beforePut(name);
      log.push(name);
      kept.set(name, text);
    },
    remove: (name: string) => {
      log.push(`-${name}`);
      kept.delete(name);
      return Promise.resolve();
    },
  };
  return { kept, log, state, files };
}

async function start() {
  const q = memoryQueue();
  const out = outside();
  const guideFiles = { files: out.files, revision: 'v1' };
  const h = await temporaryHarness({ queue: q.queue, guideFiles });
  const app = createApp({
    ...{ core: h.core, serviceOrigin: SERVICE_URL, countryOf: () => 'JP' },
    auth: { authenticate: () => null },
  });
  const { developer, game } = await h.newGame();
  const urlOf = async () => (await h.core.viewGuide(developer.developerId, game.id)).url;
  /** サーバーが答える文。作った日時だけは、見比べない。 */
  const timeless = (text: string) => text.replace(/^- 作った日時: .*$/m, '');
  const served = async (name: string) => {
    const response = await app.request(`/ai/${name}`);
    return response.ok ? timeless(await response.text()) : undefined;
  };
  const stored = (name: string) => {
    const text = out.kept.get(name);
    return text === undefined ? undefined : timeless(text);
  };
  const names = async () => {
    const rows = await h.db
      .select()
      .from(schema.guideAddresses)
      .where(eq(schema.guideAddresses.gameId, game.id));
    return rows
      .filter(({ kind }) => kind !== 'confirm')
      .map(({ kind, token }) => (kind === 'guide' ? `${token}.txt` : `t/${token}.json`));
  };
  return { h, q, out, app, developer, game, urlOf, served, stored, names };
}

test('TC-249-01: 説明に載ることが変わると、どれでも、すぐに書き直す。置いたものは、サーバーの答えと同じ', async () => {
  const t = await start();
  const { h, q, developer, game } = t;
  const put = (price: number) =>
    h.core.putProduct(developer, game.id, 'stage2', {
      items: { stage2: { name: 'ステージ2' } },
      product: { ...catalog.products.stage2, price },
    });
  const name = (await t.urlOf()).split('/ai/')[1] ?? '';
  const changes: [string, () => Promise<unknown>, string?][] = [
    ['初めて開く', () => t.urlOf(), 'stage2'],
    ['値段', () => put(450), 'stage2'],
    ['商品を止める', () => h.core.stopProduct(developer, game.id, 'stage2')],
    ['また売る', () => h.core.resumeProduct(developer, game.id, 'stage2'), 'stage2'],
    ['サイト', () => h.core.putSites(developer, game.id, { sites: [`${GAME_ORIGIN}/other`] })],
    [
      'テスト購入',
      async () => h.buy(await h.newPlayer(game.id, undefined, 'http://localhost:5173'), 'stage2'),
    ],
    [
      '確認の結果',
      () => h.core.recheckProduct(developer, game.id, 'stage2').catch(() => undefined),
    ],
    ['販売の停止', () => h.core.stopSales(game.id, by('確かめる')), '販売が止まっています'],
    ['販売の再開', () => h.core.resumeSales(game.id, by('済んだ')), 'stage2'],
    ['公開の停止', () => h.core.setGameStatus(game.id, 'suspended', by('x')), '止まっています'],
    ['公開の再開', () => h.core.setGameStatus(game.id, 'active', by('x')), 'stage2'],
    ['作り直し', () => h.core.renewGuide(developer, game.id), '使えなくなりました'],
    ['開発者をやめる', () => h.core.setClosed(developer, true), '使えなくなりました'],
  ];
  for (const [label, change, text] of changes) {
    await change();
    expect(q.waits('guides'), label).toContain(0);
    await q.work(h.core);
    const names = await t.names();
    expect(names, label).toContain(name);
    for (const one of names) expect(t.stored(one), `${label} ${one}`).toBe(await t.served(one));
    if (text) expect(t.stored(name), label).toContain(text);
    expect(await h.db.$count(schema.guideChanges), label).toBe(0);
  }
  // お試しの合い鍵は、新しくすると、前のものがなくなる。
  expect([...t.out.kept.keys()].filter((one) => one.startsWith('t/'))).toEqual([]);
});

test('TC-249-02: 中身が同じなら置き直さない。プログラムが新しくなったら、全部を見直す。頼みが届かなくても、見回りが書く', async () => {
  const t = await start();
  const { h, q, out } = t;
  await t.urlOf();
  await q.work(h.core);
  expect(out.log).toHaveLength(2);
  out.log.length = 0;
  await h.db.update(schema.products).set({ active: true });
  expect(await h.db.$count(schema.guideChanges)).toBeGreaterThan(0);
  await h.core.askErrands();
  await q.work(h.core);
  expect(out.log).toEqual([]);

  // 新しいプログラムでは、説明の文が変わる。住所を変えて、代わりにする。
  const next = await temporaryHarness({
    ...{ db: h.db, queue: q.queue, issuer: 'https://next.test' },
    guideFiles: { files: out.files, revision: 'v2' },
  });
  await next.core.askErrands();
  await q.work(next.core);
  // ほかのテストのゲームも、同じデータベースにある。
  const names = await t.names();
  const own = () => out.log.filter((name) => names.includes(name));
  const guide = names.find((name) => name.endsWith('.txt')) ?? '';
  expect(own()).toEqual([guide]);
  expect(out.kept.get(guide)).toContain('https://next.test');
  await next.core.askErrands();
  await q.work(next.core);
  expect(own()).toEqual([guide]);
});

test('TC-249-03: 書いている間に変わった分は、もう一度書く。1つがつまずいても、ほかのゲームの分は書き、あとでやり直す', async () => {
  const t = await start();
  const { h, q, out } = t;
  const other = await h.newGame();
  const first = (await t.urlOf()).split('/ai/')[1] ?? '';
  const second =
    (await h.core.viewGuide(other.developer.developerId, other.game.id)).url.split('/ai/')[1] ?? '';
  let times = 0;
  out.state.beforePut = async (name) => {
    if (name !== first) return;
    times += 1;
    if (times === 1) throw new Error('置き場所につながらない');
    if (times === 2) await h.db.update(schema.products).set({ active: false });
  };
  await expect(q.work(h.core)).rejects.toThrow('書き直せない説明');
  expect(out.kept.has(first)).toBe(false);
  expect(out.kept.has(second)).toBe(true);

  await h.core.askErrands();
  await q.work(h.core);
  expect(times).toBe(3);
  for (const name of [first, second]) expect(t.stored(name)).toBe(await t.served(name));
  expect(t.stored(first)).not.toContain('`stage2`');
});

test('TC-249-04: 置き場所がなければ、頼みをためない', async () => {
  const q = memoryQueue();
  const h = await temporaryHarness({ queue: q.queue });
  const { developer, game } = await h.newGame();
  await h.core.viewGuide(developer.developerId, game.id);
  expect(await h.db.$count(schema.guideChanges)).toBeGreaterThan(0);
  await q.work(h.core);
  expect(await h.db.$count(schema.guideChanges)).toBe(0);
});

test('TC-249-05: 説明に出る表は、データベースを直に変えても、書き直す頼みが残る。URL を作っていないゲームの分は残さない', async () => {
  const t = await start();
  const { db } = t.h;
  const { products, productVersions, productChecks, items, games, gameOrigins } = schema;
  const product = await db.query.products.findFirst({ where: eq(products.gameId, t.game.id) });
  if (!product) throw new Error('no product');
  const version = await db.query.productVersions.findFirst({
    where: eq(productVersions.productId, product.id),
  });
  if (!version) throw new Error('no version');
  const ours = eq(schema.guideChanges.gameId, t.game.id);
  const changes: Record<string, () => Promise<unknown>> = {
    games: () => db.update(games).set({ name: '新しい名前' }).where(eq(games.id, t.game.id)),
    products: () => db.update(products).set({ effect: 'x' }).where(eq(products.id, product.id)),
    product_versions: () =>
      db.insert(productVersions).values({
        ...{ productId: product.id, version: 99, name: version.name },
        ...{ currency: version.currency, definition: version.definition },
      }),
    items: () => db.update(items).set({ name: 'y' }).where(eq(items.gameId, t.game.id)),
    game_origins: () => db.delete(gameOrigins).where(eq(gameOrigins.gameId, t.game.id)),
    product_checks: () =>
      db
        .insert(productChecks)
        .values({ productId: product.id, status: 'stopped', promise: 'p', reason: 'no_buy' })
        .onConflictDoUpdate({ target: productChecks.productId, set: { reason: 'crashed' } }),
    developers: () =>
      db
        .update(schema.developers)
        .set({ closedAt: new Date() })
        .where(eq(schema.developers.id, t.developer.developerId)),
  };
  for (const change of Object.values(changes)) await change();
  expect(await db.$count(schema.guideChanges, ours)).toBe(0);

  await t.urlOf();
  changes.games = () =>
    db.update(games).set({ name: 'また新しい名前' }).where(eq(games.id, t.game.id));
  changes.items = () => db.update(items).set({ name: 'z' }).where(eq(items.gameId, t.game.id));
  changes.developers = () =>
    db
      .update(schema.developers)
      .set({ closedAt: null })
      .where(eq(schema.developers.id, t.developer.developerId));
  changes.game_origins = () =>
    db.insert(gameOrigins).values({
      ...{ gameId: t.game.id, origin: GAME_ORIGIN, url: GAME_ORIGIN, verifiedAt: new Date() },
    });
  delete changes.product_versions;
  for (const [table, change] of Object.entries(changes)) {
    await db.delete(schema.guideChanges).where(ours);
    await change();
    expect(await db.$count(schema.guideChanges, ours), table).toBeGreaterThan(0);
  }
});

/** AI に渡す説明と、お試しの一覧を、ファイルとして外に置く。開かれても、データベースを起こさない。 */
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { createApp } from '@game-api/api';
import type { Core, CoreOptions } from '@game-api/core';
import { schema } from '@game-api/db';
import { by, catalog, GAME_ORIGIN, SERVICE_URL, temporaryHarness } from './support/harness.ts';
import { memoryQueue } from './support/memory-queue.ts';

/** 外の置き場所の代わり。log は、置いた名前と消した名前。 */
function outside() {
  const kept = new Map<string, string>();
  const log: string[] = [];
  const state: Record<'beforePut' | 'afterPut', (name: string) => Promise<void>> = {
    beforePut: () => Promise.resolve(),
    afterPut: () => Promise.resolve(),
  };
  const files = {
    put: async (name: string, text: string) => {
      await state.beforePut(name);
      log.push(name);
      kept.set(name, text);
      await state.afterPut(name);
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

test('TC-249-02: プログラムか設定が新しくなったら、全部のゲームの分を書き直す。頼みが届かなくても、見回りが書く', async () => {
  const t = await start();
  const { h, q, out } = t;
  await t.urlOf();
  q.clear();
  const names = await t.names();
  const own = () => out.log.splice(0).filter((name) => names.includes(name));
  const sweepBy = async (core: Core) => {
    await core.askErrands();
    await q.work(core);
  };
  await sweepBy(h.core);
  expect(own().sort()).toEqual([...names].sort());
  await sweepBy(h.core);
  expect(own()).toEqual([]);

  // 1つだけを変えたときに、どれでも書き直す。そのたびに、もとの設定で書いた所から始める。
  const guide = names.find((name) => name.endsWith('.txt')) ?? '';
  const guideFiles = { files: out.files, revision: 'v1' };
  const provider = Object.assign(Object.create(h.provider) as typeof h.provider, {
    minimumAmount: 70,
  });
  const changes: [string, Partial<CoreOptions>][] = [
    ['プログラムの版', { guideFiles: { files: out.files, revision: 'v2' } }],
    ['住所', { issuer: 'https://next.test' }],
    ['最低額', { providers: [provider] }],
    ['鍵の値', { itemSecret: 'lost' }],
  ];
  for (const [label, changed] of changes) {
    const next = await temporaryHarness({ db: h.db, queue: q.queue, guideFiles, ...changed });
    await sweepBy(next.core);
    if (changed.itemSecret) {
      // サーバーが認めなくなったものは、片付ける。
      expect(names.filter((name) => out.kept.has(name))).toEqual([]);
      continue;
    }
    expect(own().sort(), label).toEqual([...names].sort());
    if (changed.issuer) expect(out.kept.get(guide)).toContain('https://next.test/v1/sdk.js');
    await sweepBy(h.core);
    expect(own().sort(), label).toEqual([...names].sort());
  }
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

test('TC-249-08: 置けたのに記録が戻ったあと、中身が前に戻っても、いまの中身に直る', async () => {
  const t = await start();
  const { h, q, out, game } = t;
  const name = (await t.urlOf()).split('/ai/')[1] ?? '';
  await h.core.stopSales(game.id, by('確かめる'));
  await q.work(h.core);
  expect(t.stored(name)).toContain('販売が止まっています');

  // 届いたあとの返事だけが、失われる。
  out.state.afterPut = (one) =>
    one === name ? Promise.reject(new Error('返事がない')) : Promise.resolve();
  await h.core.resumeSales(game.id, by('済んだ'));
  await expect(q.work(h.core)).rejects.toThrow('書き直せない説明');
  expect(t.stored(name)).toContain('stage2');
  out.state.afterPut = () => Promise.resolve();
  await h.core.stopSales(game.id, by('もう一度'));
  await h.core.askErrands();
  await q.work(h.core);
  expect(t.stored(name)).toContain('販売が止まっています');
});

test('TC-249-09: 2つのサーバーが同時に書いても、新しいほうが残る。書いている間、URL の作り直しを待たせない', async () => {
  const t = await start();
  const { h, q, out, developer, game } = t;
  const guideFiles = { files: out.files, revision: 'v1' };
  const other = await temporaryHarness({ db: h.db, queue: q.queue, guideFiles });
  const name = (await t.urlOf()).split('/ai/')[1] ?? '';
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let reached = () => {};
  const isWriting = new Promise<void>((resolve) => (reached = resolve));
  let times = 0;
  out.state.beforePut = (one) => {
    if (one !== name) return Promise.resolve();
    times += 1;
    if (times > 1) return Promise.resolve();
    reached();
    return held;
  };
  const first = q.work(h.core);
  await isWriting;
  await h.core.stopProduct(developer, game.id, 'stage2');
  await h.core.renewGuide(developer, game.id);
  await q.work(other.core);
  // 書いている相手が途中で落ちていても、あとで見直す。
  expect(q.waits('guides').some((wait) => wait > 50_000)).toBe(true);
  release();
  await first;
  const names = await t.names();
  expect(names).toHaveLength(4);
  for (const one of names) expect(t.stored(one), one).toBe(await t.served(one));
});

test('TC-249-10: 書いている間に接続が切れて、あとから古いものが届いても、いまの中身に直る', async () => {
  const t = await start();
  const { h, q, out, developer, game } = t;
  const guideFiles = { files: out.files, revision: 'v1' };
  const other = await temporaryHarness({ db: h.db, queue: q.queue, guideFiles });
  const name = (await t.urlOf()).split('/ai/')[1] ?? '';
  let times = 0;
  out.state.beforePut = async (one) => {
    if (one !== name) return;
    times += 1;
    if (times > 1) return;
    await h.ownerDb.execute(
      // ほかのテストの接続は切らない。
      sql`select pg_terminate_backend(pid) from pg_locks
        where locktype = 'advisory' and granted and classid = 7307
          and database = (select oid from pg_database where datname = current_database())`,
    );
    await h.core.stopProduct(developer, game.id, 'stage2');
    await q.work(other.core);
    expect(t.stored(name)).not.toContain('`stage2`');
  };
  await expect(q.work(h.core)).rejects.toThrow('書き直せない説明');
  await h.core.askErrands();
  await q.work(h.core);
  expect(t.stored(name)).not.toContain('`stage2`');
});

test('TC-249-11: 説明の仕事が一度に重なっても、接続を使い切らない', async () => {
  const t = await start();
  const { h, q } = t;
  const games = await Promise.all(Array.from({ length: 24 }, () => h.newGame()));
  for (const { developer, game } of games) await h.core.viewGuide(developer.developerId, game.id);
  q.clear();
  const job = { kind: 'guides' as const, at: new Date().toISOString() };
  await Promise.all(Array.from({ length: 24 }, () => h.core.runJob(job)));
  expect(await h.db.$count(schema.guideChanges)).toBe(0);
});

test('TC-249-12: 新旧のプログラムが一緒に動いても、1回の仕事で書くのは、ゲームごとに1度だけ', async () => {
  const t = await start();
  const { h, q, out } = t;
  const games = await Promise.all(Array.from({ length: 5 }, () => h.newGame()));
  for (const { developer, game } of games) await h.core.viewGuide(developer.developerId, game.id);
  await q.work(h.core);
  const addresses = schema.guideAddresses;
  const older = { revision: 'older' };
  const isLive = isNull(addresses.retiredAt);
  await h.db.update(addresses).set(older).where(isLive);
  out.log.length = 0;
  // 古いほうが、すぐに書き戻す。
  out.state.beforePut = async (name) => {
    const token = name.replace(/^t\/|\.\w+$/g, '');
    const [own] = await h.db.select().from(addresses).where(eq(addresses.token, token));
    if (own)
      await h.db
        .update(addresses)
        .set(older)
        .where(and(isLive, ne(addresses.gameId, own.gameId)));
  };
  await h.core.runJob({ kind: 'guides', at: new Date().toISOString() });
  expect(out.log.length).toBeGreaterThanOrEqual(10);
  expect(new Set(out.log).size).toBe(out.log.length);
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
    plan: () =>
      db
        .update(games)
        .set({ planProblem: { code: 'no_site' } })
        .where(eq(games.id, t.game.id)),
    remade: () => db.update(items).set({ remadeAt: new Date() }).where(eq(items.gameId, t.game.id)),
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
  changes.plan = () => db.update(games).set({ planProblem: null }).where(eq(games.id, t.game.id));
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

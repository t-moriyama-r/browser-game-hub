/** 買った人に渡すファイルの見張りを試す道具。時間がかかるので、テストは4つのファイルに分けて並べて動かす。 */
import { eq } from 'drizzle-orm';
import { expect, vi } from 'vitest';
import { PracticeReviewer } from '@game-api/checks';
import { PracticeRunner } from '@game-api/checks/practice';
import { lockFile } from '@game-api/contracts/locked';
import type { CheckOptions, CoreOptions } from '@game-api/core';
import { schema } from '@game-api/db';
import { checkedGame } from './checked-game.ts';
import { gameHtml } from './games.ts';
import { by } from './harness.ts';

export const [MINUTE, HOUR, DAY] = [60_000, 60 * 60_000, 24 * 60 * 60_000];
export const OTHER = Buffer.alloc(32, 9).toString('base64url');
export const STAGE = '{"title":"雪の城"}';
export const ORDINARY = '<!doctype html><p>ページがありません</p>'.repeat(10);
export const KINDS = ['locked', 'plain'] as const;
export type Kind = (typeof KINDS)[number];
export type Body = string | Uint8Array;

/** 持っているときだけファイルを読み、中に書いてある名前を画面に出すゲーム。 */
export const pageOf = (kind: Kind, name = 'data/stage2.json') => {
  const read =
    kind === 'locked'
      ? `await gameShop.open('${name}.lock').then((file) => file.json())`
      : `await fetch('${name}').then((file) => file.json())`;
  const apply = `
    const paid = items.some(({ id }) => id === 'stage2') ? ${read} : null;
    text('stage', paid ? paid.title + 'で遊べます' : 'ステージ1だけ');`;
  return gameHtml({ apply }).replace('function show(items)', 'async function show(items)');
};

/** 有料のファイルを使うゲームを1本、売り始めたところ。時刻は after で進める。 */
export async function setup(
  kind: Kind,
  {
    html = pageOf(kind),
    extra = {},
    rules = {},
    options = {},
  }: {
    html?: string;
    extra?: Record<string, string>;
    rules?: Partial<CheckOptions>;
    options?: Partial<CoreOptions>;
  } = {},
) {
  const files = new Map<string, Body>();
  /** ここに入れた場所は、500を返し続ける。 */
  const failing = new Set<string>();
  /** slow は、ファイルを1つ取るたびに進む時間。 */
  const state = { isDown: false, slow: 0 };
  const reviewer = new PracticeReviewer();
  const judged = vi.spyOn(reviewer, 'judge');
  const t = await checkedGame(
    {
      ...{ reviewer, runner: new PracticeRunner({ globalName: 'gameShop' }), ...rules },
      fetchFile: (asked) => {
        const { href, pathname } = new URL(asked);
        if (state.slow && !pathname.endsWith('/')) vi.setSystemTime(Date.now() + state.slow);
        if (state.isDown || failing.has(href)) return Promise.reject(new Error('status 500'));
        // ファイルを置くだけのサイトは、`?` より後ろを見ない。
        const found = files.get(href.split('?')[0] ?? href);
        if (found === undefined) return Promise.resolve(null);
        const body = typeof found === 'string' ? new TextEncoder().encode(found) : found;
        const isPage = typeof found === 'string' && found.startsWith('<!');
        const contentType = isPage || pathname.endsWith('/') ? 'text/html' : 'application/json';
        return Promise.resolve({ body, contentType });
      },
    },
    options,
  );
  // 先の時刻で頼んだままの、ほかのテストのメールを片付けておく。
  const deliver = async () => {
    await t.db.update(schema.mails).set({ nextAttemptAt: new Date(0) });
    await t.core.deliverMails();
  };
  await deliver();
  t.sent.length = 0;
  const site = await t.db.query.gameOrigins.findFirst({
    where: (row, { eq: is }) => is(row.gameId, t.game.id),
  });
  const at = (path: string) => new URL(path, site?.url ?? '').href;
  const { keys } = await t.core.takeItemKeys(t.developer, t.game.id, ['stage2', 'sword', 'shield']);
  const make = (
    content: string,
    itemId: 'stage2' | 'sword' | 'shield' = 'stage2',
  ): Promise<Body> | Body =>
    kind === 'plain'
      ? content
      : lockFile(new TextEncoder().encode(content), { itemId, key: keys[itemId] ?? '' });
  const nameOf = (name: string) => at(kind === 'locked' ? `${name}.lock` : name);
  const paid = nameOf('data/stage2.json');
  files.set(at(''), html);
  for (const [name, content] of Object.entries(extra)) files.set(at(name), content);
  files.set(paid, await make(STAGE));
  await t.tryOut('stage2');
  await t.core.runChecks();
  expect(await t.stateOf()).toMatchObject({ state: 'passed' });
  judged.mockClear();
  const startedAt = Date.now();
  /** 売り始めてから ms たったときに、work をする。 */
  const after = async <T>(ms: number, work: () => Promise<T>): Promise<T> => {
    vi.useFakeTimers({ toFake: ['Date'], now: startedAt + ms });
    try {
      return await work();
    } finally {
      vi.useRealTimers();
    }
  };
  /** 毎日の見回り。続けて、頼まれた仕事も片付ける。 */
  const patrol = (ms: number) =>
    after(ms, async () => {
      await t.core.watchPages({ restMs: 0 });
      await t.core.runChecks();
    });
  /** 決めておいた時刻に見る分だけを片付ける。 */
  const tick = (ms: number) => after(ms, () => t.core.runChecks());
  const lettersOf = async () => {
    await deliver();
    return t.sent.map(({ to, subject, text }) => ({ to, subject, text }));
  };
  const lettersTo = async (title: string) =>
    (await lettersOf()).filter(({ subject }) => subject.endsWith(title));
  const stops = () => lettersTo('1つの商品の販売を止めました');
  const troubles = () => lettersTo('買った商品が使えないかもしれません');
  /** ms の時刻に、別の人が買う。 */
  const buyAt = async (ms: number) => {
    const { player, order } = await t.buyAs();
    const paidAt = new Date(startedAt + ms);
    await t.db.update(schema.orders).set({ paidAt }).where(eq(schema.orders.id, order.id));
    return { player, order };
  };
  const stateNow = async () => (await t.stateOf())?.state;
  const watch = async () => {
    const productId = await t.productId();
    return t.db.query.fileWatches.findFirst({
      where: (row, { eq: is }) => is(row.productId, productId),
    });
  };
  return {
    ...{ ...t, files, failing, state, at, make, nameOf, paid, judged, after, patrol, tick },
    ...{ lettersOf, stops, troubles, buyAt, stateNow, watch, startedAt },
  };
}

export type Set = Awaited<ReturnType<typeof setup>>;

/** 渡せなくなってから2回目に見るまでを進める。 */
export async function untilStopped(t: Set, from = DAY) {
  await t.patrol(from);
  expect(await t.stateNow()).toBe('passed');
  expect(await t.stops()).toHaveLength(0);
  await t.tick(from + 11 * MINUTE);
  expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'files_missing' });
}

export const asyncShow = (apply: string) =>
  gameHtml({ apply }).replace('function show(items)', 'async function show(items)');
/** 持っていない品のファイルも、まとめて頼むゲーム。 */
export const greedy = (names: string[], text = "got.join('と')") =>
  asyncShow(`const got = [];
    for (const name of ${JSON.stringify(names)}) {
      const file = items.length ? await gameShop.open('data/' + name + '.json.lock').catch(() => null) : null;
      if (file) got.push((await file.json()).title);
    }
    text('stage', got.length ? ${text} + 'で遊べます' : 'ステージ1だけ');`);
export const recheck = async (t: Set, ms: number) =>
  t.after(ms, async () => {
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
  });
/** 商品で渡す品を変える。 */
export const regrant = (t: Set, ...ids: ('stage2' | 'sword')[]) =>
  t.core.putCatalog(t.developer, t.game.id, {
    items: { stage2: { name: 'ステージ2' }, sword: { name: '剣' } },
    products: {
      stage2: {
        ...{ name: 'ステージ2', price: 300 },
        grants: Object.fromEntries(ids.map((id) => [id, 1])),
      },
    },
  });

/** 剣も付く商品を売ったあと、剣を外したところ。 */
export async function withoutSword() {
  const t = await setup('locked');
  t.files.set(t.at(''), greedy(['stage2', 'sword']));
  t.files.set(t.at('data/sword.json.lock'), await t.make('{"title":"剣"}', 'sword'));
  await regrant(t, 'stage2', 'sword');
  await recheck(t, MINUTE);
  expect((await t.watch())?.files).toHaveLength(2);
  await regrant(t, 'stage2');
  await recheck(t, HOUR);
  expect(await t.stateNow()).toBe('passed');
  t.judged.mockClear();
  return t;
}

/** AI が決められないと答えるようにする。 */
export const unsure = (t: Set) =>
  t.judged.mockImplementation((_, seen) =>
    Promise.resolve({
      answer: seen.map(({ product }) => ({ product, verdict: 'unsure', reason: null })),
      cost: 0,
    }),
  );
export const decide = (t: Set, ms: number, sell: boolean) =>
  t.after(ms, async () => t.core.decideCheck(await t.productId(), sell, by()));
export const heldNow = async (t: Set) => (await t.core.viewSales(t.developer.developerId)).held;

export const rename = (t: Set) =>
  t.core.putCatalog(t.developer, t.game.id, {
    items: { stage2: { name: 'ステージ2' } },
    products: { stage2: { name: '夜のステージ', price: 300, grants: { stage2: 1 } } },
  });
/** なくても画面の変わらないファイルも、買った人に渡すゲーム。 */
export const both = pageOf('locked').replace(
  ': null;',
  `: null;
  if (paid) await gameShop.open('data/map.json.lock').catch(() => null);`,
);

/** 買った人がいて、2つのファイルのうち地図がなくなり、止まったところ。 */
export const withoutMap = async () => {
  const t = await setup('locked', { html: both });
  const map = t.at('data/map.json.lock');
  t.files.set(map, await t.make('{}'));
  await t.core.repeatCheck(await t.productId(), by());
  await t.core.runChecks();
  await t.buyAt(HOUR);
  t.files.delete(map);
  await untilStopped(t);
  return { t, map };
};

/** 確かめている間に、運営が売らないと決める。確かめた結果は「動く」。 */
export const refuseMeanwhile = async (t: Set) => {
  const productId = await t.productId();
  await t.db.update(schema.productChecks).set({ reviewSince: new Date(), reviewCause: 'x' });
  t.judged.mockImplementationOnce(async (_, seen) => {
    await t.core.decideCheck(productId, false, by());
    return {
      answer: seen.map(({ product }) => ({ product, verdict: 'works' as const, reason: null })),
      cost: 0,
    };
  });
  await recheck(t, DAY + HOUR);
};

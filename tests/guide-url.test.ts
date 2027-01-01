/** 開発者が AI に渡す、説明の URL。知っている人だけが、いまの説明を読める。 */
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { createApp } from '@game-api/api';
import type { CatalogInput, GameGuideView } from '@game-api/contracts';
import { schema } from '@game-api/db';
import { newGuideToken } from '../packages/core/src/ids.ts';
import { by, SERVICE_URL, useHarness } from './support/harness.ts';

const h = await useHarness();
const asleep = { now: false, asked: 0 };
const app = createApp({
  ...{ core: h.core, serviceOrigin: SERVICE_URL, countryOf: () => 'JP' },
  auth: { authenticate: (request) => request.headers.get('x-user') },
  isAwake: () => {
    asleep.asked += 1;
    return Promise.resolve(!asleep.now);
  },
});
const pathOf = (url: string) => url.replace(SERVICE_URL, '');
const open = async (url: string) => (await app.request(pathOf(url))).text();
const { guideAddresses } = schema;

async function start(input?: CatalogInput) {
  const { developer, game } = await h.newGame(input);
  const owner = await h.db.query.developers.findFirst({
    where: eq(schema.developers.id, developer.developerId),
  });
  const headers = { origin: SERVICE_URL, 'x-user': owner?.userId ?? '' };
  const path = `/app/developer/games/${game.id}/guide`;
  const view = async () => (await app.request(path, { headers })).json() as Promise<GameGuideView>;
  const renew = () => app.request(`${path}/renewal`, { method: 'POST', headers });
  return { developer, game, path, view, renew };
}

test('TC-185-01: URL を開くと、いまの商品の入った説明が文章で出る。控えるのは60秒までで、検索には載らない', async () => {
  const t = await start();
  const { url, text } = await t.view();
  expect(url).toMatch(/^https:\/\/pay\.test\/ai\/[0-9A-Za-z]{22}\.txt$/);
  expect(url).not.toContain(t.game.id.slice(0, 8));
  // 何度見ても同じ URL で、同時に開いても1つだけできる。
  const again = await Promise.all([t.view(), t.view()]);
  expect(new Set([url, ...again.map((one) => one.url)]).size).toBe(1);

  const response = await app.request(pathOf(url));
  expect(response.status).toBe(200);
  expect(Object.fromEntries(response.headers)).toMatchObject({
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'public, max-age=60, stale-if-error=0',
    'x-robots-tag': 'noindex',
    'x-content-type-options': 'nosniff',
  });
  const guide = await response.text();
  expect(guide).toContain(`data-game="${t.game.id}"`);
  expect(guide).toContain('stage2');
  expect(text.en).toContain('stage2');

  await h.core.stopProduct(t.developer, t.game.id, 'stage2');
  expect(await open(url)).not.toContain('stage2');
});

test('TC-185-02: 同時に初めて開いても、使える URL は1つだけできる', async () => {
  const t = await start();
  const views = await Promise.all(Array.from({ length: 8 }, () => t.view()));
  expect(new Set(views.map(({ url }) => url)).size).toBe(1);
  const rows = await h.db.select().from(guideAddresses).where(eq(guideAddresses.gameId, t.game.id));
  expect(rows.map(({ kind }) => kind).sort()).toEqual(['confirm', 'guide', 'trial']);
});

test('TC-185-03: 作り直すと、前の URL では説明が出なくなり、記録が残る。作り直せるのは1日10回まで', async () => {
  const t = await start();
  const before = await t.view();
  const renewed = (await (await t.renew()).json()) as GameGuideView;
  expect(renewed.url).not.toBe(before.url);
  expect(await open(renewed.url)).toContain(`data-game="${t.game.id}"`);
  expect((await t.view()).url).toBe(renewed.url);
  const old = await app.request(pathOf(before.url));
  expect(old.status).toBe(200);
  expect(await old.text()).toBe(
    'この説明は使えなくなりました。管理画面を開き直して、もう一度コピーしてください。\n',
  );
  const logs = await h.core.listAuditLogs(t.developer.developerId, t.game.id);
  expect(logs[0]).toMatchObject({
    action: 'game.guide_renewed',
    actor: `developer:${t.developer.developerId}`,
  });
  // 記録は、鍵を持つ人や運営も見るので、URL は残さない。
  expect(JSON.stringify(logs)).not.toContain(renewed.url.slice(-26, -4));

  const rest = await Promise.all(Array.from({ length: 9 }, async () => t.renew()));
  expect(rest.map(({ status }) => status)).toEqual(Array(9).fill(200));
  const last = await t.view();
  expect((await t.renew()).status).toBe(429);
  expect((await t.view()).url).toBe(last.url);
});

test('TC-185-04: ほかの人のゲームの URL は、見ることも作り直すこともできない', async () => {
  const [mine, other] = [await start(), await start()];
  const { url } = await other.view();
  const { developerId } = mine.developer;
  await expect(h.core.viewGuide(developerId, other.game.id)).rejects.toMatchObject({
    code: 'not_found',
  });
  await expect(h.core.renewGuide(mine.developer, other.game.id)).rejects.toMatchObject({
    code: 'not_found',
  });
  expect((await app.request(other.path)).status).toBe(401);
  const outside = { method: 'POST', headers: { origin: 'https://other.example' } };
  expect((await app.request(`${other.path}/renewal`, outside)).status).toBe(403);
  expect((await other.view()).url).toBe(url);
});

test('TC-185-05: 販売を止めたゲームと、販売をやめた開発者の URL では、説明を出さない。再開すると、同じ URL でまた読める', async () => {
  const t = await start();
  const { url, text } = await t.view();
  const stopped =
    'このゲームは、いま販売が止まっています。管理画面を開いて、止まっているわけを見てください。\n';
  const ways: [() => Promise<unknown>, () => Promise<unknown>][] = [
    [
      () => h.core.stopSales(t.game.id, by('確かめる')),
      () => h.core.resumeSales(t.game.id, by('確かめた')),
    ],
    [
      () => h.core.setGameStatus(t.game.id, 'suspended', by('確かめる')),
      () => h.core.setGameStatus(t.game.id, 'active', by('確かめた')),
    ],
    [() => h.core.setClosed(t.developer, true), () => h.core.setClosed(t.developer, false)],
  ];
  for (const [stop, resume] of ways) {
    await stop();
    expect(await open(url)).toBe(stopped);
    // 本人は、管理画面ではいつでも読める。
    expect((await t.view()).text).toEqual(text);
    await resume();
    expect(await open(url)).toContain(`data-game="${t.game.id}"`);
  }
});

test('TC-185-06: こちらで作っていない URL は、データベースを起こさずに断る', async () => {
  const t = await start();
  const { url } = await t.view();
  const token = url.slice(-26, -4);
  const flipped = token.replace(/.$/, (last) => (last === '0' ? '1' : '0'));
  // 1つでも違う値で作った印は、こちらのものではない。
  const forged = newGuideToken({ itemSecret: randomBytes(16).toString('hex') });
  asleep.now = true;
  asleep.asked = 0;
  const wrong = [flipped, forged, 'z'.repeat(22), token.slice(1), `${token}0`, t.game.id];
  for (const each of wrong) {
    const response = await app.request(`/ai/${each}.txt`);
    expect(response.status, each).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
  }
  const spelled = `%${token.charCodeAt(0).toString(16)}${token.slice(1)}`;
  for (const path of [`/ai/${token}`, `/ai/${spelled}.txt`, `/ai/${token}%2etxt`])
    expect((await app.request(path)).status, path).toBe(404);
  expect(asleep.asked).toBe(0);
  // 作ったものなら、起きるまで待ってもらう。
  expect((await app.request(pathOf(url))).status).toBe(503);
  asleep.now = false;
  // 正しい印でも、残っていないものは出さない。
  const unknown = newGuideToken({ itemSecret: 'item-secret' });
  expect((await app.request(`/ai/${unknown}.txt`)).status).toBe(404);
});

test('TC-185-09: 印を作る値を控えごと失くしたあとは、管理画面を開くと新しい URL になる', async () => {
  const t = await start();
  const lost = newGuideToken({ itemSecret: '失くした値' });
  await h.db.insert(guideAddresses).values({ token: lost, gameId: t.game.id });
  expect((await app.request(`/ai/${lost}.txt`)).status).toBe(404);
  const { url } = await t.view();
  expect(url).not.toContain(lost);
  expect(await open(url)).toContain(`data-game="${t.game.id}"`);
  expect((await t.view()).url).toBe(url);
});

test('TC-185-07: URL に入れる文字は、毎回違う22文字の英数字になり、どれも自分で作ったものと分かる', () => {
  const tokens = Array.from({ length: 500 }, () => newGuideToken({ itemSecret: 'item-secret' }));
  expect(new Set(tokens).size).toBe(500);
  expect(tokens.filter((token) => !/^[0-9A-Za-z]{22}$/.test(token))).toEqual([]);
  expect(tokens.filter((token) => !h.core.isGuideToken(token))).toEqual([]);
});

test('TC-185-08: 見本のゲームの説明は、途中で切れずに読める24KBまでに収まる', async () => {
  const sample = new URL('../examples/gacha-game/catalog.json', import.meta.url);
  const t = await start(JSON.parse(await readFile(sample, 'utf8')) as CatalogInput);
  const { text } = await t.view();
  for (const guide of [text.ja, text.en])
    expect(Buffer.byteLength(guide)).toBeLessThanOrEqual(24 * 1024);
});

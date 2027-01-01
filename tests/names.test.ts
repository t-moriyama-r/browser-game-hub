/** ゲーム、商品、景品の名前の決まり。名前は、買う人の画面と、AI に渡す説明に載る。 */
import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { cleanName, createGameInputSchema, itemInputSchema } from '@game-api/contracts';
import { problemOf } from '../packages/core/src/names.ts';
import { sdkBundle } from './support/browser.ts';
import { catalog, createHarness } from './support/harness.ts';

test.each([
  ['example.com', 'example・com'],
  ['ｅｘａｍｐｌｅ．ｃｏｍ', 'ｅｘａｍｐｌｅ・ｃｏｍ'],
  ['日本.jp', '日本・jp'],
  ['キャンペーンはexample.comへ', 'キャンペーンはexample・comへ'],
  ['遊び場 play.example', '遊び場 play・example'],
  ['Mr.Cat', 'Mr・Cat'],
  ['-example.com', '-example・com'],
  ['example.com-公式', 'example・com-公式'],
  ['🍄.com', '🍄・com'],
  ['みんな。元気 example.com', 'みんな。元気 example・com'],
  ['192.0.2.1', '192・0・2・1'],
  ['https://a', null],
  ['www.きのこ', 'www・きのこ'],
  ['https://example.com', null],
])('TC-237-01: サイトのアドレスの形をした名前「%s」は断り、直し方は %s', (name, suggestion) => {
  expect(problemOf(name)).toEqual({ name, suggestion });
});

test.each([
  ...['Mr. Cat', 'Dr.Stone', 'Lv.5の剣', 'Ver.2.0', '1.2.3', '3.5倍の薬', 'F.C.東京', 'No.1'],
  ...['v1.2.3.4', 'Mr.Cat2', 'St.co-op', 'A.I.の剣'],
  ...['伝説の剣！？☆', '剣...盾', 'みんな。元気', 'A/Bの箱', '「赤」と`青`', '🍄'],
])('TC-237-02: ふつうの名前「%s」は断らない', (name) => {
  expect(problemOf(name)).toBeNull();
});

test('TC-237-03: 改行と目に見えない文字は、登録するときに除く', () => {
  expect(cleanName(' 赤い\r\n剣\u200b\u202e\u0007 ')).toBe('赤い 剣');
  expect(createGameInputSchema.parse({ name: 'きの\u200bこ\nの森' }).name).toBe('きのこ の森');
  expect(createGameInputSchema.safeParse({ name: '\u200b\n' }).success).toBe(false);
});

test('TC-237-07: つないだ絵文字は、そのまま残す', () => {
  for (const name of ['👨‍🍳の料理', '🏳️‍🌈', '❤️の薬', '1️⃣番の剣', '👍🏽'])
    expect(cleanName(name)).toBe(name);
  expect(cleanName('剣\u200d\ufe0f盾\u2800')).toBe('剣盾');
});

test('TC-237-04: 名前も、性能の名前も、40文字まで', () => {
  const ok = (length: number) =>
    createGameInputSchema.safeParse({ name: 'あ'.repeat(length) }).success;
  expect([ok(40), ok(41)]).toEqual([true, false]);
  const own = (length: number) =>
    itemInputSchema.safeParse({ name: '剣', data: { ['a'.repeat(length)]: 1 } });
  expect(own(40).success).toBe(true);
  expect(own(41).error?.message).toContain('性能の名前は40文字まで');
});

test('TC-237-05: ゲーム、商品、景品のどの名前でも断り、使える名前を返す', async () => {
  const h = await createHarness();
  const { developer, game } = await h.newGame();
  const details = [{ name: 'Mr.Cat', suggestion: 'Mr・Cat' }];
  const refused = { code: 'invalid_request', details };
  const { stage2 } = catalog.products;
  await expect(h.core.createGame(developer, { name: 'Mr.Cat' })).rejects.toMatchObject(refused);
  await expect(
    h.core.putCatalog(developer, game.id, {
      ...catalog,
      products: { ...catalog.products, stage2: { ...stage2, name: 'Mr.Cat' } },
    }),
  ).rejects.toMatchObject(refused);
  await expect(
    h.core.putProduct(developer, game.id, `p-${randomUUID().slice(0, 8)}`, {
      items: { cat: { name: 'Mr.Cat' } },
      product: { name: '猫のガチャ', prices: { 1: 100 }, odds: { cat: 100 } },
    }),
  ).rejects.toMatchObject(refused);
  const many = Object.fromEntries(
    ['a.com', 'b.com', 'c.com', 'd.com', 'e.com'].map((name, i) => [`x${i}`, { name }]),
  );
  await expect(
    h.core.putCatalog(developer, game.id, { ...catalog, items: { ...catalog.items, ...many } }),
  ).rejects.toThrow('「c・com」なら使えます。ほかにも2件の名前が使えません');
  const names = (await h.core.listProducts(game.id)).map(({ name }) => name);
  expect(names).not.toContain('Mr.Cat');
  await h.close();
});

test('TC-240-12: 遊ぶ人のページに読み込まれる SDK に、古い iPhone では読み込むだけで止まる書き方がない', () => {
  expect(sdkBundle.length).toBeGreaterThan(10_000);
  expect(sdkBundle.match(/\(\?<[=!]/g)).toBeNull();
});

test('TC-240-15: 絵文字をつなぐ見えない文字は、絵文字の間にあるときだけ残す', () => {
  expect(cleanName('👨\u200dあ')).toBe('👨あ');
  expect(cleanName('1\ufe0fあ')).toBe('1あ');
  expect(cleanName('👨\u200d🍳と1\ufe0f\u20e3')).toBe('👨\u200d🍳と1\ufe0f\u20e3');
});

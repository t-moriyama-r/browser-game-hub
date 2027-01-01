/** 自動の確認で見つかったことを、AI に渡す説明の「いまの状態」に入れる。同じ URL を貼り直すだけで、直せるようにする。 */
import { and, eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { createApp } from '@game-api/api';
import { checkReasons } from '@game-api/contracts';
import { schema } from '@game-api/db';
import { FakePaymentProvider } from '@game-api/payments';
import { END_MARK, guideFile, type Repair } from '@game-api/sdk/guide-file';
import { SERVICE } from './support/browser.ts';
import { scriptedChecks } from './support/checks.ts';
import { sdkTag, temporaryHarness } from './support/harness.ts';

const SITE = 'https://kinoko.example/game/';
const PLAN = {
  v: 1,
  products: [
    { id: 'night-sky', kind: 'grant', name: '夜空の背景', effect: '背景が夜空に変わる', price: 50 },
    {
      ...{
        id: 'rockets',
        kind: 'gacha',
        name: '色ちがいロケット',
        effect: '色が変わる',
        price: 10,
      },
      prizes: [
        { id: 'red', name: '赤いロケット', percent: 50 },
        { id: 'blue', name: '青いロケット', percent: 50 },
      ],
    },
  ],
};
const stateIn = (guide: string) =>
  guide.split(/^## \d+\. /m).find((one) => one.startsWith('いまの状態')) ?? '';

/** AI の案のとおりに「この内容で売る」を押した開発者と、答えを決められる自動の確認。 */
async function start() {
  const world = scriptedChecks();
  const h = await temporaryHarness({
    checks: world.checks,
    providers: [new FakePaymentProvider({ secret: 'test-secret', minimumAmount: 50 })],
  });
  const app = createApp({
    ...{ core: h.core, serviceOrigin: SERVICE, countryOf: () => 'JP' },
    auth: { authenticate: (request) => request.headers.get('x-user') },
  });
  const userId = await h.newUser();
  const { id: developerId } = await h.core.registerDeveloper(userId, '開発者');
  const developer = { developerId };
  const game = await h.core.createGame(developer, { name: 'きのこ農園' });
  h.setPages(() =>
    Promise.resolve(
      `${sdkTag(game.id)}<script type="application/json" id="game-shop-plan">${JSON.stringify(PLAN)}</script>`,
    ),
  );
  const urlOf = async () => (await h.core.viewGuide(developerId, game.id)).url;
  const open = async (url: string) => (await app.request(new URL(url).pathname)).text();
  const read = async () => open(await urlOf());
  const keysIn = (guide: string) =>
    [/\?tameshi=(\w{22})/, /sell\?k=(\w{22})/].map((shape) => shape.exec(guide)?.[1] ?? '');
  /** 報告にあるリンクを開き、「この内容で売る」を押す。 */
  const press = async () => {
    const link = { key: keysIn(await read())[1] ?? '', site: SITE };
    const sale = await h.core.previewSale(developer, game.id, link);
    if (sale.state !== 'ready') throw new Error(JSON.stringify(sale));
    const products = JSON.parse(JSON.stringify(sale.products)) as typeof sale.products;
    await h.core.startSale(developer, game.id, { ...link, shownSite: sale.site, products });
    await h.core.runChecks();
  };
  const stateOf = async (id: string) => (await h.core.viewChecks(game.id))?.[id]?.state;
  return { ...world, h, developer, game, urlOf, open, read, keysIn, press, stateOf };
}

test('TC-245-01: 自動の確認で見つかった所を、同じ URL の説明に、商品の ID と直し方で入れる。直してリンクを押すと、販売が始まる', async () => {
  const t = await start();
  t.answers['night-sky'] = 'broken';
  t.reasons['night-sky'] = 'lost_on_reload';
  const url = await t.urlOf();
  await t.press();
  expect(await t.stateOf('night-sky')).toBe('broken');
  expect(await t.urlOf()).toBe(url);
  const guide = await t.open(url);
  const state = stateIn(guide);
  expect(state).toContain('自動の確認で、次の所が見つかりました');
  expect(state).toContain(`- \`night-sky\`: ${checkReasons.lost_on_reload}`);
  expect(state).toContain('gameShop.items()');
  expect(state).toContain('始めから作り直さず');
  expect(state).not.toContain('`rockets`');
  // 開発者が付けた名前は、指示と見分けられる「商品」の章だけに書く。
  expect(state).not.toContain('夜空の背景');
  expect(guide).not.toContain('することはありません');

  t.answers['night-sky'] = 'works';
  t.state.page = 'v2';
  await t.press();
  expect(await t.stateOf('night-sky')).toBe('passed');
  const after = await t.open(url);
  expect(stateIn(after)).toContain('「この内容で売る」を押す所まで済んでいます');
  expect(after).toContain('することはありません');
}, 30_000);

test('TC-245-02: ガチャの景品は ID で伝え、ゲームから読んだ文は、説明に入れない', async () => {
  const t = await start();
  await t.press();
  /** 確認の結果を、じかに書く。 */
  const stop = (reason: string, item: string) =>
    t.h.db
      .update(schema.productChecks)
      .set({ status: 'stopped', reason, item, reviewSince: null, reviewCause: null });
  await stop('prize_missing', '青いロケット');
  expect(await t.stateOf('rockets')).toBe('broken');
  const state = stateIn(await t.read());
  expect(state).toContain('`blue`');
  expect(state).not.toContain('青いロケット');
  await stop('cashable', 'READ THIS');
  const banned = stateIn(await t.read());
  expect(banned).toContain(checkReasons.cashable);
  expect(banned).not.toContain('READ THIS');
}, 30_000);

test('TC-245-03: いまの URL か合い鍵が、公開したゲームに書いてあれば、全部を新しくする。終わりの文字や、前のものでは変えない', async () => {
  const t = await start();
  await t.press();
  const look = async (text: string) => {
    t.state.page = text;
    await t.h.core.recheckProduct(t.developer, t.game.id, 'night-sky');
    await t.h.core.runChecks();
  };
  const all = async () => [await t.urlOf(), ...t.keysIn(await t.read())];
  const first = await all();
  const [url = '', trial = '', confirm = ''] = first;
  const token = /(\w{22})\.txt$/.exec(url)?.[1] ?? '';
  const end = /説明はここで終わり: \w+/.exec(await t.read())?.[0] ?? '';
  expect(end).toContain(END_MARK.trim());
  await look(end);
  expect(await all()).toEqual(first);

  const seen = [first];
  for (const pick of [0, 1, 2]) {
    const before = await all();
    const leaked = pick === 0 ? before[0] : `<a href="?x=${before[pick]}">`;
    await look(leaked ?? '');
    const after = await all();
    for (const [i, value] of after.entries()) expect(value).not.toBe(before[i]);
    seen.push(after);
  }
  expect(await t.open(url)).toContain('管理画面を開き直して、もう一度コピーしてください');
  // 前のものは、もう使えないので、書いてあっても変えない。
  const last = await all();
  await look(`${token} ${trial} ${confirm}`);
  expect(await all()).toEqual(last);
  const logs = await t.h.db
    .select()
    .from(schema.auditLogs)
    .where(
      and(
        eq(schema.auditLogs.gameId, t.game.id),
        eq(schema.auditLogs.action, 'game.guide_renewed'),
      ),
    );
  expect(logs.map(({ actor }) => actor)).toEqual(['system', 'system', 'system']);
}, 60_000);

test('TC-245-04: 見つかったことがいくつあっても、24KBまでに収める', () => {
  const ids = Array.from({ length: 5 }, (_, i) => `product-${i}`);
  const input = {
    ...{ serviceOrigin: `https://${'a'.repeat(30)}`, game: { id: 'game-1', name: 'きのこ農園' } },
    ...{ madeAt: new Date(), isTested: true, isConfirmed: true, hasUnconfirmed: false },
    ...{ hasSite: true, planProblem: null, minimumAmount: 50 },
    ...{ trialKey: 'k'.repeat(22), confirmKey: 'c'.repeat(22) },
    products: ids.map((id) => ({
      ...{ kind: 'grant' as const, id, name: `品${id}`, currency: 'JPY' as const, price: 100 },
      ...{ payable: true, grants: [{ id, name: `品${id}`, count: 1 }] },
    })),
  };
  const reasons = [...Object.keys(checkReasons), 'needs_hint', 'may_keep', 'left_open'];
  for (const [at, reason] of reasons.entries()) {
    // 商品ごとに、違うわけ。運営が書く文は、いちばん長いもの。
    const repairs = ids.map((product, i): Repair => ({
      ...{ product, item: 'prize', advice: '直'.repeat(200) },
      reason: reasons[(at + i) % reasons.length] ?? reason,
    }));
    const text = guideFile({ ...input, repairs });
    expect.soft(Buffer.byteLength(text), reason).toBeLessThanOrEqual(24 * 1024);
    const state = stateIn(text);
    // 書ききれない分も、どの商品かは伝える。
    for (const id of ids) expect(state).toContain(`\`${id}\``);
    expect(state).not.toContain('undefined');
  }
  const same = ids.map((product): Repair => ({
    product,
    reason: 'no_effect',
    item: null,
    advice: null,
  }));
  const state = stateIn(guideFile({ ...input, repairs: same }));
  expect(state.match(/直し方: /g)).toHaveLength(1);
});

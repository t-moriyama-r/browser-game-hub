/** 商品が1つもないゲームに渡す説明。AI が売るものを決め、開発者は、報告にあるリンクを押して売り始める。 */
import { eq } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import { createApp } from '@game-api/api';
import { PLAN_PROBLEMS, readPlan } from '@game-api/contracts';
import { schema } from '@game-api/db';
import { FakePaymentProvider } from '@game-api/payments';
import { guideFile } from '@game-api/sdk/guide-file';
import { SERVICE, openPage } from './support/browser.ts';
import { sdkTag, useHarness } from './support/harness.ts';

const SITE = 'https://kinoko.example/game/';
const h = await useHarness({
  providers: [new FakePaymentProvider({ secret: 'test-secret', minimumAmount: 50 })],
});
const app = createApp({
  ...{ core: h.core, serviceOrigin: SERVICE, countryOf: () => 'JP' },
  auth: { authenticate: (request) => request.headers.get('x-user') },
});
const titlesIn = (guide: string) =>
  [...guide.matchAll(/^## \d+\. (.*)$/gm)].map(([, title]) => title);
const chapterOf = (guide: string, title: string) =>
  guide.split(/^## \d+\. /m).find((one) => one.startsWith(title)) ?? '';
const blocks = (guide: string, language: string) =>
  [...guide.matchAll(new RegExp('```' + language + '\\n([\\s\\S]*?)```', 'g'))].map(
    ([, code = '']) => code,
  );

/** ゲームの名前だけを登録した開発者。 */
async function start() {
  const userId = await h.newUser();
  const { id: developerId } = await h.core.registerDeveloper(userId, '開発者');
  const developer = { developerId };
  const game = await h.core.createGame(developer, { name: 'きのこ農園' });
  const view = await h.core.viewGuide(developerId, game.id);
  const read = async () => (await app.request(new URL(view.url).pathname)).text();
  /** 報告の見本にあるリンクに、公開したアドレスを入れて開いたとき。 */
  const linkIn = (guide: string) => {
    const [, hash = ''] = /\/console#\/(\S+?)\(公開したアドレス\)/.exec(guide) ?? [];
    const [path = '', query = ''] = hash.split('?');
    expect(path).toBe(`${game.id}/sell`);
    const sent = new URLSearchParams(`${query}${encodeURIComponent(SITE)}`);
    return { key: sent.get('k'), site: sent.get('site') };
  };
  const publish = (body: string) =>
    h.setPages((url) =>
      url === SITE ? Promise.resolve(body) : Promise.reject(new Error('not found')),
    );
  const preview = async () => h.core.previewSale(developer, game.id, linkIn(await read()));
  return { developer, game, view, read, linkIn, publish, preview };
}

test('TC-242-01: 説明にある見本のとおりに書いたゲームは、お試しで買え、報告のリンクから売り始められる', async () => {
  const t = await start();
  const guide = await t.read();
  expect(titlesIn(guide)).toEqual([
    ...['いまの状態', '売るものを決める', '読み込む', '売る内容を書く', '呼び出す'],
    ...['安全のための決まり', 'つまずきやすい所', '自分で決めて進む', 'うまくいかないとき'],
    ...['お試しで確かめる', '終わる前の点検', '報告の形'],
  ]);
  for (const [, name] of guide.matchAll(/「([^」]+)」の章/g))
    expect(titlesIn(guide)).toContain(name);

  const [tag = '', plan = ''] = blocks(guide, 'html');
  const [code = ''] = blocks(guide, 'js');
  // ガチャは、違う所だけが書いてある。書いてあるとおりに、行を替えて足す。
  const [, swap = ''] = /次に替える。.*\n([\s\S]+)$/.exec(code) ?? [];
  const button = code.slice(
    code.indexOf('// 買い切りを買うボタン'),
    code.indexOf('// ガチャを引く'),
  );
  const draw = button
    .replaceAll('night-sky', 'rocket-colors')
    .replace(/.*gameShop\.buy\(.*/, swap.replaceAll(/^\/\/ {3}/gm, ''));
  expect(draw).toContain('gameShop.gacha(');
  const js = `${code}\n${draw}`
    .replaceAll(/\/\* 引いたアイテムを.*?\*\//g, '(window.drawn ??= []).push(id);')
    .replace(/\/\/ id のアイテムを.*/, '(window.owned ??= {})[id] = count;');
  const html = `<button id="buy-night-sky"></button><button id="buy-rocket-colors"></button><button id="restore"></button>${tag}${plan}<script>${js}</script>`;
  const [, trial = ''] = /\?tameshi=(\w{22})/.exec(guide) ?? [];
  const page = await openPage({
    ...{ app, html, user: { id: null } },
    url: `http://localhost:5173/?tameshi=${trial}`,
    screen: () => Promise.reject(new Error('the real screen opened')),
  });
  await vi.waitFor(() => expect(page.sdk.trial).toBeDefined());
  const seen = page.window as unknown as { owned?: object; drawn?: string[] };
  page.sdk.trial?.next('buy');
  page.document.querySelector<HTMLButtonElement>('#buy-night-sky')?.click();
  await vi.waitFor(() => expect(seen.owned).toMatchObject({ 'night-sky': 1 }));
  page.sdk.trial?.next('buy');
  page.document.querySelector<HTMLButtonElement>('#buy-rocket-colors')?.click();
  await vi.waitFor(() => expect(seen.drawn).toHaveLength(5));
  expect(page.errors).toEqual([]);

  t.publish(`<!doctype html>${tag}${plan}`);
  const sale = await t.preview();
  if (sale.state !== 'ready') throw new Error(JSON.stringify(sale));
  // 説明どおりの値段なら、本人が入れ直さなくても売れる。
  expect(sale.products).toMatchObject([
    { id: 'night-sky', price: 50 },
    { id: 'rocket-colors', price: 10 },
  ]);
  const link = t.linkIn(guide);
  await h.core.startSale(t.developer, t.game.id, {
    ...{
      ...link,
      shownSite: sale.site,
      products: JSON.parse(JSON.stringify(sale.products)) as typeof sale.products,
    },
  });

  // 売り始めたあとは、売るものを決める章がなくなり、リンクの合い鍵も新しくなる。
  const after = await t.read();
  expect(titlesIn(after)).not.toContain('売るものを決める');
  expect(chapterOf(after, 'いまの状態')).toContain('「この内容で売る」を押す所まで済んでいます');
  expect(chapterOf(after, '報告の形')).toContain('することはありません');
  expect(t.linkIn(after).key).not.toBe(link.key);
}, 30_000);

test('TC-242-02: 確認の画面で見つかった直す所を、次に読む説明の初めに入れる。直したら消える', async () => {
  const t = await start();
  const stateOf = async () => chapterOf(await t.read(), 'いまの状態');
  expect(await stateOf()).toContain('売るものも、まだ決まっていません');

  h.setPages(() => Promise.reject(new Error('not found')));
  await t.preview();
  expect(await stateOf()).toContain(PLAN_PROBLEMS.no_page.ja);
  const plan = (product: object) => {
    const text = JSON.stringify({ v: 1, products: [product] });
    t.publish(
      `${sdkTag(t.game.id)}<script type="application/json" id="game-shop-plan">${text}</script>`,
    );
  };
  const night = { id: 'night', kind: 'grant', name: '夜', price: 50, effect: '夜になる' };
  plan({ ...night, effect: '' });
  await t.preview();
  expect(await stateOf()).toContain(`\`night\`: ${PLAN_PROBLEMS.bad_product.ja}`);
  plan(night);
  await t.preview();
  expect(await stateOf()).not.toContain('次の所が見つかりました');

  // アドレスが分からないときだけは、1つだけ聞いてよい。
  await h.core.previewSale(t.developer, t.game.id, { ...t.linkIn(await t.read()), site: null });
  expect(await stateOf()).toContain('ゲームを公開しているページのアドレスを、ここに貼ってください');
  // 販売を止めた商品だけなら、AI には直せない。
  await h.db
    .update(schema.games)
    .set({ planProblem: { code: 'stopped' } })
    .where(eq(schema.games.id, t.game.id));
  expect(await stateOf()).toContain('ゲームは変えずに、上の文を頼んだ人に伝えて');
});

const made = (more: Partial<Parameters<typeof guideFile>[0]> = {}) =>
  guideFile({
    ...{ serviceOrigin: 'https://hub.example.com', products: [], madeAt: new Date() },
    ...{ game: { id: 'g'.repeat(36), name: '名'.repeat(40) } },
    ...{ isTested: false, isConfirmed: false, planProblem: null, minimumAmount: 50 },
    ...{ trialKey: 'k'.repeat(22), confirmKey: 'c'.repeat(22), ...more },
  });

test('TC-242-03: 値段は、1回の支払いの最低額から決まる。決済会社を替えても、説明と食い違わない', () => {
  const at = (minimumAmount: number) => chapterOf(made({ minimumAmount }), '売るものを決める');
  expect(at(50)).toContain('見た目を変えるものなら50円、新しく遊べるものなら100円');
  expect(at(50)).toContain('1回10円。引く回数は、5回50円、10回100円、30回300円');
  expect(at(200)).toContain('見た目を変えるものなら200円、新しく遊べるものなら200円');
  expect(at(200)).toContain('1回40円');
});

test('TC-242-04: 24KBまでに収まり、URL を開けない AI には同じ文を丸ごと渡せる。合い鍵をゲームに残させない', async () => {
  const t = await start();
  const guide = await t.read();
  expect(Buffer.byteLength(guide)).toBeLessThanOrEqual(24 * 1024);
  for (const code of Object.keys(PLAN_PROBLEMS) as (keyof typeof PLAN_PROBLEMS)[]) {
    const text = made({ planProblem: { code, id: 'i'.repeat(64) } });
    expect(Buffer.byteLength(text), code).toBeLessThanOrEqual(24 * 1024);
    for (const [, name] of text.matchAll(/「([^」]+)」の章/g))
      expect(titlesIn(text)).toContain(name);
  }
  // 書いてあるものを直すだけのときは、新しく決めさせない。
  const broken = made({ planProblem: { code: 'bad_odds', id: 'skins' } });
  expect(titlesIn(broken)).not.toContain('売るものを決める');
  const body = (text: string) => text.replace(/^- 作った日時.*$/m, '');
  expect(body(t.view.text.ja)).toBe(body(guide));
  expect(readPlan(/"game-shop-plan">\n(.*)\n/.exec(guide)?.[1] ?? '')).toHaveProperty('products');
  const checklist = chapterOf(guide, '終わる前の点検');
  expect(checklist).toContain('「tameshi」と「sell?k=」の文字で探した');
  expect(checklist).toContain('前から無料でできたことに、鍵をかけていない');
  expect(chapterOf(guide, '報告の形')).toContain('推測で書かず');
});

/** 商品が1つもないゲームに渡す説明。AI が売るものを決め、開発者は、報告にあるリンクを押して売り始める。 */
import { eq } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import { createApp } from '@game-api/api';
import { PLAN_PROBLEMS, readPlan, type ProductView } from '@game-api/contracts';
import { schema } from '@game-api/db';
import { FakePaymentProvider } from '@game-api/payments';
import { guideFile } from '@game-api/sdk/guide-file';
import { SERVICE, openPage } from './support/browser.ts';
import { sdkTag, temporaryHarness, useHarness } from './support/harness.ts';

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
  // 足りないのはアドレスだけ。付けたものを作り直させず、もらったあとのことまで書く。
  expect(await stateOf()).toContain('ゲームは変えません');
  expect(await stateOf()).toContain('もらったアドレス');
  expect(await stateOf()).not.toContain('もう一度して');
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
    ...{
      isTested: false,
      isConfirmed: false,
      hasUnconfirmed: false,
      hasSite: false,
      planProblem: null,
      repairs: [],
      isWaiting: false,
      minimumAmount: 50,
    },
    ...{ trialKey: 'k'.repeat(22), confirmKey: 'c'.repeat(22), ...more },
  });

test('TC-242-05: 直す所は、管理画面で商品を変えたら消える。もう当てはまらないことを伝えない', async () => {
  const t = await start();
  const problem = async (code: string) => {
    await h.db
      .update(schema.games)
      .set({ planProblem: { code } })
      .where(eq(schema.games.id, t.game.id));
    expect(chapterOf(await t.read(), 'いまの状態')).toContain('次の所が見つかりました');
  };
  const state = async () => chapterOf(await t.read(), 'いまの状態');
  await problem('no_plan');
  await h.core.putProduct(t.developer, t.game.id, 'hat', { product: { name: '帽子', price: 100 } });
  expect(await state()).toContain('次の章から順に進めてください');
  await h.core.stopProduct(t.developer, t.game.id, 'hat');
  await problem('stopped');
  await h.core.resumeProduct(t.developer, t.game.id, 'hat');
  expect(await state()).not.toContain('あなたには直せません');
  // 公開したページの側の直す所は、商品を変えても残る。
  await problem('no_tag');
  await h.core.stopProduct(t.developer, t.game.id, 'hat');
  expect(await state()).toContain(PLAN_PROBLEMS.no_tag.ja);
  // このゲームの行があるページを登録したら、消える。
  t.publish('');
  await h.core.putSites(t.developer, t.game.id, { sites: [SITE] });
  expect(await state()).toContain('『ゲームのサイト』が公開した場所と違えば替えて');
  t.publish(sdkTag(t.game.id));
  await h.core.putSites(t.developer, t.game.id, { sites: [SITE] });
  expect(await state()).not.toContain('次の所が見つかりました');
});

test('TC-242-09: ページを読む間に商品が変わったら、そのとき見つけた直す所は残さない', async () => {
  const t = await start();
  const link = t.linkIn(await t.read());
  h.setPages(async () => {
    const product = { name: '帽子', price: 100 };
    await h.core.putProduct(t.developer, t.game.id, 'hat', { product });
    return sdkTag(t.game.id);
  });
  expect(await h.core.previewSale(t.developer, t.game.id, link)).toMatchObject({
    problem: { code: 'no_plan' },
  });
  expect(chapterOf(await t.read(), 'いまの状態')).not.toContain('次の所が見つかりました');
});

test('TC-242-10: 売り始めたあとに足した商品は、画面で確かめてもらうまで、済んだことにしない', async () => {
  const t = await start();
  const done = async () => (await t.read()).includes('することはありません');
  await h.core.putProduct(t.developer, t.game.id, 'hat', { product: { name: '帽子', price: 100 } });
  await h.db
    .update(schema.products)
    .set({ confirmedAt: new Date() })
    .where(eq(schema.products.gameId, t.game.id));
  expect(await done()).toBe(true);
  await h.core.putProduct(t.developer, t.game.id, 'cape', {
    product: { name: 'マント', price: 100 },
  });
  expect(await done()).toBe(false);
  expect(chapterOf(await t.read(), 'いまの状態')).toContain('押す所まで済んでいます');
  await h.core.stopProduct(t.developer, t.game.id, 'cape');
  expect(await done()).toBe(true);
});

test('TC-242-06: 売っている商品があるときに直す所が見つかれば、形の見本を渡し、リンクを押すまでを報告させる', () => {
  const products: ProductView[] = [
    {
      ...{ kind: 'grant', id: 'hat', name: '帽子', price: 100, currency: 'JPY', payable: true },
      grants: [{ id: 'hat', name: '帽子', count: 1 }],
    },
  ];
  const at = (code: keyof typeof PLAN_PROBLEMS) =>
    made({ products, isConfirmed: true, planProblem: { code } });
  const broken = chapterOf(at('broken_plan'), 'いまの状態');
  expect(readPlan(/"game-shop-plan">\n(.*)\n/.exec(broken)?.[1] ?? '')).toHaveProperty('products');
  expect(broken).toContain('「商品」の章にないものだけ');
  expect(broken).toContain('`effect`(買うとどうなるか)は60文字まで');
  expect(chapterOf(at('broken_plan'), '終わる前の点検')).toContain(
    'ここだけは値段と割合があってよい',
  );
  expect(broken).toContain('中の値段と割合は消しません');
  expect(chapterOf(at('broken_plan'), '呼び出す')).toContain('持っている間は「購入済み」');
  // 登録したサイトがあれば、リンクのアドレスを直しても進まない。
  for (const hasSite of [true, false])
    expect(made({ planProblem: { code: 'no_page' }, hasSite }).includes('『ゲームのサイト』')).toBe(
      hasSite,
    );
  // ページの側の直す所が残っていても、足した商品は付けてもらう。
  expect(chapterOf(at('no_page'), 'いまの状態')).toContain('この説明と違う所だけを直し');
  expect(chapterOf(at('no_tag'), '報告の形')).not.toContain('することはありません');
  expect(chapterOf(made({ products, isConfirmed: true }), '報告の形')).toContain(
    'することはありません',
  );
  // 1つずつ売っているゲームなら、どの状態でも一度に読める。
  const sold: ProductView[] = [
    ...products,
    {
      ...{ kind: 'gacha', id: 'colors', name: 'ロケットの色ガチャ', currency: 'JPY' },
      options: [],
      // 説明で勧めている、いちばん多い数。
      odds: Array.from({ length: 10 }, (_, i) => ({
        ...{ id: `color-${i}`, name: '夜明けの空の色の翼', percent: 10 },
      })),
    },
  ];
  const serviceOrigin = `https://${'a'.repeat(30)}`;
  for (const code of Object.keys(PLAN_PROBLEMS) as (keyof typeof PLAN_PROBLEMS)[]) {
    const planProblem = { code, id: 'i'.repeat(64) };
    const state = { isConfirmed: true, hasSite: true };
    const text = made({ products: sold, planProblem, serviceOrigin, ...state });
    expect.soft(Buffer.byteLength(text), code).toBeLessThanOrEqual(24 * 1024);
    for (const [, name] of text.matchAll(/「([^」]+)」の章/g))
      expect(titlesIn(text)).toContain(name);
  }
  // リンクが古いだけなら、ゲームには触らせない。
  expect(chapterOf(at('old_link'), 'いまの状態')).not.toContain('ここだけを直し');
});

test('TC-242-07: 売ってはいけないものと、ガチャの決まりを渡す。直すだけのときにも、値段と、売ってはいけないものを渡す', () => {
  const banned = [
    ...['いま無料でできること', '対戦、順位、記録、協力に影響するもの', '買わないと困るように'],
    ...['コインや石、使うと減るもの', '賭けごとや、大人向けのもの'],
    ...['ほかの人のキャラクター、名前、絵、音楽を使ったもの', '頼んだ人が値段を決めていたら'],
  ];
  const decide = chapterOf(made(), '売るものを決める');
  const limits = chapterOf(made({ planProblem: { code: 'bad_product' } }), '売るものの決まり');
  for (const rule of banned) {
    expect(decide).toContain(rule);
    expect(limits).toContain(rule);
  }
  expect(decide).toContain('割合は、どれも5%以上にし、合計をちょうど100%にする');
  expect(decide).toContain('特別なものを渡すことは、法律で禁止されている');
});

test('TC-242-08: 説明に載る合い鍵は、そのゲームのものだけ', async () => {
  const [mine, other] = [await start(), await start()];
  const keysIn = (guide: string) =>
    [/\?tameshi=(\w{22})/, /sell\?k=(\w{22})/].map((shape) => shape.exec(guide)?.[1] ?? '');
  const guides = [await mine.read(), await other.read()] as const;
  const keys = guides.map(keysIn);
  expect(new Set(keys.flat()).size).toBe(4);
  const kinds = async (gameId: string) => {
    const rows = await h.db.query.guideAddresses.findMany({
      where: eq(schema.guideAddresses.gameId, gameId),
    });
    return ['trial', 'confirm'].map((kind) => rows.find((row) => row.kind === kind)?.token);
  };
  expect(keys).toEqual([await kinds(mine.game.id), await kinds(other.game.id)]);
});

test('TC-242-03: 値段は、決済会社の1回の支払いの最低額から決まる', async () => {
  const at = (minimumAmount: number) => chapterOf(made({ minimumAmount }), '売るものを決める');
  expect(at(50)).toContain('見た目を変えるものなら50円、新しく遊べるものなら100円');
  expect(at(50)).toContain('1回10円。引く回数は、5回50円、10回100円、30回300円');
  expect(at(200)).toContain('見た目を変えるものなら200円、新しく遊べるものなら200円');
  expect(at(200)).toContain('1回40円');
  const sample = (minimumAmount: number) =>
    readPlan(/"game-shop-plan">\n(.*)\n/.exec(made({ minimumAmount }))?.[1] ?? '');
  expect(sample(200)).toMatchObject({ products: [{ price: 200 }, { price: 40 }] });
  // 渡す側も、いま使っている決済会社の最低額を入れる。
  const dear = await temporaryHarness({
    providers: [new FakePaymentProvider({ secret: 'test-secret', minimumAmount: 80 })],
  });
  const { id: developerId } = await dear.core.registerDeveloper(await dear.newUser(), '開発者');
  const { id } = await dear.core.createGame({ developerId }, { name: 'きのこ農園' });
  const { text } = await dear.core.viewGuide(developerId, id);
  expect(text.ja).toContain('見た目を変えるものなら80円');
});

test('TC-242-04: 24KBまでに収まり、URL を開けない AI には同じ文を丸ごと渡せる。合い鍵をゲームに残させない', async () => {
  const t = await start();
  const guide = await t.read();
  expect(Buffer.byteLength(guide)).toBeLessThanOrEqual(24 * 1024);
  const codes = Object.keys(PLAN_PROBLEMS) as (keyof typeof PLAN_PROBLEMS)[];
  const long = { serviceOrigin: `https://${'a'.repeat(30)}`, isConfirmed: true, hasSite: true };
  for (const code of [null, ...codes]) {
    const text = made({ ...long, planProblem: code && { code, id: 'i'.repeat(64) } });
    expect.soft(Buffer.byteLength(text), `${code}`).toBeLessThanOrEqual(24 * 1024);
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

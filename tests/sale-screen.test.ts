/** 確認のリンクを開いた開発者が、売る内容を見て、値段を直し、「この内容で売る」を押す画面。 */
import { randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { expect, onTestFinished, test } from 'vitest';
import { schema } from '@game-api/db';
import { createHarness, sdkTag } from './support/harness.ts';
import { CardPayments, createService } from './support/service.ts';

const SITE = 'https://kinoko.example/game/';
const SELL = 'この内容で売る';
const LISTING = 'AIに渡す説明には、販売している商品がすべて入っています';
const night = {
  ...{ id: 'night', kind: 'grant', name: '夜のステージ', price: 100 },
  effect: '夜のステージで遊べるようになる',
};
const skins = {
  ...{ id: 'skins', kind: 'gacha', name: '色ガチャ', price: 10, effect: '色が1つもらえる' },
  prizes: [
    { id: 'red', name: '赤', percent: 62.5 },
    { id: 'blue', name: '青', percent: 37.5 },
  ],
};

/** AI がゲームを公開し、開発者に確認のリンクを渡したところ。 */
async function start(...plan: object[]) {
  const h = await createHarness({
    providers: [new CardPayments({ secret: 'test-secret', minimumAmount: 50 })],
  });
  onTestFinished(h.close);
  const { device, codes } = createService(h);
  const email = `${randomUUID()}@example.com`;
  const browser = device();
  type Page = Awaited<ReturnType<typeof browser.openConsole>>;
  const logIn = async (page: Page) => {
    await page.type('email', email);
    await page.press('続ける');
    await page.see(`${email} に6桁の確認コードを送りました`);
    await page.type('code', codes.get(email) ?? '');
    await page.press('ログイン');
  };
  const first = await browser.openConsole();
  await logIn(first);
  await first.see('開発者として登録する');
  await first.type('name', '開発者');
  await first.press('登録する');
  await first.see('ゲームを登録');
  const user = await h.db.query.users.findFirst({ where: eq(schema.users.email, email) });
  const row = await h.db.query.developers.findFirst({
    where: eq(schema.developers.userId, user?.id ?? ''),
  });
  const developer = { developerId: row?.id ?? '' };
  const game = await h.core.createGame(developer, { name: 'きのこ農園' });
  const publish = (...products: object[]) => {
    const text = JSON.stringify({ v: 1, products });
    const html = `${sdkTag(game.id)}<script type="application/json" id="game-shop-plan">${text}</script>`;
    h.setPages((url) =>
      url === SITE ? Promise.resolve(html) : Promise.reject(new Error('not found')),
    );
  };
  publish(...plan);
  const { url: guideUrl } = await h.core.viewGuide(developer.developerId, game.id);
  const { guideAddresses } = schema;
  const confirm = await h.db.query.guideAddresses.findFirst({
    where: and(
      ...[eq(guideAddresses.gameId, game.id), eq(guideAddresses.kind, 'confirm')],
      isNull(guideAddresses.retiredAt),
    ),
  });
  const linkTo = (key: string, site = SITE) =>
    `#/${game.id}/sell?k=${key}&site=${encodeURIComponent(site)}`;
  const link = linkTo(confirm?.token ?? '');
  const open = (hash = link) => browser.openConsole(undefined, hash);
  const saved = async () => ({
    products: await h.core.listProducts(game.id),
    sites: (await h.core.getGame(game.id)).sites.map(({ url }) => url),
  });
  return {
    ...{ h, device, logIn, developer, game, guideUrl },
    ...{ publish, linkTo, link, open, saved },
  };
}
type Page = Awaited<ReturnType<Awaited<ReturnType<typeof start>>['open']>>;
const buttonOf = (page: Page, label: string) =>
  [...page.document.querySelectorAll('button')].find((one) => one.textContent === label);

test('TC-241-01: ログインしていなくても、リンクの中身を失わずに確認の画面へ進み、押すと見せたとおりに売り始める', async () => {
  const t = await start(night, skins);
  const page = await t.device().openConsole(undefined, t.link);
  await t.logIn(page);
  const shown = await page.see(SELL);
  for (const text of ['きのこ農園', SITE, '夜のステージ', night.effect, '100円', '色ガチャ'])
    expect(shown).toContain(text);
  expect(shown).toContain('1回10円');
  expect(shown).toContain('5回 50円、10回 100円、30回 300円');
  expect(shown.match(/値段はAIが考えた案です。変えられます/g)).toHaveLength(2);
  const odds = [...page.document.querySelectorAll('details')].find((one) =>
    one.textContent.startsWith('景品と割合を見る'),
  );
  expect(odds?.open).toBe(false);
  expect(odds?.textContent).toContain('赤62.5%');
  // 見ただけでは、何も登録しない。
  expect(await t.saved()).toEqual({ products: [], sites: [] });

  await page.press(SELL);
  await page.see(LISTING);
  expect(page.document.defaultView?.location.hash).toBe(`#/${t.game.id}`);
  expect(await t.saved()).toMatchObject({
    products: [
      { id: 'night', name: '夜のステージ', price: 100 },
      { id: 'skins', name: '色ガチャ', options: [{ price: 50 }, { price: 100 }, { price: 300 }] },
    ],
    sites: [SITE],
  });

  // 登録したあとにもう一度開くと、変える欄は出ない。
  const again = await t.open();
  expect(await again.see(SELL)).not.toContain('名前や値段を変える');
  expect(again.document.querySelectorAll('main input')).toHaveLength(0);
});

test('TC-241-02: 値段が空の商品は、本人が入れるまで押せない。変えた名前と値段は、その場で大きい表示にも出る', async () => {
  const t = await start({ ...night, price: 10_000 }, { ...skins, price: 500 });
  const page = await t.open();
  await page.see('値段を入れてください');
  expect(buttonOf(page, SELL)?.disabled).toBe(true);
  const [grant, gacha] = page.document.querySelectorAll('.sale-product');
  // 入れてほしい欄は、開いておく。
  expect(grant?.querySelector('details')?.open).toBe(true);
  await page.type('sale-name', '夜の国', 0);
  await page.type('sale-price', '300', 0);
  expect(grant?.textContent).toContain('夜の国');
  expect(grant?.textContent).toContain('300円');
  expect(buttonOf(page, SELL)?.disabled).toBe(true);
  await page.type('sale-price', '20', 1);
  expect(gacha?.textContent).toContain('1回20円');
  expect(gacha?.textContent).toContain('5回 100円、10回 200円、30回 600円');
  expect(buttonOf(page, SELL)?.disabled).toBe(false);
  await page.type('sale-price', '', 0);
  expect(buttonOf(page, SELL)?.disabled).toBe(true);

  await page.type('sale-price', '20', 0);
  await page.press(SELL);
  await page.see('「値段（円）」');
  expect((await t.saved()).products).toEqual([]);
  await page.type('sale-price', '300', 0);
  await page.press(SELL);
  await page.see(LISTING);
  expect((await t.saved()).products).toMatchObject([
    { id: 'night', name: '夜の国', price: 300 },
    { id: 'skins', options: [{ price: 100 }, { price: 200 }, { price: 600 }] },
  ]);
});

test('TC-241-03: 売る内容を使えないときは、売るボタンを出さず、もう一度コピーしてもらう', async () => {
  const t = await start();
  for (const hash of [t.link, t.linkTo('x'), t.linkTo('x'.repeat(200)), `#/${t.game.id}/sell`]) {
    const page = await t.open(hash);
    const shown = await page.see('もう一度コピーして、AIに貼ってください');
    expect(shown).toContain('きのこ農園');
    expect(page.document.querySelector('h1')?.textContent).toBe('まだ売り始められません');
    expect(buttonOf(page, SELL)).toBeUndefined();
    await page.press('AIに渡す説明をコピー');
    await page.wait(() => expect(page.copied).toHaveLength(1));
    expect(page.copied[0]?.split('\n')[1]).toBe(t.guideUrl);
  }

  // 売るものが、販売を止めた商品だけのとき。コピーしても直らないので、商品の一覧へ案内する。
  const old = { night: { name: '夜のステージ', price: 100 } };
  await t.h.core.putCatalog(t.developer, t.game.id, { products: old });
  await t.h.core.stopProduct(t.developer, t.game.id, 'night');
  t.publish(night);
  const page = await t.open();
  await page.see('販売を止めてあります');
  expect(buttonOf(page, 'AIに渡す説明をコピー')).toBeUndefined();
  await page.press('商品の一覧を見る');
  await page.see('販売を再開する');
});

test('TC-241-04: 見ている間に登録が変わったら、売り始めずに新しい内容を出し直す。書き直した値段は残る', async () => {
  const t = await start(skins);
  const own = { name: '夜のステージ', price: 300 };
  const put = (products: Record<string, typeof own>) =>
    t.h.core.putCatalog(t.developer, t.game.id, { products });
  await put({ night: own });
  const page = await t.open();
  expect(await page.see(SELL)).toContain('300円');
  await page.type('sale-price', '20');
  await put({ night: { ...own, price: 400 } });
  await page.press(SELL);
  const shown = await page.see('登録が変わりました');
  expect(shown).toContain('400円');
  expect(shown).toContain('1回20円');
  expect(await t.saved()).toMatchObject({ products: [{ id: 'night', price: 400 }], sites: [] });
  await page.press(SELL);
  await page.see(LISTING);
  expect((await t.saved()).products).toMatchObject([
    { id: 'night' },
    { options: [{ price: 100 }, {}, {}] },
  ]);
});

test('TC-241-05: 使えない名前に変えたら、使える名前に直すボタンを出す', async () => {
  const t = await start(night);
  const page = await t.open();
  await page.see(SELL);
  await page.type('sale-name', '');
  await page.press(SELL);
  await page.see('「名前」を入力してください');
  await page.type('sale-name', 'Mr.Cat');
  await page.press(SELL);
  await page.press('この名前にする');
  await page.press(SELL);
  await page.see(LISTING);
  expect((await t.saved()).products).toMatchObject([{ id: 'night', name: 'Mr・Cat' }]);
});

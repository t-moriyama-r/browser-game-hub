import { glob, readFile } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import { createApp } from '@game-api/api';
import type { CatalogInput } from '@game-api/contracts';
import { schema } from '@game-api/db';
import type { PurchaseScreen } from '@game-api/sdk/host';
import { integrationGuide } from '@game-api/sdk/guide';
import { SDK_GLOBAL, SERVICE_NAME } from '@game-api/sdk/service';
import { ja } from '@game-api/window/text';
import { windowTexts } from '@game-api/window/screens';
import { SERVICE, openPage, type Storage } from './support/browser.ts';
import { GAME_ORIGIN, useHarness } from './support/harness.ts';

/** 混んだ機械でも待てる長さにする。 */
const soon = <T>(find: () => T) => vi.waitFor(find, { timeout: 7_000 });
const example = (name: string) =>
  readFile(new URL(`../examples/gacha-game/${name}`, import.meta.url), 'utf8');
const catalog = JSON.parse(await example('catalog.json')) as CatalogInput;

/** SDK の関数を呼んでいる所。 */
const calls = new RegExp(`\\b${SDK_GLOBAL}\\.(\\w+)\\(`, 'g');

const h = await useHarness();
const app = createApp({
  countryOf: () => 'JP',
  ...{ core: h.core, serviceOrigin: SERVICE },
  auth: { authenticate: (request) => request.headers.get('x-user') },
});

const screen: PurchaseScreen = async (product, { api }) => {
  const draws = product.kind === 'gacha' ? { draws: 5 } : {};
  const order = await api.createOrder(product.id, draws);
  await api.startCheckout(order.id);
  await h.pay(order.id, order.amount);
  return { orderIds: [order.id] };
};
const member = await h.newUser();
const open = (html: string, storage?: Storage) =>
  openPage({
    ...{ app, html, screen, url: `${GAME_ORIGIN}/`, user: { id: member } },
    ...(storage ? { storage } : {}),
  });

const fetchGuide = async (gameId: string, lang?: string) => {
  const query = lang === undefined ? '' : `?lang=${lang}`;
  const response = await app.request(`/v1/games/${gameId}/guide.md${query}`);
  expect(response.headers.get('content-type')).toContain('text/markdown');
  return response.text();
};
const codeBlock = (guide: string, language: string) =>
  new RegExp('```' + language + '\\n([\\s\\S]*?)```').exec(guide)?.[1] ?? '';

describe('AI に貼る説明', () => {
  test.each([
    ['日本語', 'ja'],
    ['英語', 'en'],
  ])(
    'TC-GUI-01: %sの説明に載っているコードを、そのまま貼ったページで買えて、次に開くと戻る',
    async (_, lang) => {
      const { game } = await h.newGame(catalog);
      const guide = await fetchGuide(game.id, lang);
      // コードの中の空のブロックは、ゲームの作者が書く部分。動いたことが分かるように埋める。
      const js = codeBlock(guide, 'js')
        .replace(
          /\/\/ (引いたアイテムを|Show the drawn item).*/,
          '(window.drawn ??= []).push(name);',
        )
        .replace(
          /\/\/ (id のアイテムを|Make the player own).*/,
          '(window.restored ??= {})[id] = count;',
        );
      const html = `
      <button id="buy-stage2"></button><button id="buy-weapon-gacha"></button><button id="restore"></button>
      ${codeBlock(guide, 'html')}<script>${js}</script>`;
      const page = await open(html);
      const seen = page.window as unknown as Record<string, unknown>;

      page.document.querySelector<HTMLButtonElement>('#buy-stage2')?.click();
      await soon(() => expect(seen.restored).toMatchObject({ stage2: 1 }));
      page.document.querySelector<HTMLButtonElement>('#buy-weapon-gacha')?.click();
      await soon(() => expect(seen.drawn).toHaveLength(5));

      const again = await open(html, page.storage());
      await soon(() =>
        expect((again.window as unknown as Record<string, unknown>).restored).toMatchObject({
          stage2: 1,
        }),
      );
      expect([...page.errors, ...again.errors]).toEqual([]);
    },
  );

  test('TC-50-14: 英語の説明は、日本語と章、決まり、コードが同じで、日本語が残っていない', async () => {
    const { game } = await h.newGame({
      items: { sword: { name: 'Sword' }, shield: { name: 'Shield' } },
      products: {
        stage2: { name: 'Stage 2', price: 300 },
        weapons: { name: 'Weapons', prices: { 5: 50 }, odds: { sword: 50, shield: 50 } },
      },
    });
    await h.db.update(schema.games).set({ name: 'My Game' }).where(eq(schema.games.id, game.id));
    const [ja, en] = [await fetchGuide(game.id), await fetchGuide(game.id, 'en')];
    // 管理画面は日本語だけなので、その欄の名前だけは、画面のとおりに書く。
    const menu = '"販売と振込" (sales and payouts)';
    expect(en).toContain(menu);
    expect(en.replace(menu, '')).not.toMatch(/[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]/);
    /** 行の頭の印。見出し、箇条書き、番号、点検の欄。 */
    const shapeOf = (guide: string) =>
      guide.split('\n').map((line) => /^\s*(#+|- \[ \]|-|\d+\.|```\w*)?/.exec(line)?.[0] ?? '');
    expect(shapeOf(en)).toEqual(shapeOf(ja));
    const withoutNotes = (guide: string) =>
      codeBlock(guide, 'js')
        .replace(/\/\/.*$/gm, '')
        .replace(/[ \t]+$/gm, '');
    expect(withoutNotes(en)).toBe(withoutNotes(ja));
    expect(codeBlock(en, 'html')).toBe(codeBlock(ja, 'html'));
    // 使う関数と、注意に出てくる回数。どちらかだけに足した決まりがあれば、ここで気づく。
    const calledIn = (guide: string) =>
      [...guide.matchAll(/gameShop\.(\w+)/g)].map((m) => m[1]).sort();
    expect(calledIn(en)).toEqual(calledIn(ja));
    // 知らない言葉なら、日本語で返す。
    expect(await fetchGuide(game.id, 'fr')).toBe(ja);
  });

  test('TC-50-15: 英語の説明で押すボタンの名前も、購入画面の文と同じ', async () => {
    const { game } = await h.newGame(catalog);
    const guide = await fetchGuide(game.id, 'en');
    const { next, login, purchase, backToGame, test: isTest, restore } = windowTexts.en;
    for (const label of [
      ...[next, login.submit, purchase.cancel, backToGame, isTest.label, restore.title],
      ...['Buy for JPY …', '… draws for JPY …'],
    ]) {
      expect(guide).toContain(`"${label}"`);
    }
    expect(purchase.buy('JPY …')).toBe('Buy for JPY …');
    expect(purchase.draw(5, 'JPY …')).toBe('5 draws for JPY …');
  });

  test('TC-GUI-02: 説明にある関数は、本物の SDK の関数と過不足なく一致する', async () => {
    const { game } = await h.newGame(catalog);
    const guide = await fetchGuide(game.id);
    const page = await open(codeBlock(guide, 'html'));
    const mentioned = new Set([...guide.matchAll(calls)].map((m) => m[1]));
    expect([...mentioned].sort()).toEqual(Object.keys(page.sdk).sort());
  });

  test('TC-GUI-03: 売っている商品の ID だけが載り、止めた商品は消える', async () => {
    const { developer, game } = await h.newGame(catalog);
    const { stage2 } = catalog.products;
    if (!stage2) throw new Error('stage2 is missing in the example');
    await h.core.putCatalog(developer, game.id, { products: { stage2 } });
    const guide = await fetchGuide(game.id);
    expect(guide).toContain(`${SDK_GLOBAL}.buy('stage2')`);
    expect(guide).not.toContain('weapon-gacha');
  });

  test('TC-GUI-04: 名前に改行や記号があっても、説明の形は崩れない', () => {
    const guide = integrationGuide({
      serviceOrigin: SERVICE,
      game: { id: 'g', name: 'x\n\n# 別の見出し\n```' },
      products: [],
    });
    expect(guide).not.toMatch(/^# 別の見出し/m);
    expect(guide.match(/```/g)).toHaveLength(4);
  });

  test('TC-GUI-05: リポジトリに置いた見本の説明は、いまの仕様で作ったものと同じ', async () => {
    const { game } = await h.newGame(catalog);
    const input = {
      serviceOrigin: 'http://localhost:8787',
      game: { id: 'YOUR_GAME_ID', name: game.name },
      products: await h.core.listProducts(game.id),
    };
    const file = (name: string) => `../examples/gacha-game/${name}`;
    await expect(integrationGuide(input)).toMatchFileSnapshot(file('AI_GUIDE.md'));
    await expect(integrationGuide(input, 'en')).toMatchFileSnapshot(file('AI_GUIDE.en.md'));
  });

  describe('AI が迷った所', () => {
    const guide = integrationGuide({
      serviceOrigin: SERVICE,
      game: { id: 'g', name: 'x' },
      products: [],
    });
    /** 見本のうち、「買ったものを戻す」ボタンの所。 */
    const restore = /querySelector\('#restore'\)[\s\S]*?\n}\);/.exec(guide)?.[0] ?? '';
    const chapter = (title: string) =>
      new RegExp(`## \\d\\. ${title}\\n([\\s\\S]*?)(?=\\n## |$)`).exec(guide)?.[1] ?? '';

    test('TC-5-01: 「買ったものを戻す」の見本でも、買うボタンを一緒に止める', () => {
      expect(restore).toMatch(/button\.disabled = true;.*買うボタンも、一緒に止める/);
    });

    test('TC-5-07: 買うボタンの見本でも、「買ったものを戻す」を一緒に止める', async () => {
      const { game } = await h.newGame(catalog);
      const stops = (await fetchGuide(game.id)).match(/button\.disabled = true;.*/g) ?? [];
      expect(stops).toHaveLength(1 + Object.keys(catalog.products).length);
      for (const line of stops.slice(1)) expect(line).toContain('「買ったものを戻す」も、一緒に');
      expect(chapter('つまずきやすい所')).toContain(
        'その間は、買うボタンと「買ったものを戻す」をすべて押せないように',
      );
    });

    test('TC-5-02: 途中でやめても通る所では、「持っているものを読み込みました」と見せる', () => {
      expect(restore).toMatch(/applyItems\(items\);\n.*「持っているものを読み込みました」と見せる/);
      expect(restore).not.toContain('「戻しました」');
    });

    test('TC-5-03: 遊んでいる途中で読み込めなくなったときは、そのままでよく、保存はしない', () => {
      expect(chapter('安全のための決まり')).toMatch(
        /途中で読み込めなくなったときは、[^。]*開いている間はそのまま[^。]*保存はしません。/,
      );
    });

    test('TC-5-04: テスト購入で押すボタンの名前は、購入画面の文と同じ', () => {
      const report = chapter('報告の形');
      expect(report).toContain('管理画面と同じメールアドレス');
      const buttons = [
        ja.next,
        ja.login.submit,
        ja.purchase.buy('○円'),
        ja.purchase.draw(0, '○円').replace('0', '○'),
        ja.backToGame,
        ja.purchase.cancel,
      ];
      for (const name of buttons) expect(report).toContain(`「${name}」`);
      for (const label of [ja.login.code, `「${ja.test.label}」`]) expect(report).toContain(label);
    });

    test('TC-5-05: 頼んだ人が、ゲームを自分で開くときの1行の例がある', () => {
      expect(chapter('報告の形')).toMatch(/自分で開く[^\n]*`npx serve`/);
    });

    test('TC-5-06: ブラウザの「戻る」は「やめた」ことになり、処理は要らない', () => {
      expect(chapter('つまずきやすい所')).toMatch(
        /ブラウザの「戻る」で[^。]*「やめた」ことになる[^。]*要らない。支払いが済んだあとに[^。]*「買ったものを戻す」を押せば受け取れる。/,
      );
    });
  });

  test('TC-GUI-07: 手元で試す URL の説明だけに、公開できないことを書く', () => {
    const guide = (serviceOrigin: string) =>
      integrationGuide({ serviceOrigin, game: { id: 'g', name: 'x' }, products: [] });
    expect(guide('http://localhost:8787')).toContain('このままでは公開できない');
    expect(guide(SERVICE)).not.toContain('このままでは公開できない');
  });

  test('TC-13-01: 前の名前が、公開しているどのファイルにも残っていない', async () => {
    // この行で見つからないように、つないで書く。
    const old = new RegExp(['ゲーム' + 'ハブ', 'インディ' + 'ペイ', '仮' + '称'].join('|'));
    const found: string[] = [];
    let count = 0;
    const files =
      '{*.{md,js,ts,json,yaml},Dockerfile,.env.example,.github/**/*.{md,yml,yaml,json},{apps,docs,examples,infra,packages,scripts,site,tests}/**/*.{ts,js,json,md,html,css,sql}}';
    for await (const file of glob(files, { exclude: (name) => name === 'node_modules' })) {
      count += 1;
      if (old.test(await readFile(file, 'utf8'))) found.push(file);
    }
    expect(found).toEqual([]);
    expect(count).toBeGreaterThan(150);
  });

  test('TC-GUI-06: README と見本のゲームの名前は、service.ts の名前と同じ', async () => {
    const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
    expect(readme.split('\n')[0]).toBe(`# ${SERVICE_NAME}`);
    const goldfish = new URL('../examples/goldfish/main.js', import.meta.url);
    const forCoders = await readFile(new URL('../docs/developers.md', import.meta.url), 'utf8');
    for (const text of [
      readme,
      forCoders,
      await example('index.html'),
      await readFile(goldfish, 'utf8'),
    ]) {
      const callers = [...text.matchAll(/(\w+)\.(?:buy|gacha|items|restore)\(/g)].map((m) => m[1]);
      expect(new Set(callers)).toEqual(new Set([SDK_GLOBAL]));
    }
  });
});

test('TC-EXA-01: 見本のゲームは、買う、引く、次に開くと戻る、まで通る', async () => {
  const { game } = await h.newGame(catalog);
  const html = (await example('index.html'))
    .replace('YOUR_GAME_ID', game.id)
    .replace('http://localhost:8787', SERVICE);
  const page = await open(html);
  const text = () => page.document.querySelector('#log')?.textContent ?? '';
  page.document.querySelector<HTMLButtonElement>('#stage2')?.click();
  await soon(() => expect(text()).toBe('ステージ2へようこそ'));
  page.document.querySelector<HTMLButtonElement>('#gacha')?.click();
  await soon(() => expect(text().split('、')).toHaveLength(5));

  const again = await open(html, page.storage());
  await soon(() =>
    expect(again.document.querySelector('#log')?.textContent).toContain('ステージ2×1'),
  );
  expect([...page.errors, ...again.errors]).toEqual([]);
});

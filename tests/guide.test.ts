import { readFile } from 'node:fs/promises';
import { describe, expect, test, vi } from 'vitest';
import { createApp } from '@game-api/api';
import type { CatalogInput } from '@game-api/contracts';
import type { PurchaseScreen } from '@game-api/sdk/host';
import { integrationGuide } from '@game-api/sdk/guide';
import { SDK_GLOBAL, SERVICE_NAME } from '@game-api/sdk/service';
import { SERVICE, openPage } from './support/browser.ts';
import { GAME_ORIGIN, useHarness } from './support/harness.ts';

const example = (name: string) =>
  readFile(new URL(`../examples/gacha-game/${name}`, import.meta.url), 'utf8');
const catalog = JSON.parse(await example('catalog.json')) as CatalogInput;

/** SDK の関数を呼んでいる所。 */
const calls = new RegExp(`\\b${SDK_GLOBAL}\\.(\\w+)\\(`, 'g');

const h = await useHarness();
const app = createApp({
  ...{ core: h.core, serviceOrigin: SERVICE },
  auth: { authenticate: (request) => request.headers.get('x-user') },
});

const screen: PurchaseScreen = async (product, { api }) => {
  const draws = product.kind === 'gacha' ? { draws: 5 } : {};
  const order = await api.createOrder(product.id, { ...draws, payWith: 'direct' });
  await api.startCheckout(order.id);
  await h.pay(order.id, order.amount);
  return { orderIds: [order.id] };
};
const member = await h.newUser();
const open = (html: string, storage?: Record<string, string>) =>
  openPage({
    ...{ app, html, screen, url: `${GAME_ORIGIN}/`, user: { id: member } },
    ...(storage ? { storage } : {}),
  });

const fetchGuide = async (gameId: string) => {
  const response = await app.request(`/v1/games/${gameId}/guide.md`);
  expect(response.headers.get('content-type')).toContain('text/markdown');
  return response.text();
};
const codeBlock = (guide: string, language: string) =>
  new RegExp('```' + language + '\\n([\\s\\S]*?)```').exec(guide)?.[1] ?? '';

describe('AI に貼る説明', () => {
  test('TC-GUI-01: 載っているコードを、そのまま貼ったページで買えて、次に開くと戻る', async () => {
    const { game } = await h.newGame(catalog);
    const guide = await fetchGuide(game.id);
    // コードの中の空のブロックは、ゲームの作者が書く部分。動いたことが分かるように埋める。
    const js = codeBlock(guide, 'js')
      .replace(/\/\/ 引いたアイテムを.*/, '(window.drawn ??= []).push(name);')
      .replace(/\/\/ id のアイテムを.*/, '(window.restored ??= {})[id] = count;');
    const html = `
      <button id="buy-stage2"></button><button id="buy-weapon-gacha"></button><button id="restore"></button>
      ${codeBlock(guide, 'html')}<script>${js}</script>`;
    const page = await open(html);
    const seen = page.window as unknown as Record<string, unknown>;

    page.document.querySelector<HTMLButtonElement>('#buy-stage2')?.click();
    await vi.waitFor(() => expect(seen.restored).toMatchObject({ stage2: 1 }));
    page.document.querySelector<HTMLButtonElement>('#buy-weapon-gacha')?.click();
    await vi.waitFor(() => expect(seen.drawn).toHaveLength(5));

    const again = await open(html, page.storage());
    await vi.waitFor(() =>
      expect((again.window as unknown as Record<string, unknown>).restored).toMatchObject({
        stage2: 1,
      }),
    );
    expect([...page.errors, ...again.errors]).toEqual([]);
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
    const guide = integrationGuide({
      serviceOrigin: 'http://localhost:8787',
      game: { id: 'YOUR_GAME_ID', name: game.name },
      products: await h.core.listProducts(game.id),
    });
    await expect(guide).toMatchFileSnapshot('../examples/gacha-game/AI_GUIDE.md');
  });

  test('TC-GUI-07: 手元で試す URL の説明だけに、公開できないことを書く', () => {
    const guide = (serviceOrigin: string) =>
      integrationGuide({ serviceOrigin, game: { id: 'g', name: 'x' }, products: [] });
    expect(guide('http://localhost:8787')).toContain('このままでは公開できない');
    expect(guide(SERVICE)).not.toContain('このままでは公開できない');
  });

  test('TC-GUI-06: README と見本のゲームの名前は、service.ts の名前と同じ', async () => {
    const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
    expect(readme.split('\n')[0]).toContain(SERVICE_NAME);
    const goldfish = new URL('../examples/goldfish/main.js', import.meta.url);
    for (const text of [readme, await example('index.html'), await readFile(goldfish, 'utf8')]) {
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
  await vi.waitFor(() => expect(text()).toBe('ステージ2へようこそ'));
  page.document.querySelector<HTMLButtonElement>('#gacha')?.click();
  await vi.waitFor(() => expect(text().split('、')).toHaveLength(5));

  const again = await open(html, page.storage());
  await vi.waitFor(() =>
    expect(again.document.querySelector('#log')?.textContent).toContain('ステージ2×1'),
  );
  expect([...page.errors, ...again.errors]).toEqual([]);
});

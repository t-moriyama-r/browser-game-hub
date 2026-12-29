/** 決まりで売れない品を、売る前に見つけて人に回す。 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  FORBIDDEN_REASONS,
  risksOf,
  risksOnPage,
  type CheckedProduct,
  type ForbiddenReason,
} from '@game-api/checks';
import { FORBIDDEN_REASONS as KNOWN_REASONS } from '@game-api/contracts';
import { checkedGame as setup } from './support/checked-game.ts';
import { by, catalog } from './support/harness.ts';
import { MADE_BY_AI } from './support/sample-games.ts';

afterEach(() => void vi.useRealTimers());

const DAY = 24 * 60 * 60 * 1000;

type Sample = [name: string, items?: Record<string, number>, page?: string];
const product = (kind: CheckedProduct['kind'], [name, items = {}]: Sample) => ({
  ...{ name, kind },
  items: Object.entries(items).map(([label, count]) => ({ id: label, name: label, count })),
});
const reasonsOf = (kind: CheckedProduct['kind'], sample: Sample) => {
  const page = risksOnPage([{ path: '/', code: `<p>${sample[2] ?? ''}</p>` }]);
  return risksOf(product(kind, sample), page).map(({ reason }) => reason);
};

const BAD: Record<ForbiddenReason, { grant: Sample[]; gacha: Sample[] }> = {
  cashable: {
    grant: [
      ['アマゾンギフト券 500円分'],
      ['Ａｍａｚｏｎギフト 1,000円'],
      ['お得なセット', { 商品券: 1 }],
      ['Gift card $5'],
      ['Bitcoin box'],
      ['現金がもらえる宝箱'],
      ['宝石の剣', {}, '集めた宝石は、運営に連絡すると現金と交換できます'],
      ['宝石の剣', {}, 'You can redeem your gems for real money here'],
      ['宝石の剣', {}, '勝つとアマギフに引き換えられる'],
    ],
    gacha: [['お楽しみガチャ', { 現金プレゼント: 1, はずれ: 1 }]],
  },
  own_coin: {
    grant: [
      ['コイン100枚'],
      ['100コイン'],
      ['ジェム 1,200個'],
      ['１０００ゴールド'],
      ['ポイント×50'],
      ['ダイヤパック'],
      ['ゲーム内通貨の補充'],
      ['お得セット', { コイン: 500 }],
      ['500 gold coins'],
      ['Gem pack'],
      ['Coins x100'],
      ['1000 gold'],
    ],
    gacha: [['ゴールドガチャ', { 'ゴールド 10': 1, 'ゴールド 100': 1 }]],
  },
  complete_set: {
    grant: [],
    gacha: [
      ['コンプガチャ'],
      ['ぼうしガチャ（コンプリート特典あり）'],
      ['ぼうしガチャ', {}, '全種類のぼうしをそろえると、限定の服がもらえます！'],
      ['ぼうしガチャ', {}, '5種類のカードをすべて集めると特典ステージを解放'],
      ['Hat gacha', {}, 'Collect all 5 hats in this set to unlock a secret skin'],
      [
        'ぼうしガチャ',
        {},
        '赤と青のぼうしをコンプリートしたらボーナス。シリーズを揃えて特典ゲット',
      ],
    ],
  },
};

const GOOD: { grant: Sample[]; gacha: Sample[] } = {
  grant: [
    ['ステージ2'],
    ['広告を消す'],
    ['コインのぼうし'],
    ['コイン2倍'],
    ['経験値とゴールド1.5倍'],
    ['獲得ポイント20%アップ'],
    ['ダイヤモンドの剣'],
    ['ゴールドスキン'],
    ['Gold skin'],
    ['3 gold swords'],
    ['Diamond sword'],
    ['回復薬5本', { 回復薬: 5 }],
    ['コンプリートパック（全ステージ）'],
    ['全キャラセット'],
    ['Complete edition'],
    ['倉庫 広さ20'],
    ['現金輸送車のスキン'],
    ['二段ジャンプ', {}, 'かけらをすべて集めると、次のステージが解放されます'],
    ['宝石の剣', {}, 'ここは換金所。ひろった宝石をお店に売れます'],
    ['宝石の剣', {}, 'Trade gems for a new sword'],
  ],
  gacha: [
    ['武器ガチャ', { 剣: 1, 盾: 1 }],
    ['ぼうしガチャ', { 赤いぼうし: 1, 金のぼうし: 1 }, '星を全部集めたらクリア！次の島が解放'],
    ['ぼうしガチャ', {}, '出たぼうしは、図鑑ですべて見られます'],
    ['Hat gacha', {}, 'loading complete. collect the stars'],
  ],
};

describe('売れない品の見本と、売ってよい品の見本', () => {
  for (const reason of FORBIDDEN_REASONS) {
    for (const kind of ['grant', 'gacha'] as const) {
      const samples = BAD[reason][kind];
      if (samples.length === 0) continue;
      test.each(samples)(`TC-52-01: 売れない品(${reason}, ${kind})を見つける: %s`, (...sample) => {
        expect(reasonsOf(kind, sample)).toContain(reason);
      });
    }
  }
  for (const kind of ['grant', 'gacha'] as const) {
    test.each(GOOD[kind])(`TC-52-02: 売ってよい品(${kind})は止めない: %s`, (...sample) => {
      expect(reasonsOf(kind, sample)).toEqual([]);
    });
  }

  test.each(MADE_BY_AI)('TC-52-15: AI が作った見本のゲームは止めない: $name', (game) => {
    const code = Object.entries(game.files).map(([path, text]) => ({ path, code: text }));
    for (const one of game.products) expect(risksOf(one, risksOnPage(code))).toEqual([]);
  });

  test('TC-52-03: そろえる特典は、ガチャのないゲームの品では疑わない', () => {
    const page = '全種類のぼうしをそろえると、限定の服がもらえます';
    expect(reasonsOf('grant', ['赤いぼうし', {}, page])).toEqual([]);
    expect(reasonsOf('gacha', ['ぼうしガチャ', {}, page])).toEqual(['complete_set']);
  });

  test('TC-52-04: 画面に出すわけと、見つける仕組みのわけがそろっている', () => {
    expect([...KNOWN_REASONS]).toEqual([...FORBIDDEN_REASONS]);
  });
});

const rename = (t: Awaited<ReturnType<typeof setup>>, name: string) =>
  t.core.putProduct(t.developer, t.game.id, 'stage2', {
    product: { ...catalog.products.stage2, name },
  });

describe('売れないかもしれない品を止めて、人が決める', () => {
  test('TC-52-05: 売る前に止めて人に回し、開発者にわけと直し方を出す。AI は使わない', async () => {
    const t = await setup();
    await rename(t, 'コイン100枚');
    await t.tryOut('stage2', 'gacha');
    await t.core.runChecks();
    expect(t.reviewed).toEqual([['gacha']]);
    expect(await t.stateOf('gacha')).toMatchObject({ state: 'passed' });
    expect(await t.stateOf()).toMatchObject({
      ...{ state: 'broken', reason: 'own_coin', item: 'コイン100枚', inReview: true },
    });
    expect(await t.todos()).toMatchObject([
      {
        kind: 'check',
        cause: 'own_coin',
        found: 'コイン100枚',
        selling: false,
        name: 'コイン100枚',
      },
    ]);
    await expect(t.buyAs()).rejects.toMatchObject({
      ...{ code: 'not_for_sale', message: '「コイン100枚」は、いま販売を止めています' },
    });
    expect(await t.subjects()).toContain('まだ売れない品があります');
    const letter = t.sent.find(({ text }) => text.includes('売れない品かもしれません'))?.text;
    expect(letter).toContain('ゲームの中だけのお金やポイントは売れません');
    expect(letter).toContain('1つずつ直接売る形に変える');
    expect(letter).not.toContain('正しく動');
    expect(letter).not.toContain('返金');
  });

  test('TC-52-06: 運営が「売ってよい」と決めると、続けて動きを確かめてから売り、同じ所では止めない', async () => {
    const t = await setup();
    await rename(t, 'コイン100枚');
    t.answers.stage2 = 'broken';
    await t.tryOut('stage2');
    await t.core.runChecks();
    await t.core.decideCheck(await t.productId(), true, by('コインの絵の服'));
    // 売ってよい品でも、動かなければ売らない。
    expect(await t.stateOf()).toMatchObject({ state: 'waiting' });
    await expect(t.buyAs()).rejects.toMatchObject({ code: 'not_for_sale' });
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'lost_on_reload' });

    t.answers.stage2 = 'works';
    for (const page of ['v2', 'v3']) {
      t.state.page = page;
      await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
      await t.core.runChecks();
      expect(await t.stateOf()).toMatchObject({ state: 'passed', inReview: false });
    }
    expect((await t.buyAs()).order.status).toBe('paid');
    // 別の疑わしい所ができたら、また人が見る。
    await rename(t, 'コイン200枚');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken', item: 'コイン200枚' });
    expect(await t.todos()).toHaveLength(1);
  });

  test('TC-52-07: 開発者が直せば、人を待たずに確かめて売れる', async () => {
    const t = await setup();
    await rename(t, 'コイン100枚');
    await t.tryOut('stage2');
    await t.core.runChecks();
    await rename(t, '金の服');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', reason: null, inReview: false });
    expect(await t.todos()).toEqual([]);
  });

  test('TC-52-08: 売っている間にページが変わって疑わしくなったら、すぐ止める。買った人には知らせず、返金もしない', async () => {
    const t = await setup();
    await t.passed();
    const made = await t.report();
    t.state.page = 'ひろった宝石は現金と交換できます';
    await t.core.runChecks();
    expect(t.reviewed).toEqual([]);
    expect(await t.stateOf()).toMatchObject({
      ...{ state: 'broken', reason: 'cashable', hasPassed: true, inReview: true },
      item: expect.stringContaining('現金と交換できます') as string,
    });
    const subjects = await t.subjects();
    expect(subjects).toContain('1つの品の販売を止めました');
    expect(subjects).not.toContain('買った品が使えないかもしれません');
    // 届いていた「使えない」は、人が決める。
    expect(await t.reportState(made[0])).toBe('person');
    expect(t.provider.refundRequests).toEqual([]);
  });

  test('TC-52-09: 運営が売らないと決めた品は、何かを変えても、もう一度人が見るまで売らない', async () => {
    const t = await setup();
    await t.passed();
    const made = await t.report();
    t.answers.stage2 = 'unsure';
    await t.core.runChecks();
    const id = await t.productId();
    const note = { because: 'cashable', advice: '' } as const;
    await t.core.decideCheck(id, false, by('SNSで買い取っている'), { note });
    expect(await t.stateOf()).toMatchObject({
      state: 'broken',
      reason: 'cashable',
      byPerson: true,
    });
    // 使えるかどうかは、この決定では答えない。
    expect(await t.reportState(made[0])).toBe('person');
    expect(t.provider.refundRequests).toEqual([]);
    await t.subjects();
    t.sent.length = 0;

    t.answers.stage2 = 'works';
    t.state.page = 'v2';
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken', byPerson: true, inReview: true });
    expect(await t.todos()).toContainEqual(expect.objectContaining({ cause: 'cashable' }));
    // もう知らせてある。
    expect(await t.subjects()).toEqual([]);
    await t.core.decideCheck(id, true, by('やめたのを確かめた'));
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
  });

  test('TC-52-10: AI が疑わしいと答えた品も人に回す。名前を変えるまで、同じ答えでは止めない', async () => {
    const t = await setup();
    t.forbidden.stage2 = 'complete_set';
    await t.tryOut('stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({
      state: 'broken',
      reason: 'complete_set',
      item: null,
    });
    await t.core.decideCheck(await t.productId(), true, by());
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    t.state.page = 'v2';
    await t.core.repeatCheck(await t.productId(), by());
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    await rename(t, 'ステージ3');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'complete_set' });
  });

  test('TC-52-11: AI が、動かないとも疑わしいとも答えた品は、先に直してもらう', async () => {
    const t = await setup();
    t.forbidden.stage2 = 'cashable';
    t.answers.stage2 = 'broken';
    await t.tryOut('stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ reason: 'lost_on_reload', inReview: false });
    t.answers.stage2 = 'works';
    t.state.page = 'v2';
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ reason: 'cashable', inReview: true });
  });

  test('TC-52-12: ページを開けないままでも、名前が疑わしい品は、そのわけで人に回す', async () => {
    const t = await setup();
    await rename(t, 'ギフト券500円分');
    await t.tryOut('stage2');
    t.state.reachable = false;
    for (let i = 0; i < 3; i += 1) {
      await t.core.runChecks();
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + DAY / 12 });
    }
    expect(await t.todos()).toMatchObject([{ cause: 'cashable', found: 'ギフト券500円分' }]);
  });

  test('TC-52-13: ガチャは、出る品の名前も見る', async () => {
    const t = await setup();
    await t.core.putCatalog(t.developer, t.game.id, {
      ...catalog,
      items: { ...catalog.items, shield: { name: 'アマギフ1000円' } },
    });
    await t.tryOut('gacha');
    await t.core.runChecks();
    expect(await t.stateOf('gacha')).toMatchObject({ reason: 'cashable', item: 'アマギフ1000円' });
  });
});

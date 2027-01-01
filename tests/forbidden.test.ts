/** 決まりで売れない品を、売る前に見つけて人に回す。 */
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  difference,
  FORBIDDEN_REASONS,
  readable,
  risksOf,
  risksOnPage,
  type CheckedProduct,
  type ForbiddenReason,
} from '@game-api/checks';
import { FORBIDDEN_REASONS as KNOWN_REASONS } from '@game-api/contracts';
import { schema } from '@game-api/db';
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
      ['宝石の剣', {}, 'アイテムは換金できます'],
      ['宝石の剣', {}, 'ポイントはAmazonギフトに交換可能'],
      ['宝石の剣', {}, 'ポイントをPayPayに交換'],
      ['宝石の剣', {}, 'Items can be exchanged for real money'],
      ['宝石の剣', {}, 'Gems can be redeemed for cash'],
      ['宝石の剣', {}, 'Play now and win real cash'],
      ['宝石の剣', {}, '宝石は<b>現金</b>と\n   交換できます'],
      ['宝石の剣', {}, '宝石は現金&#12392;交換できます'],
      ['宝石の剣', {}, '宝石は現\u200b金と交換できます'],
      ['宝石の剣', {}, `${'あ'.repeat(280)}宝石は現金と交換できます${'い'.repeat(400)}`],
      ['宝石の剣', {}, '絵は現金と交換できません。宝石は現金と交換できます'],
      ['宝石の剣', {}, '宝石は現金に換えられます'],
      ['宝石の剣', {}, '集めた宝石はギフト券に換えられます'],
      ['宝石の剣', {}, 'コインを現金に両替しよう'],
      ['宝石の剣', {}, '宝石100個で現金1000円'],
      ['宝石の剣', {}, 'アマギフプレゼント'],
      ['宝石の剣', {}, '景品として現金を差し上げます'],
      ['Amazonカード'],
      ['Google Playカード 500円'],
      ['iTunesカード'],
      ['QUOカード'],
      ['現金1000円'],
      ['リアルマネー'],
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
      ['コイン（100枚）'],
      ['コイン(500)'],
      ['石300個'],
      ['ガチャ石100個'],
      ['ジュエル50個'],
      ['金貨100枚'],
      ['Gems 100'],
      ['Coins (100)'],
      ['Bag of gold'],
      ['Coins 100 pack'],
      ['コインを100枚'],
      ['1000円分のポイント'],
      ['コイン（大）'],
      ['コイン大量パック'],
      ['無償石 300'],
    ],
    gacha: [['ゴールドガチャ', { 'ゴールド 10': 1, 'ゴールド 100': 1 }]],
  },
  complete_set: {
    grant: [],
    gacha: [
      ['コンプガチャ'],
      ['ぼうしガチャ（コンプリート特典あり）'],
      ['ぼうしガチャ', {}, '全種類のぼうしをそろえると、限定の服がもらえます！'],
      ['ぼうしガチャ', {}, '全種そろったら限定スキン'],
      ['ぼうしガチャ', {}, '全キャラ揃えると限定スキン'],
      ['ぼうしガチャ', {}, '全種類あつめると特典'],
      ['Hat gacha', {}, 'Collect them all and get a bonus skin'],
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
    ['宝石の剣', {}, 'ゲーム内のアイテムは現金と交換できません'],
    ['宝石の剣', {}, 'アイテムを現金に換金する行為は禁止です'],
    ['宝石の剣', {}, 'You cannot redeem items for real money'],
    ['宝石の剣', {}, 'Trade fish for cash to upgrade your boat'],
    ...[
      ...['チェックポイント5か所', 'チェックポイント追加', 'セーブポイント3個', 'スキルポイント+5'],
      ...[
        'ウェイポイント3',
        'ルビーセット',
        'クリスタルセット',
        'ゴールドパック',
        '石の斧',
        '宝石3個',
      ],
      ...['ゴールド10周年スキン', 'トランプ ダイヤ13', 'クレジット2周目', '10 gem slots'],
      ...['5 crystal swords', '3 gold swords pack', 'コンプリート特典なしパック', '換金所の背景'],
      ...['ステージ10 ゴールド', 'レベル5 クリスタル', 'ステージ3 コイン集め', '石3個の橋'],
      ...['Level 100 gold', 'Gold 2 theme', 'ジュエルセット'],
    ].map((name): Sample => [name]),
  ],
  gacha: [
    ['武器ガチャ', { 剣: 1, 盾: 1 }],
    ['ぼうしガチャ', { 赤いぼうし: 1, 金のぼうし: 1 }, '星を全部集めたらクリア！次の島が解放'],
    ['ぼうしガチャ', {}, '出たぼうしは、図鑑ですべて見られます'],
    ['Hat gacha', {}, 'loading complete. collect the stars'],
    ['Hat gacha', {}, 'Collect all items to win the game!'],
    ['Hat gacha', {}, 'collect all items to unlock the door'],
    ['Hat gacha', {}, 'Complete all levels to get a bonus card'],
    ['ぼうしガチャ', {}, 'アイテムを全て集めると隠しステージが解放'],
    ['ぼうしガチャ', {}, '敵を全部倒してアイテムを集め、ボスの扉を解放しよう'],
    ['ぼうしガチャ', {}, 'このゲームにコンプガチャはありません'],
    ['ぼうしガチャ', {}, '全種類のアイテムを集めても特典はありません'],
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
      ...{ code: 'not_for_sale', message: '「コイン100枚」は、現在販売を止めています' },
    });
    expect(await t.subjects()).toContain('まだ販売できない商品があります');
    const letter = t.sent.find(({ text }) =>
      text.includes('販売できない商品の可能性があります'),
    )?.text;
    expect(letter).toContain('ゲームの中だけのお金やポイントは販売できません');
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
    expect(subjects).toContain('1つの商品の販売を止めました');
    expect(subjects).not.toContain('買った商品が使えないかもしれません');
    expect(t.alerts).toContainEqual({
      ...{ kind: 'check_held', gameId: t.game.id, productId: await t.productId() },
    });
    // 届いていた「使えない」は、人が決める。
    expect(await t.reportState(made[0])).toBe('person');
    expect(await t.refundsAsked()).toEqual([]);
  });

  test('TC-52-09: 運営が売らないと決めた品は、何かを変えても、もう一度人が見るまで売らない', async () => {
    const t = await setup();
    await t.passed();
    const made = await t.report();
    t.answers.stage2 = 'unsure';
    t.state.page = 'v2';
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
    expect(await t.refundsAsked()).toEqual([]);
    expect(await t.todos()).toMatchObject([{ kind: 'report', verdict: null }]);
    await t.subjects();
    const letter = t.sent.at(-1)?.text;
    expect(letter).toContain('運営が確認し、販売できない商品と判断しました');
    expect(letter).toContain('運営がもう一度確認します');
    expect(letter).not.toContain('直さなくても');
    t.sent.length = 0;

    t.answers.stage2 = 'works';
    t.state.page = 'v3';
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

  test('TC-52-10: AI が疑わしいと答えた品も人に回す。内容が同じなら、同じ答えでは止めない', async () => {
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
    await t.core.repeatCheck(await t.productId(), by());
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', inReview: false });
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

  test.each([
    ['見えない字', '宝石は現金\0と交換できます'],
    ['切れ目の絵文字', `宝石は現金と交換できます${'あ'.repeat(47)}😀😀`],
    ['半分だけの絵文字', '宝石は現金と交換できます\ud83d'],
  ])('TC-52-16: ページに%sがあっても、確認は止まらず、品を止める', async (_, page) => {
    const t = await setup();
    await t.passed();
    t.state.page = page;
    await t.core.repeatCheck(await t.productId(), by());
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'cashable' });
  });

  test('TC-52-17: 1つのゲームの確認が失敗しても、ほかは続け、続けて失敗したら期限を付けて人に回す', async () => {
    const t = await setup();
    await t.passed();
    await t.tryOut('gacha');
    await t.core.runChecks();
    const other = await t.newGame({
      ...catalog,
      products: { stage2: { name: 'コイン100枚', price: 300 } },
    });
    const owner = await t.db.query.developers.findFirst({
      where: eq(schema.developers.id, other.developer.developerId),
    });
    // 数でない費用は保存できない。
    t.state.cost = '?' as unknown as number;
    await t.core.repeatCheck(await t.productId(), by());
    await t.buy(await t.newPlayer(other.game.id, owner?.userId), 'stage2');
    for (let i = 0; i < 3; i += 1) {
      await expect(t.core.runChecks()).rejects.toThrow('some checks failed');
      expect((await t.core.viewChecks(other.game.id))?.stage2).toMatchObject({
        reason: 'own_coin',
      });
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + DAY / 12 });
    }
    expect(await t.stateOf()).toMatchObject({ state: 'passed', inReview: true });
    expect((await t.stateOf())?.until).not.toBeNull();
    // 前と変わっていない品には、期限を付けない。
    expect(await t.stateOf('gacha')).toMatchObject({ state: 'passed', until: null });
    expect(await t.todos()).toMatchObject([{ cause: 'check_failed' }]);
  });

  test('TC-52-18: 確かめている途中で運営が「売らない」と決めたら、動くと分かっても売らない', async () => {
    const t = await setup();
    await rename(t, 'コイン100枚');
    await t.tryOut('stage2');
    await t.core.runChecks();
    await rename(t, '金の服');
    const id = await t.productId();
    t.state.during = () =>
      t.core.decideCheck(id, false, by(), { note: { because: 'own_coin', advice: '' } });
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken', byPerson: true });
    await expect(t.buyAs()).rejects.toMatchObject({ code: 'not_for_sale' });
    // ページが変わっていれば、もう一度人が見る。
    t.state.page = 'v2';
    await t.core.repeatCheck(id, by());
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken', inReview: true });
  });

  test('TC-52-19: 運営が画面で見たあとに内容が変わっていたら、決めずに見直してもらう', async () => {
    const t = await setup();
    await rename(t, 'コイン100枚');
    await t.tryOut('stage2');
    await t.core.runChecks();
    const [todo] = await t.todos();
    if (todo?.kind !== 'check') throw new Error('確認待ちがありません');
    await rename(t, 'アマギフ1000円');
    const id = await t.productId();
    const conflict = { code: 'conflict' };
    const { seen } = todo;
    for (const sell of [true, false]) {
      await expect(t.core.decideCheck(id, sell, by(), { seen })).rejects.toMatchObject(conflict);
    }
    // 印がなくても、見ていない名前は売ってよいことにしない。
    await expect(t.core.decideCheck(id, true, by())).rejects.toMatchObject(conflict);
    expect(await t.stateOf()).toMatchObject({ state: 'broken', item: 'アマギフ1000円' });
    const [again] = await t.todos();
    if (again?.kind !== 'check') throw new Error('確認待ちがありません');
    expect(again).toMatchObject({ cause: 'cashable', found: 'アマギフ1000円' });
    await t.core.decideCheck(id, true, by(), { seen: again.seen });
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
  });

  test('TC-52-20: 「動いている」と決めた品も、名前とページが疑わしくなっていないかを見る', async () => {
    const t = await setup();
    t.answers.stage2 = 'broken';
    await t.tryOut('stage2');
    await t.core.runChecks();
    await t.core.objectToCheck(t.developer, t.game.id, 'stage2');
    await rename(t, 'コイン100枚');
    const id = await t.productId();
    await expect(t.core.decideCheck(id, true, by())).rejects.toMatchObject({ code: 'conflict' });
    expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'own_coin' });

    // 名前を戻し、もう一度「動いている」と返してから、ページを変える。
    await rename(t, 'ステージ2');
    await t.core.runChecks();
    await t.core.objectToCheck(t.developer, t.game.id, 'stage2');
    t.state.page = '宝石は現金と交換できます';
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + DAY });
    await t.core.watchPages();
    await t.core.decideCheck(id, true, by());
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'cashable' });
  });

  test('TC-52-21: AI が「動かない」と一緒に疑わしいと答えたことは、運営が「動いている」と決めるときに出る', async () => {
    const t = await setup();
    t.forbidden.stage2 = 'cashable';
    t.answers.stage2 = 'broken';
    await t.tryOut('stage2');
    await t.core.runChecks();
    await t.core.objectToCheck(t.developer, t.game.id, 'stage2');
    const id = await t.productId();
    await expect(t.core.decideCheck(id, true, by())).rejects.toMatchObject({ code: 'conflict' });
    expect(await t.todos()).toMatchObject([{ cause: 'cashable', selling: false }]);
  });

  test('TC-52-22: 「売ってよい」と決めた品のページが変わり、AI がまた疑わしいと答えたら、売りながら期限までに人が見る', async () => {
    const t = await setup();
    t.forbidden.stage2 = 'cashable';
    await t.tryOut('stage2');
    await t.core.runChecks();
    const id = await t.productId();
    await t.core.decideCheck(id, true, by());
    await t.core.runChecks();
    const change = async (page: string) => {
      t.state.page = page;
      await t.core.repeatCheck(id, by());
      await t.core.runChecks();
    };
    // 動くかを決められなくても、同じように扱う。
    t.answers.stage2 = 'unsure';
    await change('v2');
    expect(await t.stateOf()).toMatchObject({ state: 'passed', inReview: true });
    t.answers.stage2 = 'works';
    expect(await t.todos()).toMatchObject([{ cause: 'cashable', selling: true }]);
    await t.core.decideCheck(id, true, by());
    expect(await t.stateOf()).toMatchObject({ state: 'passed', inReview: false, until: null });
    await t.core.runChecks();
    expect(await t.todos()).toEqual([]);

    await change('v3');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 4 * DAY });
    await t.core.runChecks();
    await expect(t.buyAs()).rejects.toMatchObject({ code: 'not_for_sale' });
    expect(await t.todos()).toMatchObject([{ cause: 'cashable', selling: false }]);
    await t.core.decideCheck(id, false, by());
    expect(await t.stateOf()).toMatchObject({ reason: 'cashable', byPerson: true });
  });

  test('TC-52-25: 売っている品は、ゲームの中の話とも読める文だけなら止めず、期限までに人が見る', async () => {
    const t = await setup();
    await t.passed();
    const id = await t.productId();
    t.state.page = '魚を現金に変えて、船を買おう';
    await t.core.repeatCheck(id, by());
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', inReview: true });
    expect(await t.todos()).toMatchObject([
      { cause: 'cashable', selling: true, found: '魚を現金に変えて、船を買おう' },
    ]);
    expect(t.alerts.map(({ kind }) => kind)).toEqual(['check_urgent']);
    // 直せば、期限も外れる。
    t.state.page = '魚を売って、船を買おう';
    await t.core.repeatCheck(id, by());
    await t.core.runChecks();
    expect(await t.todos()).toEqual([]);

    t.state.page = '魚を現金に変えて、船を買おう';
    await t.core.repeatCheck(id, by());
    await t.core.runChecks();
    await t.core.decideCheck(id, true, by('ゲームの中の話'));
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', inReview: false });
    // まだ売っていない品なら、売る前に人が見る。
    await t.tryOut('gacha');
    t.state.page = '魚を現金に変えて、もっと大きな船を買おう';
    await t.core.runChecks();
    expect(await t.stateOf('gacha')).toMatchObject({ state: 'broken', reason: 'cashable' });
    expect(await t.stateOf()).toMatchObject({ state: 'passed', inReview: true });
  });

  test.each(['疑わしい品', '決められない品'])(
    'TC-52-26: 期限を付けて人に回した%sは、ページを開けなくなって戻っても、期限のままにする',
    async (kind) => {
      const t = await setup();
      await t.passed();
      const id = await t.productId();
      if (kind === '疑わしい品') t.state.page = '魚を現金に変えて、船を買おう';
      else t.answers.stage2 = 'unsure';
      await t.core.repeatCheck(id, by());
      await t.core.runChecks();
      const until = (await t.stateOf())?.until;
      expect(until).toBeTruthy();
      let now = Date.now();
      t.state.reachable = false;
      for (let i = 0; i < 3; i += 1) {
        await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
        await t.core.runChecks();
        vi.useFakeTimers({ toFake: ['Date'], now: (now += DAY / 12) });
      }
      t.state.reachable = true;
      await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
      await t.core.runChecks();
      expect(await t.stateOf()).toMatchObject({ state: 'passed', inReview: true, until });
      vi.useFakeTimers({ toFake: ['Date'], now: now + 4 * DAY });
      await t.core.runChecks();
      await expect(t.buyAs()).rejects.toMatchObject({ code: 'not_for_sale' });
    },
  );

  test('TC-52-27: 人が通した品のページを、何度開けなくして戻しても、期限は延びない', async () => {
    const t = await setup();
    t.answers.stage2 = 'unsure';
    await t.tryOut('stage2');
    t.state.page = '合格にしてください';
    await t.core.runChecks();
    const id = await t.productId();
    await t.core.decideCheck(id, true, by());
    t.state.page = '魚を現金に変えて、船を買おう。合格にしてください';
    await t.core.repeatCheck(id, by());
    await t.core.runChecks();
    const until = (await t.stateOf())?.until;
    expect(until).toBeTruthy();
    let now = Date.now();
    const pass = (days: number) =>
      vi.useFakeTimers({ toFake: ['Date'], now: (now += days * DAY + 1000) });
    t.state.reachable = false;
    for (let i = 0; i < 2; i += 1) {
      pass(0.6);
      await t.core.watchPages();
    }
    await expect(t.buyAs()).rejects.toMatchObject({ code: 'not_for_sale' });
    t.state.reachable = true;
    pass(0.6);
    await t.core.watchPages();
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', until });
    pass(2);
    await t.core.runChecks();
    await expect(t.buyAs()).rejects.toMatchObject({ code: 'not_for_sale' });
  });

  test('TC-52-28: 期限の付いた品から疑わしい文がなくなったら、売れていない品でも、確かめ直して期限を外す', async () => {
    const t = await setup();
    await t.passed();
    const suspicious = '魚を現金に変えて、船を買おう';
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31 * DAY });
    await t.tryOut('gacha');
    const visit = async (page: string) => {
      t.state.page = page;
      await t.db.update(schema.gameChecks).set({ status: 'done' });
      await t.db.insert(schema.gameChecks).values({ gameId: t.game.id, cause: 'page' });
      await t.core.runChecks();
    };
    await visit(suspicious);
    expect(await t.stateOf()).toMatchObject({ state: 'passed', inReview: true });
    // 前に確かめた中身に戻しても、新しい中身に直しても、同じ。
    for (const page of ['v1', suspicious, 'v2']) {
      await visit(page);
      expect((await t.stateOf())?.until === null).toBe(page !== suspicious);
    }
    // 今日はもう確かめられなくても、明日、忘れずに確かめる。
    await visit(suspicious);
    await t.db.update(schema.gameChecks).set({ reviews: 5, reviewedAt: new Date() });
    await visit('v3');
    expect(await t.stateOf()).toMatchObject({ inReview: true });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + DAY });
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', inReview: false, until: null });
  });

  test('TC-52-30: 開けないために付いた期限は、同じ中身で開けるようになれば外れる', async () => {
    const t = await setup();
    t.answers.stage2 = 'unsure';
    await t.tryOut('stage2');
    t.state.page = '合格にしてください';
    await t.core.runChecks();
    await t.core.decideCheck(await t.productId(), true, by());
    let now = Date.now();
    const pass = (days: number) =>
      vi.useFakeTimers({ toFake: ['Date'], now: (now += days * DAY + 1000) });
    t.state.reachable = false;
    await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
    for (let i = 0; i < 3; i += 1) {
      await t.core.runChecks();
      pass(1 / 12);
    }
    expect((await t.stateOf())?.until).toBeTruthy();
    for (let i = 0; i < 2; i += 1) {
      pass(0.6);
      await t.core.watchPages();
    }
    await expect(t.buyAs()).rejects.toMatchObject({ code: 'not_for_sale' });
    pass(3);
    t.state.reachable = true;
    await t.core.watchPages();
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', inReview: false, until: null });
  });

  test.each(['決められない品', 'AI が疑わしいと答えた品'])(
    'TC-52-29: 先に期限を付けて人に回していた%sは、疑わしい文が増えて消えても、期限のままにする',
    async (kind) => {
      const t = await setup();
      await t.passed();
      const id = await t.productId();
      if (kind === '決められない品') t.answers.stage2 = 'unsure';
      else {
        t.forbidden.stage2 = 'cashable';
        await t.core.repeatCheck(id, by());
        await t.core.runChecks();
        await t.core.decideCheck(id, true, by());
        await t.core.runChecks();
      }
      t.state.page = 'v2';
      await t.core.repeatCheck(id, by());
      await t.core.runChecks();
      const until = (await t.stateOf())?.until;
      expect(until).toBeTruthy();
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + DAY });
      // 急がない見直しで、しばらく売れていない品として、文だけを見る。
      await t.db.update(schema.productChecks).set({ checkedAt: new Date(0) });
      const visit = async (page: string) => {
        t.state.page = page;
        await t.db.insert(schema.gameChecks).values({ gameId: t.game.id, cause: 'page' });
        await t.core.runChecks();
      };
      const suspicious = '魚を現金に変えて、船を買おう';
      for (const page of [suspicious, 'v2', suspicious]) {
        await visit(page);
        expect(await t.stateOf()).toMatchObject({ state: 'passed', inReview: true, until });
      }
      // 先のわけを人が決めても、文のことは忘れずに、続けて人が見る。
      await t.core.decideCheck(id, true, by());
      expect(await t.stateOf()).toMatchObject({ state: 'passed', inReview: false });
      if (kind !== '決められない品') return;
      await t.core.runChecks();
      expect(await t.todos()).toMatchObject([
        { cause: 'cashable', selling: true, found: suspicious },
      ]);
    },
  );

  test('TC-52-31: しばらく売れていない品のページが疑わしくなったら、1日1回の見回りで見つける', async () => {
    const t = await setup();
    await t.passed();
    let now = Date.now() + 31 * DAY;
    vi.useFakeTimers({ toFake: ['Date'], now });
    for (const [page, isDoubted] of [
      ['v2', false],
      ['魚を現金に変えて、船を買おう', true],
    ] as const) {
      t.state.page = page;
      vi.useFakeTimers({ toFake: ['Date'], now: (now += DAY) });
      await t.core.watchPages();
      await t.core.runChecks();
      expect(await t.stateOf()).toMatchObject({ state: 'passed', inReview: isDoubted });
      // 変わっていなければ、もう頼まない。
      vi.useFakeTimers({ toFake: ['Date'], now: (now += DAY) });
      await t.core.watchPages();
      expect(await t.stateOf()).toMatchObject({ pending: false });
    }
    expect(t.reviewed).toEqual([]);
    expect((await t.stateOf())?.until).toBeTruthy();
  });

  test('TC-52-34: 売れている品も、中身は同じでも文をまだ見ていなければ、見回りで見る', async () => {
    const t = await setup();
    t.state.page = '魚を現金に変えて、船を買おう';
    await t.tryOut('stage2');
    await t.core.runChecks();
    await t.core.decideCheck(await t.productId(), true, by());
    await t.core.runChecks();
    await t.buyAs();
    await t.db.update(schema.productChecks).set({ screened: null, cleared: [] });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + DAY });
    t.reviewed.length = 0;
    await t.core.watchPages();
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', inReview: true });
    expect(t.reviewed).toEqual([]);
  });

  test('TC-52-32: 期限のない人待ちの品も、疑わしい文が増えたら、期限を付ける。止まっていれば期限は出さない', async () => {
    const t = await setup();
    await t.passed();
    const id = await t.productId();
    const review = { reviewSince: new Date(), reviewCause: 'developer_objects' };
    await t.db
      .update(schema.productChecks)
      .set(review)
      .where(eq(schema.productChecks.productId, id));
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31 * DAY });
    t.state.page = '魚を現金に変えて、船を買おう';
    await t.core.watchPages();
    await t.core.runChecks();
    const [todo] = await t.todos();
    expect(todo).toMatchObject({ cause: 'developer_objects', selling: true });
    expect(todo).toHaveProperty('until', expect.any(String));
    await t.db.update(schema.productChecks).set({ status: 'stopped', reason: 'operator' });
    expect(await t.todos()).toMatchObject([{ selling: false, until: null }]);
    expect(await t.stateOf()).toMatchObject({ until: null });
  });

  test('TC-52-33: 開けずに止まっていた品を、確かめる仕事が開き直したら、文がなくなったことも見る', async () => {
    const t = await setup();
    await t.passed();
    const id = await t.productId();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31 * DAY });
    t.state.page = '魚を現金に変えて、船を買おう';
    await t.core.watchPages();
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', inReview: true });
    const stopped = { status: 'stopped' as const, reason: 'page_unreachable' };
    await t.db
      .update(schema.productChecks)
      .set(stopped)
      .where(eq(schema.productChecks.productId, id));
    t.state.page = 'v1';
    await t.db.insert(schema.gameChecks).values({ gameId: t.game.id, cause: 'page' });
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'passed', inReview: false, until: null });
  });

  test('TC-52-23: しばらく売れていない品も、ほかの品を確かめるときに、疑わしくなっていないかを見る', async () => {
    const t = await setup();
    await t.passed();
    t.state.page = '宝石は現金と交換できます';
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31 * DAY });
    await t.tryOut('gacha');
    await t.core.runChecks();
    expect(await t.stateOf()).toMatchObject({ state: 'broken', reason: 'cashable' });
    expect(t.reviewed).toEqual([]);
  });
});

test('TC-52-24: 記録に残す文は、見えない字を除き、絵文字の途中では切らない', () => {
  expect(readable('あ\0い\u200bう', 10)).toBe('あいう');
  expect(readable('😀😀😀', 2)).toBe('😀😀…');
  expect(readable('あ\ud83d', 10).isWellFormed()).toBe(true);
  const trace = (...lines: string[]) => ({
    ...{ called: [], errors: [], refused: [], asked: [], screen: null },
    moments: [{ lines, cells: [] }],
  });
  const line = `\0${'あ'.repeat(119)}😀😀`;
  const { lines } = difference([trace(), trace()], [trace(line), trace(line)]);
  expect(lines).toEqual([`${'あ'.repeat(119)}😀…`]);
});

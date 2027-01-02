/** 初めての人が、運営の手を借りずに、登録からテスト購入まで進めるか。 */
import { randomUUID } from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { schema } from '@game-api/db';
import { ServiceError, type SellerRules } from '@game-api/core';
import { drawOptions } from '../apps/console/src/draws.ts';
import {
  by,
  catalog,
  createHarness,
  GAME_ORIGIN,
  sdkTag,
  SERVICE_URL,
  TERMS_VERSION,
} from './support/harness.ts';

import { CardPayments, createService } from './support/service.ts';

const { consents } = schema;

async function service(sellerRules?: SellerRules) {
  const h = await createHarness({
    ...(sellerRules ? { sellerRules } : {}),
    providers: [new CardPayments({ secret: 'test-secret', minimumAmount: 50 })],
  });
  onTestFinished(h.close);
  const { device, codes, app } = createService(h);
  type Screen = Awaited<ReturnType<ReturnType<typeof device>['openConsole']>>;

  const logIn = async (page: Pick<Screen, 'see' | 'type' | 'press'>, email: string) => {
    await page.type('email', email);
    await page.press('続ける');
    await page.see(`${email} に6桁の確認コードを送りました`);
    await page.type('code', codes.get(email) ?? '');
    await page.press('ログイン');
  };
  /** 登録まで済ませた開発者の画面。 */
  const developer = async () => {
    const browser = device();
    const page = await browser.openConsole();
    const email = `${randomUUID()}@example.com`;
    await logIn(page, email);
    await page.see('開発者として登録する');
    await page.type('name', 'きのこ');
    await page.press('登録する');
    await page.see('ゲームを登録');
    return { browser, page, email };
  };
  return { ...h, app, device, logIn, developer };
}

describe('開発者の管理画面', () => {
  test('TC-89-03: 登録の画面に規約への同意とリンクが出て、登録したときだけ、開発者としての同意が残る', async () => {
    const { device, logIn, db, core } = await service();
    const page = await device().openConsole();
    const email = `${randomUUID()}@example.com`;
    await logIn(page, email);
    expect(await page.see('開発者として登録する')).toContain('利用規約に同意して登録します');
    const link = page.document.querySelector<HTMLAnchorElement>('main a[target=_blank]');
    expect([link?.textContent, link?.getAttribute('href')]).toEqual(['利用規約', '/terms']);
    const user = await db.query.users.findFirst({ where: eq(schema.users.email, email) });
    const agreed = async () => {
      const rows = await db
        .select()
        .from(consents)
        .where(eq(consents.userId, user?.id ?? ''));
      return rows.map(({ role, version }) => `${role} ${version}`).sort();
    };
    expect(await agreed()).toEqual([`member ${TERMS_VERSION}`]);

    await page.type('name', 'きのこ');
    await core.switchService('signups', false, by());
    await page.press('登録する');
    await page.see('新しい登録を止めています');
    expect(await agreed()).toHaveLength(1);
    await core.switchService('signups', true, by());
    await page.press('登録する');
    await page.see('ゲームを登録');
    expect(await agreed()).toEqual([`developer ${TERMS_VERSION}`, `member ${TERMS_VERSION}`]);

    // 前から登録している人は、登録の画面を見ていないので、新しい版の分は書き足さない。
    const next = await createHarness({ db, termsVersion: '2099-01-01' });
    onTestFinished(next.close);
    await next.core.registerDeveloper(user?.id ?? '', 'きのこ');
    expect(await agreed()).toHaveLength(2);
  });

  test('TC-CON-01: 登録、ゲーム、ガチャの登録から、出てきた2行でのテスト購入まで進める', async () => {
    const { app, device, developer, logIn } = await service();
    const { browser, page } = await developer();
    await page.type('name', 'きのこ農園');
    await page.press('ゲームを登録する');
    await page.press('自分で商品を登録する');

    await page.see('商品を追加');
    await page.type('name', 'きのこガチャ');
    await page.type('content-name', '茶色いきのこ', 0);
    await page.type('content-name', '金のきのこ', 1);
    // 1回10円は50円に届かないので、まとめ引きになる。
    const preview = await page.see('30回引く（300円）');
    expect(preview).toContain('5回50円10回100円30回300円');
    expect(preview).toContain('合計 100%');
    await page.press('保存して、組み込み方を見る');

    await page.see('きのこガチャをゲームに組み込む');
    expect(await page.see('まだテスト購入がありません')).toContain("gameShop.gacha('gacha-1')");
    await page.press('コピー');
    await page.wait(() => expect(page.copied).toHaveLength(1));
    const [request, url] = page.copied[0]?.split('\n') ?? [];
    expect(request).toContain('このゲームに課金を付けてください');
    expect(await (await app.request(url ?? '')).text()).toContain("gameShop.gacha('gacha-1')");
    await page.press('説明を丸ごとコピー');
    await page.wait(() => expect(page.copied[1]).toContain("gameShop.gacha('gacha-1')"));
    await page.press('英語版をコピー');
    await page.wait(() => expect(page.copied[2]).toContain('# Add purchases to the game'));
    const [tag, call] = [...page.document.querySelectorAll('.code:not(.ai) pre')].map(
      (block) => block.textContent,
    );

    // 出てきた1行と呼び出しだけを、素のゲームに足す。
    const player = await device().openGame(
      `<p id="log"></p><button id="draw">引く</button>${tag ?? ''}
       <script>draw.onclick = async () => { ${call ?? ''}
         log.textContent = got.length; };</script>`,
      'http://localhost:5173/',
    );
    player.click('#draw');
    await logIn(player, `${randomUUID()}@example.com`);
    await player.see('茶色いきのこ');
    await player.choose('5回');
    await player.press('5回引く（50円）');
    await player.press('ゲームに戻る');
    await player.wait(() => expect(player.document.querySelector('#log')?.textContent).toBe('5'));

    await page.press('もう一度確認する');
    await page.see('組み込みが完了しています');
    expect(browser.errors).toEqual([]);
  });

  test('TC-CON-02: 1行を入れる前は直し方が出て、入れると確かめられる', async () => {
    const { developer, setPages } = await service();
    const { page } = await developer();
    let html = '<title>ゲーム</title>';
    setPages(() => Promise.resolve(html));
    await page.type('name', 'きのこ農園');
    await page.type('url', 'https://me.example/kinoko/');
    await page.choose('外部の課金を付けてよい');
    await page.press('ゲームを登録する');
    await page.press('ゲームのサイト');
    await page.see('まだ確認できていません');
    await page.press('保存して確認する');
    await page.see('https://me.example/kinoko/ の HTML に');

    // 直すのは AI なので、文をそのまま渡せる。
    await page.press('この文をAIに渡す（コピー）');
    expect(page.copied[0]).toContain('この行を入れて公開してから、もう一度確認してください');

    // 同じ住所なら、規約を確かめたことは、保存しても付いたまま。
    html = page.document.querySelector('pre')?.textContent ?? '';
    await page.press('保存して確認する');
    await page.see('このサイトで購入できます');
    // 住所を変えたら、確かめ直してもらう。知らせは日本語で、画面の中に出る。
    await page.type('url', 'https://other.example/');
    await page.press('保存して確認する');
    await page.see('外部の課金を付けてよいことを確認しました」にチェックを入れてください');
    await page.type('url', 'きのこ');
    await page.press('保存して確認する');
    await page.see('https:// から始まる URL を入力してください');
  });

  test('TC-138-10: ほかの開発者のゲームと同じアドレスなら、サイトの画面で知らせる', async () => {
    const { developer, setPages, core, newUser } = await service();
    const other = { developerId: (await core.registerDeveloper(await newUser(), 'ほかの人')).id };
    const game = await core.createGame(other, { name: '隣のゲーム' });
    setPages(() => Promise.resolve(sdkTag(game.id)));
    await core.putSites(other, game.id, { sites: [`${GAME_ORIGIN}/tonari/`] });
    const { page } = await developer();
    let html = '<title>ゲーム</title>';
    setPages(() => Promise.resolve(html));
    await page.type('name', 'きのこ農園');
    await page.type('url', `${GAME_ORIGIN}/kinoko/`);
    await page.choose('外部の課金を付けてよい');
    await page.press('ゲームを登録する');
    await page.press('ゲームのサイト');
    await page.see('まだ確認できていません');
    html = page.document.querySelector('pre')?.textContent ?? '';
    await page.press('保存して確認する');
    await page.see('ほかの開発者のゲームが、同じアドレスで公開されています');
  });

  test('TC-238-01: AI に渡すのは、頼みごとと URL の2行だけ。URL を作り直すと、前の URL は使えなくなる', async () => {
    const { app, developer } = await service();
    const { page } = await developer();
    await page.type('name', 'きのこ農園');
    await page.press('ゲームを登録する');
    await page.press('自分で商品を登録する');
    await page.choose('買い切り');
    await page.type('name', '第2農園');
    await page.type('price', '300');
    await page.press('保存して、組み込み方を見る');
    await page.see('1. 「コピー」を押す');
    const shown = () => page.document.querySelector('.ai pre')?.textContent?.split('\n') ?? [];
    const before = shown();
    expect(before).toHaveLength(2);
    expect(before[1]).toMatch(/^https?:\/\/[^/]+\/ai\/[0-9A-Za-z]{22}\.txt$/);
    // AI がページを開く機能で、読める長さに収める。
    expect(before[1]?.length).toBeLessThanOrEqual(250);

    await page.press('URLを作り直す');
    await page.see('新しいURLになりました');
    expect(page.document.querySelector('.ai [role=status]')?.textContent).toContain('新しいURL');
    expect(shown()[0]).toBe(before[0]);
    expect(shown()[1]).not.toBe(before[1]);
    expect(await (await app.request(before[1] ?? '')).text()).toContain('使えなくなりました');
    await page.press('コピー');
    await page.wait(() => expect(page.copied).toEqual([shown().join('\n')]));

    // 商品の一覧からも、同じ2行をコピーできる。
    await page.press('商品');
    await page.see('第2農園');
    await page.press('コピー');
    await page.wait(() => expect(page.copied[1]).toBe(page.copied[0]));
  });

  test('TC-238-02: 作り直せる回数を使い切ると、わけが出て、いまの URL はそのまま使える', async () => {
    const { app, core, db, developer } = await service();
    const { page } = await developer();
    await page.type('name', 'きのこ農園');
    await page.press('ゲームを登録する');
    await page.press('自分で商品を登録する');
    await page.choose('買い切り');
    await page.type('name', '第2農園');
    await page.type('price', '300');
    await page.press('保存して、組み込み方を見る');
    await page.see('1. 「コピー」を押す');
    const game = await db.query.games.findFirst({ orderBy: desc(schema.games.createdAt) });
    for (let i = 0; i < 10; i += 1) {
      await core.renewGuide({ developerId: game?.developerId ?? '' }, game?.id ?? '');
    }
    await page.press('もう一度確認する');
    await page.wait(async () => {
      const { url } = await core.viewGuide(game?.developerId ?? '', game?.id ?? '');
      expect(page.document.querySelector('.ai pre')?.textContent).toContain(url);
    });
    const url = page.document.querySelector('.ai pre')?.textContent?.split('\n')[1] ?? '';
    await page.press('URLを作り直す');
    await page.wait(() =>
      expect(page.document.querySelector('.ai [role=alert]')?.textContent).toContain(
        'URLの作り直し',
      ),
    );
    expect(await (await app.request(url)).text()).toContain('第2農園');
  });

  test('TC-238-03: 作り直した返事が届かなくても、使えなくなった URL を見せたままにしない', async () => {
    const { app, core, developer } = await service();
    const { page } = await developer();
    await page.type('name', 'きのこ農園');
    await page.press('ゲームを登録する');
    await page.press('自分で商品を登録する');
    await page.choose('買い切り');
    await page.type('name', '第2農園');
    await page.type('price', '300');
    await page.press('保存して、組み込み方を見る');
    await page.see('1. 「コピー」を押す');
    const url = () => page.document.querySelector('.ai pre')?.textContent?.split('\n')[1] ?? '';
    const before = url();
    const renew = core.renewGuide.bind(core);
    vi.spyOn(core, 'renewGuide').mockImplementationOnce(async (...args) => {
      await renew(...args);
      throw new Error('lost');
    });
    await page.press('URLを作り直す');
    await page.see('新しいURLになりました');
    expect(url()).not.toBe(before);
    expect(await (await app.request(url())).text()).toContain('第2農園');
  });

  test('TC-238-05: 新しくなったか確かめられないときは、URL を見せず、説明を丸ごとコピーする', async () => {
    const { core, developer } = await service();
    const { page } = await developer();
    await page.type('name', 'きのこ農園');
    await page.press('ゲームを登録する');
    await page.press('自分で商品を登録する');
    await page.choose('買い切り');
    await page.type('name', '第2農園');
    await page.type('price', '300');
    await page.press('保存して、組み込み方を見る');
    await page.see('1. 「コピー」を押す');
    const renew = core.renewGuide.bind(core);
    vi.spyOn(core, 'renewGuide').mockImplementationOnce(async (...args) => {
      await renew(...args);
      throw new Error('lost');
    });
    vi.spyOn(core, 'viewGuide').mockRejectedValueOnce(new Error('lost'));
    await page.press('URLを作り直す');
    await page.see('URLが新しくなったかを確かめられませんでした');
    expect(page.document.querySelector<HTMLElement>('.ai pre')?.hidden).toBe(true);
    await page.press('コピー');
    await page.wait(() => expect(page.copied[0]).toContain('# ゲームに課金を付ける'));
  });

  test('TC-238-06: 作り直している間にほかの画面へ移っても、書きかけは消えず、一覧には新しい URL が出る', async () => {
    const { core, db, developer } = await service();
    const { page } = await developer();
    await page.type('name', 'きのこ農園');
    await page.press('ゲームを登録する');
    await page.press('自分で商品を登録する');
    await page.choose('買い切り');
    await page.type('name', '第2農園');
    await page.type('price', '300');
    await page.press('保存して、組み込み方を見る');
    await page.see('1. 「コピー」を押す');
    const game = await db.query.games.findFirst({ orderBy: desc(schema.games.createdAt) });
    const [renew, view] = [core.renewGuide.bind(core), core.viewGuide.bind(core)];
    /** 画面を移ってから、作り直しの返事を届ける。 */
    const renewWhile = async (move: () => Promise<unknown>) => {
      const answer = Promise.withResolvers<undefined>();
      vi.spyOn(core, 'renewGuide').mockImplementationOnce(async (...args) => {
        await answer.promise;
        return renew(...args);
      });
      const before = (await view(game?.developerId ?? '', game?.id ?? '')).url;
      await page.press('URLを作り直す');
      await move();
      answer.resolve(undefined);
      await page.wait(async () =>
        expect((await view(game?.developerId ?? '', game?.id ?? '')).url).not.toBe(before),
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
    };
    await renewWhile(async () => {
      await page.press('編集');
      await page.see('商品を編集');
      await page.type('name', '書きかけの名前');
    });
    expect(page.document.querySelector<HTMLInputElement>('input[name=name]')?.value).toBe(
      '書きかけの名前',
    );

    await page.press('保存して、組み込み方を見る');
    await page.see('書きかけの名前をゲームに組み込む');
    await renewWhile(async () => {
      await page.press('商品');
      await page.see('まだテスト購入');
    });
    await page.press('コピー');
    const { url } = await view(game?.developerId ?? '', game?.id ?? '');
    await page.wait(() => expect(page.copied[0]).toContain(url));
  });

  test('TC-243-01: ゲームを登録すると、商品がなくても、AI に貼る2行をコピーできる。売るものは AI が決める', async () => {
    const { app, core, db, developer } = await service();
    const { page } = await developer();
    await page.type('name', 'きのこ農園');
    await page.press('ゲームを登録する');
    const shown = await page.see('AIに、売るものを決めて付けてもらう');
    expect(shown).toContain('押すまで、売り始めることはありません');
    await page.press('コピー');
    await page.wait(() => expect(page.copied).toHaveLength(1));
    const url = page.copied[0]?.split('\n')[1] ?? '';
    expect(await (await app.request(url)).text()).toContain('## 2. 売るものを決める');
    await page.press('説明を丸ごとコピー');
    await page.wait(() => expect(page.copied[1]).toContain('## 2. 売るものを決める'));
    // 売るものから決める説明は、日本語のものしかない。
    expect(shown).not.toContain('英語版をコピー');

    // 自分で決めたい人は、いままでどおり登録できる。
    await page.press('自分で商品を登録する');
    await page.choose('買い切り');
    await page.type('name', '第2農園');
    await page.type('price', '300');
    await page.press('保存して、組み込み方を見る');
    await page.see('まだテスト購入がありません');
    await page.press('商品');
    const listed = await page.see('販売している商品がすべて入っています');
    expect(listed).not.toContain('売るものを決めて付けてもらう');

    // 全部止めたゲームには、売り直し方を先に見せる。
    const game = await db.query.games.findFirst({ orderBy: desc(schema.games.createdAt) });
    await core.stopProduct({ developerId: game?.developerId ?? '' }, game?.id ?? '', 'grant-1');
    await page.press('ゲームの一覧');
    await page.press('きのこ農園');
    const stopped = await page.see('販売している商品がありません');
    expect(stopped).not.toContain('売るものを決めて付けてもらう');
    await page.press('販売を再開する');
    await page.see('販売している商品がすべて入っています');
  });

  test('TC-243-02: 「この内容で売る」を押してあれば、テスト購入をしていなくても、組み込みが済んだと見せる', async () => {
    const { core, db, developer } = await service();
    const { page } = await developer();
    await page.type('name', 'きのこ農園');
    await page.press('ゲームを登録する');
    await page.press('自分で商品を登録する');
    await page.choose('買い切り');
    await page.type('name', '第2農園');
    await page.type('price', '300');
    await page.press('保存して、組み込み方を見る');
    await page.see('まだテスト購入がありません');
    const game = await db.query.games.findFirst({ orderBy: desc(schema.games.createdAt) });
    await db
      .update(schema.products)
      .set({ confirmedAt: new Date() })
      .where(eq(schema.products.gameId, game?.id ?? ''));
    await page.press('もう一度確認する');
    await page.see('売る内容を確認しました');
    await page.press('ゲームの一覧');
    expect(await page.see('売る内容を確認済み')).not.toContain('テスト購入がまだです');

    // あとから足した商品を確かめてもらうまでは、済んだと見せない。
    const actor = { developerId: game?.developerId ?? '' };
    const product = { name: '第3農園', price: 300 };
    await core.putProduct(actor, game?.id ?? '', 'farm-3', { product });
    await page.press('きのこ農園');
    await page.press('ゲームの一覧');
    await page.see('テスト購入がまだです');
    await core.stopProduct(actor, game?.id ?? '', 'farm-3');
    await page.press('きのこ農園');
    await page.press('ゲームの一覧');
    await page.see('売る内容を確認済み');
  });

  test('TC-243-03: 説明を読み込めないときも、商品は自分で登録できる', async () => {
    const { core, developer } = await service();
    const { page } = await developer();
    vi.spyOn(core, 'viewGuide').mockRejectedValueOnce(new Error('lost'));
    await page.type('name', 'きのこ農園');
    await page.press('ゲームを登録する');
    await page.see('AIに渡す説明を読み込めませんでした');
    await page.press('自分で商品を登録する');
    await page.see('商品を追加');
    // ログインの期限が切れたときは、もう一度ログインしてもらう。
    const gone = { ja: '期限が切れました', en: 'expired' };
    vi.spyOn(core, 'viewGuide').mockRejectedValueOnce(new ServiceError('unauthorized', gone));
    await page.press('やめる');
    await page.see('メールアドレス');
  });

  test('TC-238-04: 販売が止まっている間は、URL の代わりに、説明を丸ごとコピーする', async () => {
    const { core, db, developer } = await service();
    const { page } = await developer();
    await page.type('name', 'きのこ農園');
    await page.press('ゲームを登録する');
    await page.press('自分で商品を登録する');
    await page.choose('買い切り');
    await page.type('name', '第2農園');
    await page.type('price', '300');
    await page.press('保存して、組み込み方を見る');
    await page.see('1. 「コピー」を押す');
    const game = await db.query.games.findFirst({ orderBy: desc(schema.games.createdAt) });
    await core.stopSales(game?.id ?? '', by());
    await page.press('もう一度確認する');
    expect(await page.see('販売が止まっている間は')).not.toContain('/ai/');
    await page.press('コピー');
    await page.wait(() => expect(page.copied[0]).toContain('# ゲームに課金を付ける'));
    await page.press('商品');
    await page.see('ゲーム全体が停止中');
    await page.press('コピー');
    await page.wait(() => expect(page.copied[1]).toBe(page.copied[0]));
  });

  test('TC-237-06: 使えない名前は理由を出し、「この名前にする」で直して、そのまま保存できる', async () => {
    const { developer } = await service();
    const { page } = await developer();
    await page.type('name', 'Mr.Cat');
    await page.press('ゲームを登録する');
    await page.see(
      '「Mr.Cat」は、サイトのアドレスと同じ形なので使えません。「Mr・Cat」なら使えます',
    );
    await page.type('name', '猫先生');
    await page.press('この名前にする');
    const name = page.document.querySelector<HTMLInputElement>('input[name=name]');
    expect(name?.value).toBe('猫先生');
    await page.type('name', 'Mr.Cat');
    await page.press('ゲームを登録する');
    await page.see('「Mr・Cat」なら使えます');
    await page.press('この名前にする');
    expect(page.document.activeElement).toBe(name);
    expect(page.document.querySelector('.name-offer')).toBeNull();
    expect(page.document.querySelector('[role=alert]')?.textContent).toBe('');
    await page.press('ゲームを登録する');
    await page.press('自分で商品を登録する');

    await page.see('商品を追加');
    await page.type('name', '猫のガチャ');
    await page.type('content-name', 'Mr.Cat', 0);
    await page.type('content-name', 'https://a', 1);
    await page.press('保存して、組み込み方を見る');
    await page.see('「Mr・Cat」なら使えます');
    await page.press('この名前にする');
    await page.see('名前にURLは入れられません（https://a）');
    await page.type('content-name', '赤いきのこ', 1);
    await page.press('保存して、組み込み方を見る');
    await page.see('猫のガチャをゲームに組み込む');
  });

  test('TC-CON-03: アンロックを作り、値段を変え、販売を止められる', async () => {
    const { developer, app } = await service();
    const { page } = await developer();
    await page.type('name', 'きのこ農園');
    await page.press('ゲームを登録する');
    await page.press('自分で商品を登録する');
    await page.choose('買い切り');
    await page.type('name', '第2農園');
    await page.type('id', 'farm-2');
    await page.type('price', '49');
    await page.press('保存して、組み込み方を見る');
    await page.see('50円以上にしてください');
    await page.type('price', '300');
    await page.press('保存して、組み込み方を見る');
    await page.see("gameShop.buy('farm-2')");

    const gameId = /data-game="([^"]+)"/.exec(await page.see('data-game'))?.[1] ?? '';
    const selling = async () =>
      (await (await app.request(`${SERVICE_URL}/v1/games/${gameId}/products`)).json()) as {
        products: unknown[];
      };
    await page.press('編集');
    await page.see('商品を編集');
    await page.type('price', '500');
    await page.press('保存して、組み込み方を見る');
    await page.see('第2農園をゲームに組み込む');
    expect(await selling()).toMatchObject({ products: [{ id: 'farm-2', price: 500 }] });

    await page.press('編集');
    await page.press('販売を止める');
    expect((await selling()).products).toHaveLength(1);
    await page.press('本当に止める（買った人は使い続けられます。あとで再開もできます）');
    // 止めた商品も一覧に残り、同じ内容でまた売れる。
    await page.see('停止中');
    expect((await selling()).products).toEqual([]);
    await page.press('販売を再開する');
    await page.see('販売中');
    expect(await selling()).toMatchObject({ products: [{ id: 'farm-2', price: 500 }] });
  });

  test('TC-183-02: 商品を追加する画面では、売れないものを見せ、わけは開いたときだけ出す', async () => {
    const { developer } = await service();
    const { page } = await developer();
    await page.type('name', 'きのこ農園');
    await page.press('ゲームを登録する');
    await page.press('自分で商品を登録する');
    await page.see('対戦や順位に影響するものは販売できません');
    const caution = page.document.querySelector('.caution');
    const why = caution?.querySelector('details');
    expect(why?.open).toBe(false);
    expect(why?.querySelector('summary')?.textContent).toBe('理由と、できる対策');
    expect(why?.textContent).toContain('改造');
    // 開かなくても見えるのは、決まりだけ。
    why?.remove();
    expect(caution?.textContent).toBe('対戦や順位に影響するものは販売できません');
    expect(page.document.querySelector('main')?.textContent).not.toContain('改造');
  });

  test('TC-CON-04: 合計が100%でないガチャと、使っている ID は、理由を出して保存しない', async () => {
    const { developer } = await service();
    const { page } = await developer();
    await page.type('name', 'きのこ農園');
    await page.press('ゲームを登録する');
    await page.press('自分で商品を登録する');
    await page.see('商品を追加');
    await page.type('name', 'ガチャ');
    await page.type('content-name', '<img src=x onerror=alert(1)>', 0);
    await page.type('content-name', '金', 1);
    await page.type('percent', '89.9', 0);
    expect(await page.see('合計 99.9%')).toContain('<img src=x');
    await page.press('保存して、組み込み方を見る');
    await page.see('提供割合の合計を100%にしてください');
    await page.type('percent', '90', 0);
    await page.press('保存して、組み込み方を見る');
    await page.see('ガチャをゲームに組み込む');

    await page.press('商品');
    await page.press('追加');
    await page.see('商品を追加');
    await page.type('name', '別のガチャ');
    await page.type('id', 'gacha-1');
    await page.type('content-name', '銀', 0);
    await page.type('content-name', '金', 1);
    await page.press('保存して、組み込み方を見る');
    await page.see('gacha-1 は別の商品で使っています');
  });

  test('TC-CON-05: ログアウトするとログインの画面に戻り、他人のゲームは住所を知っていても開けない', async () => {
    const { developer, logIn } = await service();
    const first = await developer();
    await first.page.type('name', 'きのこ農園');
    await first.page.press('ゲームを登録する');
    await first.page.press('自分で商品を登録する');
    await first.page.see('商品を追加');
    const address = first.page.document.location.hash;

    const second = await developer();
    second.page.document.location.hash = address;
    await second.page.see('このゲームは見つかりません');

    await first.page.press('ログアウト');
    await logIn(first.page, `${randomUUID()}@example.com`);
    await first.page.see('開発者として登録する');
  });

  test('TC-CON-07: 振込先を登録すると、公開したサイトで売れるようになる', async () => {
    const { developer } = await service();
    const { browser, page } = await developer();
    await page.press('販売と振込');
    const before = await page.see('まだ販売を始めていません');
    expect(before).toContain('まだ振込はありません');
    await page.press('振込先を登録する');
    await page.see('動作を確認できた商品を販売できます');
    expect(browser.errors).toEqual([]);
  });

  test('TC-CON-08: 売れると、今月の売上、受け取り分、上限までの残りが出る', async () => {
    const t = await service({ monthlySalesSteps: [30_000], stopSalesAfterReports: 2 });
    const { page, email } = await t.developer();
    await page.press('販売と振込');
    await page.see('今月の売上はまだありません');
    const [row] = await t.db
      .select({ developerId: schema.developers.id })
      .from(schema.developers)
      .innerJoin(schema.users, eq(schema.users.id, schema.developers.userId))
      .where(eq(schema.users.email, email));
    const actor = { developerId: row?.developerId ?? '' };
    const game = await t.core.createGame(actor, { name: 'きのこ農園' });
    await t.core.putSites(actor, game.id, { sites: [`${GAME_ORIGIN}/my-game/`] });
    const products = {
      stage2: { name: 'ステージ2', price: 300 },
      gacha: { name: '武器ガチャ', prices: { 5: 50 }, odds: { sword: 10, shield: 90 } },
    };
    await t.core.putCatalog(actor, game.id, { items: catalog.items, products });
    await t.core.startSelling(actor, 'JP');
    const player = await t.newPlayer(game.id);
    await t.buy(player, 'stage2');
    await t.buy(player, 'gacha', { draws: 5 });
    await t.buy(await t.newPlayer(game.id, undefined, 'http://localhost:5173'), 'stage2');
    // 名前を変えても、同じ商品としてまとめる。
    products.stage2.name = '第2ステージ';
    await t.core.putCatalog(actor, game.id, { items: catalog.items, products });
    await t.buy(await t.newPlayer(game.id), 'stage2');

    await page.press('ゲームの一覧');
    await page.press('販売と振込');
    const shown = await page.see('第2ステージ');
    // 300円を2件と50円。8割は520円。
    for (const part of ['売れた額650円', '受け取り分520円', '上限までの残り29,350円']) {
      expect(shown).toContain(part);
    }
    expect(shown).toContain('第2ステージきのこ農園2件600円');
    expect(shown).toContain('武器ガチャきのこ農園1件50円');
    expect(shown).not.toContain('ステージ2');
  });

  test('TC-261-04: 月の上限と、上がる条件を見せる。最後の段では、問い合わせ先を出す', async () => {
    const t = await service({ monthlySalesSteps: [30_000, 60_000], stopSalesAfterReports: 2 });
    const { page, email } = await t.developer();
    await page.press('販売と振込');
    const first = await page.see('1か月に売れるのは');
    expect(first).toContain('30,000円まで');
    expect(first).toContain('申し立てや警告が届いていなければ、上限が上がります');
    const [row] = await t.db
      .select({ userId: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.email, email));
    await t.db
      .update(schema.developers)
      .set({ monthlySalesLimit: 60_000 })
      .where(eq(schema.developers.userId, row?.userId ?? ''));
    await page.press('ゲームの一覧');
    await page.press('販売と振込');
    const last = await page.see('もっと売りたいときの問い合わせ先: help@pay.test');
    expect(last).toContain('60,000円まで');
    expect(last).not.toContain('上限が上がります');
  });

  test('TC-CON-11: 運営が販売を止めると、一覧、ゲームの画面、販売と振込に、わけと問い合わせ先が出る', async () => {
    const t = await service();
    const { page, email } = await t.developer();
    const [row] = await t.db
      .select({ developerId: schema.developers.id })
      .from(schema.developers)
      .innerJoin(schema.users, eq(schema.users.id, schema.developers.userId))
      .where(eq(schema.users.email, email));
    const actor = { developerId: row?.developerId ?? '' };
    const game = await t.core.createGame(actor, { name: 'きのこ農園' });
    const product = { stage2: { name: 'ステージ2', price: 300 } };
    await t.core.putCatalog(actor, game.id, { items: catalog.items, products: product });
    await t.core.startSelling(actor, 'JP');
    await page.press('販売と振込');
    await page.see('動作を確認できた商品を販売できます');
    await t.core.stopSales(game.id, by('社内のメモ'));

    const reload = async (place: string) => {
      await page.press('ゲームの一覧');
      await page.press(place);
    };
    await reload('販売と振込');
    const selling = await page.see('販売を止めています');
    expect(selling).toContain('「きのこ農園」: 確認のため、運営が止めました');
    expect(selling).toContain('help@pay.test');
    expect(selling).not.toContain('販売できます');
    expect(selling).not.toContain('社内のメモ');
    await page.press('ゲームの一覧');
    await page.see('停止中');
    await page.press('きのこ農園');
    const own = await page.see('ゲーム全体が停止中');
    expect(own).toContain('販売を止めています');
    expect(own).not.toContain('販売中');

    // 止まっていないゲームが別にあれば、そちらは売れると分かる。
    await t.core.createGame(actor, { name: '2本目' });
    await reload('販売と振込');
    expect(await page.see('ほかのゲームは販売できます')).toContain('「きのこ農園」');
    await t.core.resumeSales(game.id, by());
    await reload('販売と振込');
    await page.wait(() => {
      const shown = page.document.querySelector('main')?.textContent ?? '';
      expect(shown).toContain('動作を確認できた商品を販売できます');
      expect(shown).not.toContain('ほかのゲームは');
    });
    expect(await page.see('販売できます')).not.toContain('販売を止めています');
  });

  test('TC-CON-12: 振り込んだあとに返金があると、マイナスのわけが出る', async () => {
    const t = await service();
    const { page, email } = await t.developer();
    const [row] = await t.db
      .select({ developerId: schema.developers.id })
      .from(schema.developers)
      .innerJoin(schema.users, eq(schema.users.id, schema.developers.userId))
      .where(eq(schema.users.email, email));
    const actor = { developerId: row?.developerId ?? '' };
    const game = await t.core.createGame(actor, { name: 'きのこ農園' });
    await t.core.putSites(actor, game.id, { sites: [`${GAME_ORIGIN}/my-game/`] });
    await t.core.putCatalog(actor, game.id, {
      ...{ items: catalog.items, products: { castle: { name: 'お城', price: 10_000 } } },
    });
    await t.core.startSelling(actor, 'JP');
    const order = await t.buy(await t.newPlayer(game.id), 'castle');
    await t.db
      .update(schema.orders)
      .set({ paidAt: new Date('2026-01-10T03:00:00Z') })
      .where(eq(schema.orders.id, order.id));
    await t.core.settlePayouts(new Date('2026-02-28T03:00:00Z'));
    await page.press('販売と振込');
    expect(await page.see('今月の売上')).not.toContain('返金した分です');
    await t.refund(order.id, 10_000);
    await page.press('ゲームの一覧');
    await page.press('販売と振込');
    expect(await page.see('返金した分です。次の振込から差し引きます')).toContain('-8,000円');
  });

  test('TC-CON-13: 登録の前にお金の条件が出て、やめると残りの額が分かり、もう一度始められる', async () => {
    const t = await service();
    const { page, email } = await t.developer();
    await page.press('販売と振込');
    const before = await page.see('振込先を登録する');
    for (const part of ['売れた額の80%', '5,000円になるまで', '450円と、振り込む額の0.25%']) {
      expect(before).toContain(part);
    }
    expect(before).not.toContain('すべてのゲームで、新しい購入ができなくなります');
    // 同じ条件を、1つの画面に2回は出さない。
    expect(before.split('売れた額の80%')).toHaveLength(2);
    const [row] = await t.db
      .select({ developerId: schema.developers.id })
      .from(schema.developers)
      .innerJoin(schema.users, eq(schema.users.id, schema.developers.userId))
      .where(eq(schema.users.email, email));
    const actor = { developerId: row?.developerId ?? '' };
    const game = await t.core.createGame(actor, { name: 'きのこ農園' });
    await t.core.putSites(actor, game.id, { sites: [`${GAME_ORIGIN}/my-game/`] });
    await t.core.putCatalog(actor, game.id, {
      ...{ items: catalog.items, products: { castle: { name: 'お城', price: 3_750 } } },
    });
    await t.core.startSelling(actor, 'JP');
    await t.buy(await t.newPlayer(game.id), 'castle');
    await page.press('ゲームの一覧');
    await page.press('販売と振込');
    const open = await page.see('残りの3,000円から振込の費用を引いた2,543円');
    expect(open).toMatch(/2,543円を、\d{4}年\d{1,2}月\d{1,2}日に振り込む予定です/);
    expect(open).toContain('あと2,000円で振込の対象になります');
    expect(page.document.querySelector('.closing .caution')).toBeNull();
    await page.press('販売をやめる');
    expect((await t.core.viewSeller(actor.developerId)).closed).toBe(false);
    await page.press('本当にやめる（あとで再開もできます）');
    const closed = await page.see('販売をやめています');
    expect(closed).toContain('2,543円');
    expect(closed).not.toContain('販売できます');
    await page.press('ゲームの一覧');
    await page.press('きのこ農園');
    expect(await page.see('再開は「販売と振込」の画面でできます')).not.toContain('販売中');
    await page.press('販売と振込');
    await page.press('販売を再開する');
    await page.see('動作を確認できた商品を販売できます');
  });

  test('TC-CON-14: 残りが振込の費用に届かないときは、やめる前もあとも目立つ所で知らせる', async () => {
    const t = await service();
    const { page, email } = await t.developer();
    const [row] = await t.db
      .select({ developerId: schema.developers.id })
      .from(schema.developers)
      .innerJoin(schema.users, eq(schema.users.id, schema.developers.userId))
      .where(eq(schema.users.email, email));
    const actor = { developerId: row?.developerId ?? '' };
    const game = await t.core.createGame(actor, { name: 'きのこ農園' });
    await t.core.putSites(actor, game.id, { sites: [`${GAME_ORIGIN}/my-game/`] });
    await t.core.putCatalog(actor, game.id, {
      ...{ items: catalog.items, products: { tree: { name: '木', price: 564 } } },
    });
    await t.core.startSelling(actor, 'JP');
    await t.buy(await t.newPlayer(game.id), 'tree');
    await page.press('販売と振込');
    const caution = () => page.document.querySelector('.caution')?.textContent;
    await page.wait(() => expect(caution()).toContain('残りの451円は振り込まれません'));
    await page.press('販売をやめる');
    await page.press('本当にやめる（残りの451円は振り込まれません）');
    await page.see('販売を再開する');
    expect(caution()).toContain('再開すると、続きからたまります');
  });

  test('TC-CON-09: ログインの画面に押しても戻れない「やめる」はなく、足りない所は日本語で出る', async () => {
    const { device } = await service();
    const page = await device().openConsole();
    const shown = await page.see('ログインまたは会員登録');
    expect(shown).not.toContain('やめる');
    expect(shown).not.toContain('販売と振込');
    await page.press('続ける');
    await page.see('「メールアドレス」を入力してください');
    await page.type('email', 'kinoko');
    await page.press('続ける');
    await page.see('メールアドレスの形式が正しくありません');
  });

  test('TC-CON-10: 売れない値段では、いくらから売れるかが出る', async () => {
    const { developer } = await service();
    const { page } = await developer();
    await page.type('name', 'きのこ農園');
    await page.press('ゲームを登録する');
    await page.press('自分で商品を登録する');
    await page.see('商品を追加');
    await page.type('name', 'ガチャ');
    await page.type('content-name', '銀', 0);
    await page.type('content-name', '金', 1);
    await page.type('price', '1');
    await page.press('保存して、組み込み方を見る');
    await page.wait(() =>
      expect(page.document.querySelector('form [role=alert]')?.textContent).toBe(
        '1回2円から設定できます',
      ),
    );
    await page.type('price', '');
    await page.press('保存して、組み込み方を見る');
    await page.see('「1回の価格（円）」を入力してください');
  });
});

test.each([
  [10, [5, 10, 30]],
  [1, []],
  [2, [30]],
  [49, [5, 10, 30]],
  [50, [1, 5, 10, 30]],
  [10_000, [1, 5, 10]],
  [10.5, []],
  [0, []],
])('TC-CON-06: 1回%i円なら、%j 回で売る', (single, draws) => {
  const options = drawOptions(single, 50);
  expect(options.map((o) => o.draws)).toEqual(draws);
  expect(options.every((o) => o.price === single * o.draws)).toBe(true);
});

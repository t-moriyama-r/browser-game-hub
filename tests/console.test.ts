/** 初めての人が、運営の手を借りずに、登録からテスト購入まで進めるか。 */
import { randomUUID } from 'node:crypto';
import { describe, expect, onTestFinished, test } from 'vitest';
import { drawOptions } from '../apps/console/src/draws.ts';
import { createHarness, SERVICE_URL } from './support/harness.ts';
import { CardPayments, createService } from './support/service.ts';

async function service() {
  const h = await createHarness({
    providers: [new CardPayments({ secret: 'test-secret', minimumAmount: 50 })],
    coins: null,
  });
  onTestFinished(h.close);
  const { device, codes, app } = createService(h);
  type Screen = Awaited<ReturnType<ReturnType<typeof device>['openConsole']>>;

  const logIn = async (page: Pick<Screen, 'see' | 'type' | 'press'>, email: string) => {
    await page.type('email', email);
    await page.press('続ける');
    await page.see(`${email} に送りました`);
    await page.type('code', codes.get(email) ?? '');
    await page.press('ログイン');
  };
  /** 登録まで済ませた開発者の画面。 */
  const developer = async () => {
    const browser = device();
    const page = await browser.openConsole();
    await logIn(page, `${randomUUID()}@example.com`);
    await page.see('開発者として登録する');
    await page.type('name', 'きのこ');
    await page.press('登録する');
    await page.see('ゲームを登録');
    return { browser, page };
  };
  return { ...h, app, device, logIn, developer };
}

describe('開発者の管理画面', () => {
  test('TC-CON-01: 登録、ゲーム、ガチャの登録から、出てきた2行でのテスト購入まで進める', async () => {
    const { device, developer, logIn } = await service();
    const { browser, page } = await developer();
    await page.type('name', 'きのこ農園');
    await page.press('保存して課金要素を作る');

    await page.see('課金要素を追加');
    await page.type('name', 'きのこガチャ');
    await page.type('content-name', '茶色いきのこ', 0);
    await page.type('content-name', '金のきのこ', 1);
    // 1回10円は50円に届かないので、まとめ引きになる。
    const preview = await page.see('30回引く（300円）');
    expect(preview).toContain('5回50円10回100円30回300円');
    expect(preview).toContain('合計 100%');
    await page.press('保存してコードを見る');

    await page.see('きのこガチャをゲームに付ける');
    expect(await page.see('まだテスト購入がありません')).toContain("hub.gacha('gacha-1')");
    await page.press('AIに渡す説明をコピー');
    await page.wait(() => expect(page.copied[0]).toContain("hub.gacha('gacha-1')"));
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

    await page.press('もう一度確かめる');
    await page.see('組み込みできています');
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
    await page.press('保存して課金要素を作る');
    await page.press('ゲームのサイト');
    await page.see('まだ確かめられていません');
    await page.choose('外部の課金を付けてよい');
    await page.press('保存して確かめる');
    await page.see('https://me.example/kinoko/ の HTML に');

    html = page.document.querySelector('pre')?.textContent ?? '';
    await page.choose('外部の課金を付けてよい');
    await page.press('保存して確かめる');
    await page.see('このサイトで買えます');
  });

  test('TC-CON-03: アンロックを作り、値段を変え、販売を止められる', async () => {
    const { developer, app } = await service();
    const { page } = await developer();
    await page.type('name', 'きのこ農園');
    await page.press('保存して課金要素を作る');
    await page.choose('アンロック');
    await page.type('name', '第2農園');
    await page.type('id', 'farm-2');
    await page.type('price', '49');
    await page.press('保存してコードを見る');
    await page.see('50円以上にしてください');
    await page.type('price', '300');
    await page.press('保存してコードを見る');
    await page.see("hub.buy('farm-2')");

    const gameId = /data-game="([^"]+)"/.exec(await page.see('data-game'))?.[1] ?? '';
    const selling = async () =>
      (await (await app.request(`${SERVICE_URL}/v1/games/${gameId}/products`)).json()) as {
        products: unknown[];
      };
    await page.press('編集');
    await page.see('課金要素を編集');
    await page.type('price', '500');
    await page.press('保存してコードを見る');
    await page.see('第2農園をゲームに付ける');
    expect(await selling()).toMatchObject({ products: [{ id: 'farm-2', price: 500 }] });

    await page.press('編集');
    await page.press('販売を止める');
    expect((await selling()).products).toHaveLength(1);
    await page.press('本当に止める（買った人は使い続けられます）');
    await page.see('まだ課金要素がありません');
    expect((await selling()).products).toEqual([]);
  });

  test('TC-CON-04: 合計が100%でないガチャと、使っている ID は、理由を出して保存しない', async () => {
    const { developer } = await service();
    const { page } = await developer();
    await page.type('name', 'きのこ農園');
    await page.press('保存して課金要素を作る');
    await page.see('課金要素を追加');
    await page.type('name', 'ガチャ');
    await page.type('content-name', '<img src=x onerror=alert(1)>', 0);
    await page.type('content-name', '金', 1);
    await page.type('percent', '89.9', 0);
    expect(await page.see('合計 99.9%')).toContain('<img src=x');
    await page.press('保存してコードを見る');
    await page.see('提供割合の合計を100%にしてください');
    await page.type('percent', '90', 0);
    await page.press('保存してコードを見る');
    await page.see('ガチャをゲームに付ける');

    await page.press('課金要素');
    await page.press('追加');
    await page.see('課金要素を追加');
    await page.type('name', '別のガチャ');
    await page.type('id', 'gacha-1');
    await page.type('content-name', '銀', 0);
    await page.type('content-name', '金', 1);
    await page.press('保存してコードを見る');
    await page.see('gacha-1 は、もう別の課金要素で使っています');
  });

  test('TC-CON-05: ログアウトするとログインの画面に戻り、他人のゲームは住所を知っていても開けない', async () => {
    const { developer, logIn } = await service();
    const first = await developer();
    await first.page.type('name', 'きのこ農園');
    await first.page.press('保存して課金要素を作る');
    await first.page.see('課金要素を追加');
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
    await page.see('本物のお金で売れます');
    expect(browser.errors).toEqual([]);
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

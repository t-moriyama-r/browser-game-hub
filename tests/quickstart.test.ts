/** ゲームのページに SDK の1行と呼び出しだけがある状態から、遊ぶ人がする順に最後まで通す。 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, expect, onTestFinished, test } from 'vitest';
import type { CatalogInput } from '@game-api/contracts';
import { createHarness, GAME_ORIGIN, SERVICE_URL } from './support/harness.ts';
import { CardPayments, createService } from './support/service.ts';

const example = (name: string) =>
  readFile(new URL(`../examples/gacha-game/${name}`, import.meta.url), 'utf8');
const catalog = JSON.parse(await example('catalog.json')) as CatalogInput;
const newEmail = () => `${randomUUID()}@example.com`;

/** 日本の今日から数えて、ちょうど years 年前の日付。days を足すと、その日より若くなる。 */
function bornAgo(years: number, days = 0): string {
  const day = new Date(Date.now() + 9 * 60 * 60 * 1000);
  day.setUTCDate(day.getUTCDate() + days);
  day.setUTCFullYear(day.getUTCFullYear() - years);
  return day.toISOString().slice(0, 10);
}

async function shop() {
  // 最初の版と同じ設定。コインは使わない。
  const h = await createHarness({
    providers: [new CardPayments({ secret: 'test-secret', minimumAmount: 50 })],
    coins: null,
  });
  onTestFinished(h.close);
  const service = createService(h);
  const { game } = await h.newGame(catalog);
  const html = (await example('index.html'))
    .replace('YOUR_GAME_ID', game.id)
    .replace('http://localhost:8787', SERVICE_URL);

  /** メールアドレスを入れて、届いた番号でログインする。 */
  const signIn = async (page: Page, email: string) => {
    await page.see('ログインか会員登録');
    await page.type('email', email);
    await page.press('続ける');
    await page.see(`${email} に送りました`);
    await page.type('code', service.codes.get(email) ?? '');
    await page.press('ログイン');
  };
  return { ...h, ...service, game, html, signIn };
}
type Page = Awaited<ReturnType<ReturnType<ReturnType<typeof createService>['device']>['openGame']>>;

const log = (page: Page) => page.document.querySelector('#log')?.textContent;

describe('1行の読み込みから購入まで', () => {
  test('TC-QST-01: 会員登録、年齢の確認、支払いを済ませると使え、別の端末でも戻る', async () => {
    const { device, html, signIn } = await shop();
    const email = newEmail();
    const phone = device();
    const page = await phone.openGame(html, `${GAME_ORIGIN}/my-game/`);

    page.click('#stage2');
    await signIn(page, email);
    const screen = await page.see('300円で買う');
    for (const shown of [
      'ステージ2',
      '税込',
      'すぐ使え',
      '返金と販売者について',
      'このゲーム専用の番号',
    ]) {
      expect(screen).toContain(shown);
    }
    expect(screen).not.toContain('お金は動きません');
    expect(screen).not.toContain('コイン');
    await page.press('300円で買う');
    await page.see('生年月日を入れる');
    await page.type('birthDate', bornAgo(18));
    await page.press('続ける');
    await page.press('カードで支払う');
    await page.see('「ステージ2」が使えるようになりました');
    expect(log(page)).toBe('');
    await page.press('ゲームに戻る');
    await page.closed();
    await page.wait(() => expect(log(page)).toBe('ステージ2へようこそ'));

    // ガチャ。2回目なので、ログインも年齢も聞かれない。
    page.click('#gacha');
    expect(await page.see('提供割合')).toContain('剣10%');
    await page.choose('10回');
    await page.press('10回引く（100円）');
    await page.press('カードで支払う');
    await page.see('10回の結果');
    await page.press('ゲームに戻る');
    await page.wait(() => expect(log(page)?.split('、')).toHaveLength(10));

    // 同じ端末で開き直す。画面は出ない。
    page.leave();
    const again = await phone.openGame(html, `${GAME_ORIGIN}/my-game/`);
    await again.wait(() => expect(log(again)).toContain('ステージ2×1'));

    // 別の端末。何も持っていない状態から、「買ったものを戻す」で戻る。
    const laptop = device();
    const restoring = html.replace(
      '<p id="log">',
      '<button id="restore" onclick="hub.restore().then((items) => { log.textContent = items.map((i) => i.name).join() })"></button><p id="log">',
    );
    const other = await laptop.openGame(restoring, `${GAME_ORIGIN}/my-game/`);
    expect(log(other)).toBe('');
    other.click('#restore');
    await signIn(other, email);
    expect(await other.see('種類あります')).toContain('ステージ2');
    await other.press('戻す');
    await other.closed();
    await other.wait(() => expect(log(other)).toContain('ステージ2'));
    expect([...phone.errors, ...laptop.errors]).toEqual([]);
  });

  test('TC-QST-02: 手元で開いたゲームでは、お金も生年月日も使わずに試せる', async () => {
    const { device, html, signIn } = await shop();
    const page = await device().openGame(html, 'http://localhost:3000/');
    page.click('#stage2');
    await signIn(page, newEmail());
    expect(await page.see('300円で買う')).toContain('テスト お金は動きません');
    await page.press('300円で買う');
    await page.see('使えるようになりました');
    await page.press('ゲームに戻る');
    await page.wait(() => expect(log(page)).toBe('ステージ2へようこそ'));
  });

  test('TC-QST-03: 18歳の誕生日の前日では買えず、理由が画面に出て、何も渡らない', async () => {
    const { device, html, signIn } = await shop();
    const page = await device().openGame(html, `${GAME_ORIGIN}/my-game/`);
    page.click('#stage2');
    await signIn(page, newEmail());
    await page.press('300円で買う');
    await page.type('birthDate', bornAgo(18, 1));
    await page.press('続ける');
    await page.see('購入できるのは18歳からです');
    await page.press('キャンセル');
    await page.closed();
    expect(log(page)).toBe('');
  });

  test('TC-QST-04: 支払いの途中でやめると確認に戻り、そのまま買い直せる', async () => {
    const { device, html, signIn } = await shop();
    const page = await device().openGame(html, `${GAME_ORIGIN}/my-game/`);
    page.click('#stage2');
    await signIn(page, newEmail());
    await page.press('300円で買う');
    await page.type('birthDate', '1990-01-01');
    await page.press('続ける');
    await page.press('やめる');
    await page.press('300円で買う');
    await page.press('カードで支払う');
    await page.press('ゲームに戻る');
    await page.wait(() => expect(log(page)).toBe('ステージ2へようこそ'));
  });

  test('TC-QST-05: 番号を間違えると理由が出て、入れ直せる', async () => {
    const { codes, device, html } = await shop();
    const email = newEmail();
    const page = await device().openGame(html, `${GAME_ORIGIN}/my-game/`);
    page.click('#stage2');
    await page.type('email', email);
    await page.press('続ける');
    await page.see('届いた番号を入れる');
    const code = codes.get(email) ?? '';
    await page.type('code', code === '000000' ? '111111' : '000000');
    await page.press('ログイン');
    await page.see('番号が違います');
    await page.type('code', code);
    await page.press('ログイン');
    await page.see('300円で買う');
  });

  test('TC-QST-07: 前の人がログインしたままの端末でも、自分のアカウントに替えて買える', async () => {
    const { device, html, signIn } = await shop();
    const [previous, mine] = [newEmail(), newEmail()];
    const shared = device();
    const before = await shared.openGame(html, 'http://localhost:3000/');
    before.click('#stage2');
    await signIn(before, previous);
    await before.press('キャンセル');
    await before.closed();

    const page = await shared.openGame(html, 'http://localhost:3000/');
    page.click('#stage2');
    await page.see(`${previous} でログインしています`);
    await page.press('別のアカウントを使う');
    await signIn(page, mine);
    await page.see(`${mine} でログインしています`);
    await page.press('300円で買う');
    await page.press('ゲームに戻る');
    await page.wait(() => expect(log(page)).toBe('ステージ2へようこそ'));
  });

  test('TC-QST-08: 手元で試したものは、公開したサイトの「買ったものを戻す」に出ない', async () => {
    const { core, game, newUser } = await shop();
    const user = await newUser();
    const local = 'http://localhost:3000';
    await core.connect(user, game.id, local);
    const input = { gameId: game.id, origin: local, product: 'stage2', payWith: 'direct' } as const;
    const order = await core.createOrder(user, input, randomUUID());
    await core.startCheckout(user, order.id);
    expect(await core.listOwnItems(user, game.id, local)).toHaveLength(1);
    expect(await core.listOwnItems(user, game.id, GAME_ORIGIN)).toEqual([]);
  });

  test('TC-QST-06: 登録していないサイトでは、ログインの画面を出さずに断る', async () => {
    const { device, html, codes } = await shop();
    const page = await device().openGame(html, 'https://copy.example/');
    page.click('#stage2');
    await page.closed();
    expect(codes.size).toBe(0);
    expect(log(page)).toBe('');
  });
});

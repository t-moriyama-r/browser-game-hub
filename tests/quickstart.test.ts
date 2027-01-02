/** ゲームのページに SDK の1行と呼び出しだけがある状態から、遊ぶ人がする順に最後まで通す。 */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test } from 'vitest';
import type { CatalogInput, SignInProvider } from '@game-api/contracts';
import { schema } from '@game-api/db';
import { by, createHarness, GAME_ORIGIN, SERVICE_URL } from './support/harness.ts';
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

async function shop(sso: SignInProvider[] = []) {
  const h = await createHarness({
    providers: [new CardPayments({ secret: 'test-secret', minimumAmount: 50 })],
  });
  onTestFinished(h.close);
  const service = createService(h, { sso });
  const { developer, game } = await h.newGame(catalog);
  const html = (await example('index.html'))
    .replace('YOUR_GAME_ID', game.id)
    .replace('http://localhost:8787', SERVICE_URL);

  /** メールアドレスを入れて、届いた番号でログインする。 */
  const signIn = async (page: Page, email: string) => {
    await page.see('ログインまたは会員登録');
    await page.type('email', email);
    await page.press('続ける');
    await page.see(`${email} に6桁の確認コードを送りました`);
    await page.type('code', service.codes.get(email) ?? '');
    await page.press('ログイン');
  };
  return { ...h, ...service, developer, game, html, signIn };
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
      'すぐに使え',
      '返金と販売者について',
      'このゲーム専用のID',
    ]) {
      expect(screen).toContain(shown);
    }
    expect(screen).not.toContain('お金は動きません');
    await page.press('300円で買う');
    await page.see('生年月日を入力');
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
      '<button id="restore" onclick="gameShop.restore().then((items) => { log.textContent = items.map((i) => i.name).join() })"></button><p id="log">',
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

  test('TC-255-01: 会員になって初めて買うときに、ほかのログイン方法もつないでおくよう勧める。つないである人には出さない', async () => {
    const { device, html, signIn, db } = await shop(['line', 'google']);
    const [phone, email] = [device(), newEmail()];
    const open = async () => {
      const page = await phone.openGame(html, `${GAME_ORIGIN}/my-game/`);
      page.click('#stage2');
      return page;
    };
    const first = await open();
    await signIn(first, email);
    await first.see('300円で買う');
    await first.press('300円で買う');
    expect(await first.see('生年月日を入力')).toContain(
      'メールが使えなくなってもログインできるように、LINEかGoogleも',
    );

    const [user] = await db.select().from(schema.users).where(eq(schema.users.email, email));
    await db
      .insert(schema.userAccounts)
      .values({ userId: user?.id ?? '', provider: 'line', accountId: email });
    const second = await open();
    await second.see('300円で買う');
    await second.press('300円で買う');
    expect(await second.see('生年月日を入力')).not.toContain('メールが使えなくなっても');
  });

  test('TC-255-02: SSO のないサービスでは、ほかのログイン方法を勧めない', async () => {
    const { device, html, signIn } = await shop();
    const page = await device().openGame(html, `${GAME_ORIGIN}/my-game/`);
    page.click('#stage2');
    await signIn(page, newEmail());
    await page.see('300円で買う');
    await page.press('300円で買う');
    expect(await page.see('生年月日を入力')).not.toContain('メールが使えなくなっても');
  });

  test('TC-48-09: 売っていない国のカードでは、引き落としていないと画面に出る', async () => {
    const { device, html, signIn, provider } = await shop();
    const phone = device();
    phone.network.cardCountry = 'US';
    const page = await phone.openGame(html, `${GAME_ORIGIN}/my-game/`);
    page.click('#stage2');
    await signIn(page, newEmail());
    await page.press('300円で買う');
    await page.see('生年月日を入力');
    await page.type('birthDate', bornAgo(18));
    await page.press('続ける');
    await page.press('カードで支払う');
    const shown = await page.see('このカードを発行した国では、この商品をまだ販売していません');
    expect(shown).toContain('代金は引き落としていません');
    expect(provider.captured).toEqual([]);
    expect(phone.errors).toEqual([]);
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
    await page.see('購入できるのは18歳以上の方です');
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
    await page.see('確認コードを入力');
    const code = codes.get(email) ?? '';
    await page.type('code', code === '000000' ? '111111' : '000000');
    await page.press('ログイン');
    await page.see('確認コードが違います');
    // 使えなくなったあとは、何度入れても、送り直すように案内する。
    const wrong = code === '000000' ? '111111' : '000000';
    for (const message of ['確認コードが違います', '3回間違えたため', '3回間違えたため']) {
      await page.type('code', wrong);
      await page.press('ログイン');
      await page.see(message);
    }
    await page.press('再送信する');
    await page.wait(() => expect(codes.get(email)).not.toBe(code));
    await page.type('code', codes.get(email) ?? '');
    await page.press('ログイン');
    await page.see('300円で買う');
  });

  test('TC-23-04: 番号を送れなければ、送ったとは見せずに理由を出し、直ればそのまま続けられる', async () => {
    const { codes, outage, device, html } = await shop();
    const email = newEmail();
    const page = await device().openGame(html, `${GAME_ORIGIN}/my-game/`);
    page.click('#stage2');
    await page.type('email', email);
    outage.mail = true;
    await page.press('続ける');
    await page.see('確認コードを送信できませんでした');
    await page.see('ログインまたは会員登録');
    outage.mail = false;
    await page.press('続ける');
    await page.see(`${email} に6桁の確認コードを送りました`);
    // 送り直しで失敗したときも、同じように出る。
    outage.mail = true;
    await page.press('再送信する');
    await page.see('前に届いた確認コードも使えません');
    outage.mail = false;
    const code = codes.get(email);
    await page.press('再送信する');
    await page.wait(() => expect(codes.get(email)).not.toBe(code));
    await page.type('code', codes.get(email) ?? '');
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
    const input = { gameId: game.id, origin: local, product: 'stage2' };
    const order = await core.createOrder(user, input, randomUUID());
    await core.startCheckout(user, order.id);
    expect(await core.listOwnItems(user, game.id, local)).toHaveLength(1);
    expect(await core.listOwnItems(user, game.id, GAME_ORIGIN)).toEqual([]);
  });

  test('TC-QST-09: もう一度引くと、ゲームには引いた分がすべて、引いた順に返る', async () => {
    const { device, html, signIn } = await shop();
    const page = await device().openGame(html, 'http://localhost:3000/');
    page.click('#gacha');
    await signIn(page, newEmail());
    await page.press('5回引く（50円）');
    await page.see('5回の結果');
    await page.press('もう一度');
    expect(await page.see('5回引く（50円）')).not.toContain('別のアカウント');
    await page.choose('10回');
    await page.press('10回引く（100円）');
    await page.see('10回の結果');
    // 3回目の確認でやめても、2回分は渡る。
    await page.press('もう一度');
    await page.press('キャンセル');
    await page.closed();
    await page.wait(() => expect(log(page)?.split('、')).toHaveLength(15));
  });

  const ordersOf = async (t: Awaited<ReturnType<typeof shop>>, email: string) => {
    const user = await t.db.query.users.findFirst({ where: eq(schema.users.email, email) });
    return t.db.query.orders.findMany({ where: eq(schema.orders.userId, user?.id ?? '') });
  };

  /** 初めて買う人が、武器ガチャを10回引き、カードの入力まで済ませる。 */
  async function payFirst(
    { device, html, signIn }: Awaited<ReturnType<typeof shop>>,
    phone = device(),
  ) {
    const email = newEmail();
    const page = await phone.openGame(html, `${GAME_ORIGIN}/my-game/`);
    page.click('#gacha');
    await signIn(page, email);
    await page.choose('10回');
    await page.press('10回引く（100円）');
    await page.type('birthDate', '1990-01-01');
    await page.press('続ける');
    return { page, phone, email };
  }

  test('TC-QST-14: 初めて買う人が結果の画面を×で閉じても、引いたものがゲームに出て、開き直しても残る', async () => {
    const t = await shop();
    const { page, phone } = await payFirst(t);
    await page.press('カードで支払う');
    await page.see('10回の結果');
    page.closePopup();
    await page.wait(() => expect(log(page)?.split('、')).toHaveLength(10));
    // もう届いているので、次に引くときに知らせは出ない。
    page.click('#gacha');
    expect(await page.see('提供割合')).not.toContain('届いていません');
    page.closePopup();
    page.leave();
    const again = await phone.openGame(t.html, `${GAME_ORIGIN}/my-game/`);
    await again.wait(() => expect(log(again)).toMatch(/[剣盾]×/));
  }, 20_000);

  test('TC-QST-15: ゲームごと閉じた人が次に引こうとすると、払わずに前の分を受け取れる', async () => {
    const t = await shop();
    const { page, email } = await payFirst(t);
    // 小窓だけが残っている間に、ゲームのページが閉じた。
    page.leave();
    await page.press('カードで支払う');
    await page.see('10回の結果');
    page.closePopup();

    const other = await t.device().openGame(t.html, `${GAME_ORIGIN}/my-game/`);
    other.click('#gacha');
    await t.signIn(other, email);
    const shown = await other.see('前に買ったものが、まだゲームに届いていません');
    expect(shown).toContain('支払いは済んでいます');
    expect(shown).toContain('武器ガチャ（10回） 100円');
    await other.press('ゲームで受け取る');
    await other.closed();
    await other.wait(() => expect(log(other)?.split('、')).toHaveLength(10));
    expect(await ordersOf(t, email)).toHaveLength(1);
  }, 20_000);

  test('TC-QST-16: 支払いの通知が遅れている間は、もう一度払う前に待たせ、届いたら受け取れる', async () => {
    const t = await shop();
    const phone = t.device();
    phone.network.settles = false;
    const { page: first, email } = await payFirst(t, phone);
    first.leave();
    await first.press('カードで支払う');
    await first.see('支払いを確認しています');
    first.closePopup();

    const page = await t.device().openGame(t.html, `${GAME_ORIGIN}/my-game/`);
    page.click('#gacha');
    await t.signIn(page, email);
    await page.see('支払いを確認しています');
    const [order] = await ordersOf(t, email);
    await t.pay(order?.id ?? '', order?.amount ?? 0);
    await page.see('前に買ったものが、まだゲームに届いていません');
    await page.press('受け取って、さらに買う');
    await page.see('提供割合');
    // さらに買うのをやめても、前の分は渡る。
    await page.press('キャンセル');
    await page.wait(() => expect(log(page)?.split('、')).toHaveLength(10));
    expect(await ordersOf(t, email)).toHaveLength(1);
  }, 20_000);

  test('TC-QST-17: 別の画面で払った分は、買うボタンを押したときにも知らせ、二重に払わせない', async () => {
    const t = await shop();
    const { page: first, email } = await payFirst(t);
    const page = await t.device().openGame(t.html, `${GAME_ORIGIN}/my-game/`);
    page.click('#gacha');
    await t.signIn(page, email);
    await page.choose('10回');
    await page.see('10回引く（100円）');
    first.leave();
    await first.press('カードで支払う');
    await first.see('10回の結果');
    await page.press('10回引く（100円）');
    await page.see('前に買ったものが、まだゲームに届いていません');
    await page.press('ゲームで受け取る');
    await page.wait(() => expect(log(page)?.split('、')).toHaveLength(10));
    expect(await ordersOf(t, email)).toHaveLength(1);
  }, 20_000);

  test('TC-QST-18: 通知が来ないままなら、二重になるかもしれないと1回だけ知らせ、選べば買える', async () => {
    const t = await shop();
    const phone = t.device();
    phone.network.settles = false;
    const { page: first, email } = await payFirst(t, phone);
    first.leave();
    await first.press('カードで支払う');
    await first.see('支払いを確認しています');
    first.closePopup();

    const page = await t.device().openGame(t.html, `${GAME_ORIGIN}/my-game/`);
    page.click('#gacha');
    await t.signIn(page, email);
    await page.see('支払いを確認しています');
    page.passTime(40_000);
    expect(await page.see('それでも、もう一度支払う')).toContain('二重に支払うことがあります');
    await page.press('それでも、もう一度支払う');
    await page.press('5回引く（50円）');
    await page.press('カードで支払う');
    await page.see('5回の結果');
    expect(await ordersOf(t, email)).toHaveLength(2);
  }, 20_000);

  test('TC-QST-10: 通信が切れたら日本語で伝え、つながればそのまま続けられる', async () => {
    const { device, html, codes } = await shop();
    const phone = device();
    const page = await phone.openGame(html, 'http://localhost:3000/');
    page.click('#stage2');
    const email = newEmail();
    await page.type('email', email);
    phone.network.online = false;
    await page.press('続ける');
    expect(await page.see('通信できませんでした')).not.toContain('Failed');
    phone.network.online = true;
    await page.press('続ける');
    await page.see('確認コードを入力');
    expect(codes.has(email)).toBe(true);
  });

  test('TC-QST-11: 販売を始めていないゲームでは、会員登録をさせる前に知らせ、作った人は試せる', async () => {
    const { device, html, signIn, core, game, db } = await shop();
    const site = `${GAME_ORIGIN}/my-game/`;
    const buyer = device();
    const before = await buyer.openGame(html, site);
    before.click('#stage2');
    await signIn(before, newEmail());
    await before.see('300円で買う');
    await before.press('キャンセル');
    await before.closed();
    await core.stopSales(game.id, by());

    const visitor = await device().openGame(html, site);
    visitor.click('#stage2');
    await visitor.type('email', 'a');
    const shown = await visitor.see('現在販売を止めています');
    expect(shown).not.toContain('メールアドレス');
    await visitor.press('ゲームに戻る');
    await visitor.closed();
    expect(log(visitor)).toBe('');

    // ログインしたままの人にも、買うボタンを見せずに知らせる。
    before.click('#stage2');
    expect(await before.see('現在販売を止めています')).not.toContain('300円で買う');
    await before.press('ゲームに戻る');
    await before.closed();

    const [owner] = await db
      .select({ email: schema.users.email })
      .from(schema.games)
      .innerJoin(schema.developers, eq(schema.developers.id, schema.games.developerId))
      .innerJoin(schema.users, eq(schema.users.id, schema.developers.userId))
      .where(eq(schema.games.id, game.id));
    visitor.click('#stage2');
    await visitor.type('email', 'a');
    await visitor.press('開発者としてログイン');
    await signIn(visitor, owner?.email ?? '');
    expect(await visitor.see('300円で買う')).toContain('お金は動きません');
  });

  test('TC-QST-12: 販売を止めたあとも、買ったものは別の端末で戻せる', async () => {
    const { device, html, signIn, core, game, newUser, newPlayer, buy } = await shop();
    const email = newEmail();
    const userId = await newUser({ email });
    await buy(await newPlayer(game.id, userId), 'stage2');
    await core.stopSales(game.id, by());
    const restoring = html.replace(
      '<p id="log">',
      '<button id="restore" onclick="gameShop.restore().then((items) => { log.textContent = items.map((i) => i.name).join() })"></button><p id="log">',
    );
    const page = await device().openGame(restoring, `${GAME_ORIGIN}/my-game/`);
    page.click('#restore');
    await signIn(page, email);
    await page.press('戻す');
    await page.wait(() => expect(log(page)).toContain('ステージ2'));
  });

  test('TC-QST-13: 売るのを止めた商品は、会員登録の前に知らせ、持っている人はそのまま使える', async () => {
    const { device, html, signIn, core, game, developer, newUser, newPlayer, buy } = await shop();
    const email = newEmail();
    await buy(await newPlayer(game.id, await newUser({ email })), 'stage2');
    await core.stopProduct(developer, game.id, 'stage2');

    for (const site of [`${GAME_ORIGIN}/my-game/`, 'http://localhost:5173/']) {
      const visitor = await device().openGame(html, site);
      visitor.click('#stage2');
      await visitor.type('email', 'a');
      const shown = await visitor.see('「ステージ2」は、現在販売していません');
      expect(shown).not.toContain('メールアドレス');
      expect(shown).not.toContain('開発者としてログイン');
      await visitor.press('ゲームに戻る');
      await visitor.closed();
    }

    const browser = device();
    const owner = await browser.openGame(html, `${GAME_ORIGIN}/my-game/`);
    // 別の商品から入ってログインし、止まった商品を押す。
    owner.click('#gacha');
    await signIn(owner, email);
    await owner.press('キャンセル');
    await owner.closed();
    owner.click('#stage2');
    await owner.press('戻す');
    await owner.closed();
    await owner.wait(() => expect(log(owner)).toContain('ステージ2'));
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

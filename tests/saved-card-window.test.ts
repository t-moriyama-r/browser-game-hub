/** 購入画面とマイページでの、残したカードの出し方と、押した勢いのまま払わせない間。 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { schema } from '@game-api/db';
import { GAME_ORIGIN, sdkTag, temporaryHarness } from './support/harness.ts';
import { CardPayments, createService } from './support/service.ts';

const [BUY, PAY, SAVE] = ['1回引く（300円）', 'カードで支払う', 'カードを保存して支払う'];
const [SAVED, OTHER] = ['保存したカードで払う', '別のカードで払う'];
const WAIT = '1秒待つと押せます';

async function shop({ savedPerDay = 5 } = {}) {
  const cards = new CardPayments({ secret: 'test-secret', minimumAmount: 50 });
  const h = await temporaryHarness({
    providers: [cards],
    cardRule: { monthlyLimit: null, stopDays: 90, savedPerDay },
  });
  const service = createService(h);
  const { game } = await h.newGame({
    items: { sword: { name: '剣' } },
    products: { ticket: { name: '武器ガチャ', prices: { 1: 300, 2: 600 }, odds: { sword: 100 } } },
  });
  const email = `${randomUUID()}@example.com`;
  const html = `${sdkTag(game.id)}<button id="buy" onclick="document.title = ''; gameShop.gacha('ticket').then(() => (document.title = '済み'))">買う</button>`;
  /** 新しい端末でゲームを開き、ログインして、買う前の画面まで進む。 */
  const visit = async ({ isNew = false } = {}) => {
    const phone = service.device();
    const page = await phone.openGame(html, `${GAME_ORIGIN}/`);
    page.click('#buy');
    await page.type('email', email);
    await page.press('続ける');
    await page.wait(() => expect(service.codes.get(email)).toBeDefined());
    await page.type('code', service.codes.get(email) ?? '');
    service.codes.delete(email);
    await page.press('ログイン');
    await page.see(WAIT);
    if (isNew) {
      await h.db
        .update(schema.users)
        .set({ birthDate: '1990-01-01' })
        .where(eq(schema.users.email, email));
    }
    return { phone, page };
  };
  type Page = Awaited<ReturnType<typeof visit>>['page'];
  /** 買い終えて、ゲームに戻る。 */
  const finish = async (page: Page) => {
    await page.press('ゲームに戻る');
    await page.closed();
    await page.wait(() => expect(page.document.title).toBe('済み'));
  };
  /** ゲームに戻り、もう一度、買う前の画面を出す。 */
  const again = async (page: Page) => {
    await finish(page);
    await h.core.settleSavedCards();
    page.click('#buy');
    return page.see(WAIT);
  };
  const ordersOf = async () => {
    const who = await h.db.query.users.findFirst({ where: eq(schema.users.email, email) });
    return h.db.query.orders.findMany({
      where: eq(schema.orders.userId, who?.id ?? ''),
      orderBy: schema.orders.createdAt,
    });
  };
  return { ...h, ...service, cards, game, email, visit, finish, again, ordersOf };
}
type Page = Awaited<ReturnType<Awaited<ReturnType<typeof shop>>['visit']>>['page'];

const buttonOf = (page: Page, label: string) =>
  [...(page.popup()?.querySelectorAll('button') ?? [])].find((b) => b.textContent === label);
const canPress = (page: Page, label: string) => {
  const button = buttonOf(page, label);
  return button !== undefined && !button.disabled && !button.closest('[hidden]');
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** ボタンの場所を、押して離す。読み上げの道具などからは、クリックだけが届く。押せないボタンでは、何も起きない。 */
function tap(page: Page, label: string, { isClickOnly = false } = {}) {
  const button = buttonOf(page, label);
  const view = page.popup()?.defaultView;
  if (!button || !view) return;
  // 隠れたボタンと押せないボタンには、押した知らせが届かない。
  const target = canPress(page, label) ? button : view.document.body;
  const at = (type: string) =>
    target.dispatchEvent(Object.assign(new view.Event(type, { bubbles: true }), { pointerId: 1 }));
  if (!isClickOnly) {
    at('pointerdown');
    at('pointerup');
  }
  if (target === button) button.click();
  else at('click');
}
const key = (page: Page, type: 'keydown' | 'keyup', code: string, more = {}) => {
  const view = page.popup()?.defaultView;
  if (!view) throw new Error('画面がありません');
  view.dispatchEvent(new view.KeyboardEvent(type, { code, bubbles: true, ...more }));
};

test('TC-215-31: 残すと選んで買うと、次は買う前の画面で残したカードと別のカードを選べ、別のブラウザでは確認コードで使えるようになる', async () => {
  const s = await shop();
  const { page } = await s.visit({ isNew: true });
  expect(await page.see(WAIT)).not.toContain(SAVED);
  await page.press(BUY);
  await page.press(SAVE);
  expect(await s.again(page)).toContain(SAVED + OTHER);

  // 別のカードに替えると、番号を入れる画面になり、保存する欄は出ない。選んだ回数は変わらない。
  await page.choose('2回');
  await page.press(OTHER);
  await page.see('カードの番号を入力して払う');
  await page.wait(() => expect(canPress(page, '2回引く（600円）')).toBe(true));
  await page.choose('1回');
  await page.press(BUY);
  await page.see('やめる');
  await page.wait(() => expect(canPress(page, PAY)).toBe(true));
  expect(buttonOf(page, SAVE)).toBeUndefined();
  await page.press('やめる');
  // 元のカードに戻せる。
  await page.press(SAVED);
  await page.press(BUY);
  await page.press(PAY);
  await s.finish(page);
  expect((await s.ordersOf()).filter(({ paidAt }) => paidAt).map(({ cardUse }) => cardUse)).toEqual(
    ['offer', 'saved'],
  );

  const other = (await s.visit()).page;
  await other.see('カードの番号を入力して払う');
  await other.press(SAVED);
  const code = await other.wait(() => {
    const found = s.recheckCodes.get(s.email);
    expect(found).toBeDefined();
    return found ?? '';
  });
  await other.type('code', code);
  await other.press('このカードを使う');
  await other.see(SAVED + OTHER);
}, 40_000);

test('TC-215-32: 残したカードの本人確認が済まなければ、わけを出し、次は番号を入れて買える', async () => {
  const s = await shop();
  const { page, phone } = await s.visit({ isNew: true });
  await page.press(BUY);
  await page.press(SAVE);
  await s.again(page);
  phone.network.authentication = 'attempt_acknowledged';
  await page.press(BUY);
  await page.press(PAY);
  await page.see('保存したカードでは、お支払いを受けられませんでした');
  await page.see('カードの番号を入力して払う');
  await page.press(BUY);
  await page.press(PAY);
  await s.finish(page);
}, 40_000);

test('TC-215-33: 出たばかりの購入画面は、連打しても通らず、手を離して1秒たつと押せる。キャンセルはすぐ押せる', async () => {
  const s = await shop();
  const { page } = await s.visit({ isNew: true });
  expect(canPress(page, 'キャンセル')).toBe(true);
  for (const isClickOnly of [false, true]) {
    for (let times = 0; times < 8; times += 1) {
      tap(page, BUY, { isClickOnly });
      await sleep(200);
    }
  }
  expect(await s.ordersOf()).toEqual([]);
  expect(canPress(page, BUY)).toBe(false);
  await sleep(1_300);
  expect(canPress(page, BUY)).toBe(true);
  tap(page, BUY);
  await page.see('やめる');
}, 20_000);

test.each(['Enter', 'Space'])(
  'TC-215-34: %s を押しっぱなしにしている間は押せず、離して1秒たつと押せる',
  async (code) => {
    const s = await shop();
    const { page } = await s.visit({ isNew: true });
    key(page, 'keydown', code);
    await sleep(1_600);
    expect(canPress(page, BUY)).toBe(false);
    key(page, 'keyup', code);
    await sleep(600);
    expect(canPress(page, BUY)).toBe(false);
    await sleep(800);
    expect(canPress(page, BUY)).toBe(true);
  },
  20_000,
);

test('TC-215-35: 離した知らせが届かないキーを押しても、いつまでも押せないままにはならない', async () => {
  const s = await shop();
  const { page } = await s.visit({ isNew: true });
  key(page, 'keydown', 'MetaLeft', { metaKey: true });
  // Mac では、⌘ と一緒に押したキーを離しても、知らせが来ない。
  key(page, 'keydown', 'KeyC', { metaKey: true });
  key(page, 'keydown', 'Enter', { metaKey: true });
  key(page, 'keyup', 'MetaLeft');
  key(page, 'keydown', 'CapsLock');
  await page.wait(() => expect(canPress(page, BUY)).toBe(true));
}, 20_000);

test('TC-215-36: 後ろに回った購入画面は、手前に戻しても1秒たつまで押せない', async () => {
  const s = await shop();
  const { page, phone } = await s.visit({ isNew: true });
  await page.wait(() => expect(canPress(page, BUY)).toBe(true));
  phone.browser.isInFront = false;
  await page.wait(() => expect(canPress(page, BUY)).toBe(false));
  await sleep(1_500);
  expect(canPress(page, BUY)).toBe(false);
  phone.browser.isInFront = true;
  tap(page, BUY);
  await sleep(500);
  expect(canPress(page, BUY)).toBe(false);
  await sleep(1_000);
  expect(canPress(page, BUY)).toBe(true);
  expect(await s.ordersOf()).toEqual([]);
}, 20_000);

test('TC-215-37: 残したカードの支払いの画面は、手を離して1秒たつまで隠し、後ろに回っても隠す。番号を入れる画面は隠さない', async () => {
  const s = await shop();
  const { page, phone } = await s.visit({ isNew: true });
  await page.press(BUY);
  await page.wait(() => expect(buttonOf(page, SAVE)).toBeDefined());
  expect([canPress(page, SAVE), canPress(page, 'やめる')]).toEqual([true, true]);
  await page.press(SAVE);
  await s.again(page);
  await page.press(BUY);
  await page.wait(() => expect(buttonOf(page, PAY)).toBeDefined());
  const isHidden = () => !canPress(page, PAY);
  expect([isHidden(), canPress(page, OTHER), canPress(page, 'やめる')]).toEqual([true, true, true]);
  for (let times = 0; times < 6; times += 1) {
    tap(page, PAY);
    await sleep(200);
  }
  expect(isHidden()).toBe(true);
  const form = buttonOf(page, PAY)?.parentElement;
  await page.wait(() => expect(isHidden()).toBe(false));
  buttonOf(page, PAY)?.focus();
  expect(page.popup()?.activeElement).toBe(buttonOf(page, PAY));
  phone.browser.isInFront = false;
  await page.wait(() => expect(isHidden()).toBe(true));
  // 隠れた枠の中が、キーを受け取り続けない。
  expect(page.popup()?.activeElement).toBe(page.popup()?.body);
  key(page, 'keydown', 'Enter');
  phone.browser.isInFront = true;
  key(page, 'keydown', 'Enter');
  await sleep(1_500);
  expect(isHidden()).toBe(true);
  key(page, 'keyup', 'Enter');
  await page.wait(() => expect(isHidden()).toBe(false));
  // 隠しても作り直さないので、途中まで入れたものは消えない。
  expect(buttonOf(page, PAY)?.parentElement).toBe(form);
}, 40_000);

test('TC-215-38: 今日の回数を使い切ったら、わけを出して、番号を入れる画面にする', async () => {
  const s = await shop({ savedPerDay: 1 });
  const { page } = await s.visit({ isNew: true });
  for (const press of [SAVE, PAY]) {
    await page.press(BUY);
    await page.press(press ?? '');
    await s.again(page);
  }
  await page.see('今日の上限に達しました');
  await page.press(BUY);
  await page.press(PAY);
  await s.finish(page);
}, 40_000);

test('TC-215-39: マイページに、残したカードの末尾と期限が出て、削除できる', async () => {
  const s = await shop();
  const { page, phone } = await s.visit({ isNew: true });
  await page.press(BUY);
  await page.press(SAVE);
  await s.again(page);
  const account = await phone.openAccount();
  const shown = await account.see('保存したカード');
  await account.see('末尾4242');
  await account.see('2030年8月');
  expect(shown).toContain('どのゲームでも使えます');
  await account.press('カードを削除');
  await account.press('このカードを削除する');
  await account.see('カードを削除しました');
  const mine = eq(schema.savedCards.userId, (await s.ordersOf())[0]?.userId ?? '');
  expect(await s.db.$count(schema.savedCards, mine)).toBe(0);
}, 40_000);

import { randomUUID } from 'node:crypto';
import { eq, like } from 'drizzle-orm';
import { afterEach, expect, test, vi } from 'vitest';
import { SDK_PATH } from '@game-api/contracts';
import { schema } from '@game-api/db';
import { GAME_ORIGIN, SERVICE_URL, useHarness } from './support/harness.ts';
import { CardPayments, createService } from './support/service.ts';

const h = await useHarness({ providers: [new CardPayments({ secret: 'test-secret' })] });
const { device, codes } = createService(h, { sso: ['google'] });
afterEach(() => vi.unstubAllGlobals());

const someone = () => ({
  ...{ sub: randomUUID(), email: `${randomUUID()}@gmail.com`, email_verified: true },
});
const BUTTON = 'Googleでログイン';

/** 「買う」を押すと購入画面が開くゲーム。 */
async function openShop(player: ReturnType<typeof device>) {
  const { game } = await h.newGame();
  const html = `<!doctype html><title>g</title>
<script src="${SERVICE_URL}${SDK_PATH}" data-game="${game.id}"></script>
<button id="buy" onclick="gameShop.buy('stage2').then((ok) => { document.title = String(ok); })">買う</button>`;
  const page = await player.openGame(html, `${GAME_ORIGIN}/my-game/`);
  page.click('#buy');
  await page.see('ログインまたは会員登録');
  return page;
}

test('TC-190-01: 遊ぶ人は、購入画面から Google で会員になり、そのまま買える', async () => {
  const player = device();
  const page = await openShop(player);
  const me = someone();
  await page.press(BUTTON);
  await player.atProvider('google', me);
  await page.press('300円で買う');
  expect(player.browser.closedPopups).toBe(1);
  await page.type('birthDate', '1990-01-01');
  await page.press('続ける');
  await page.press('カードで支払う');
  await page.press('ゲームに戻る');
  await page.wait(() => expect(page.document.title).toBe('true'));
  expect(await (await player.request('/app/me')).json()).toMatchObject({ email: me.email });
  expect(codes.has(me.email)).toBe(false);
}, 30_000);

test('TC-190-02: 遊ぶ人はマイページに、開発者は管理画面に、Google でログインできる', async () => {
  for (const open of ['openAccount', 'openConsole'] as const) {
    const user = device();
    const page = await user[open]();
    const me = someone();
    await page.press(BUTTON);
    await user.atProvider('google', me);
    await page.wait(() =>
      expect(page.document.querySelector('main')?.textContent).not.toContain(BUTTON),
    );
    expect(await (await user.request('/app/me')).json()).toMatchObject({ email: me.email });
  }
});

test('TC-190-03: Google の画面でやめると、ログインの画面に戻り、メールでも Google でも続けられる', async () => {
  const player = device();
  const page = await openShop(player);
  await page.press(BUTTON);
  await player.atProvider('google', null);
  await page.see('メールアドレス');
  expect((await player.request('/app/me')).status).toBe(401);
  await page.press(BUTTON);
  await player.atProvider('google', someone());
  await page.see('300円で買う');
}, 20_000);

test('TC-213-16: つなぐ回数の上限で断ったら、ログインの画面に、そのわけを出す', async () => {
  const me = someone();
  const { rateLimits, userAccounts, users } = schema;
  await h.db.insert(users).values({ email: me.email, emailVerified: true });
  const first = device();
  const account = await first.openAccount();
  await account.press(BUTTON);
  await first.atProvider('google', me);
  await account.wait(() =>
    expect(account.document.querySelector('main')?.textContent).not.toContain(BUTTON),
  );
  await h.db.delete(userAccounts).where(eq(userAccounts.accountId, me.sub));
  const counted = like(rateLimits.key, 'links:%');
  expect(await h.db.update(rateLimits).set({ count: 5 }).where(counted).returning()).toHaveLength(
    1,
  );

  const player = device();
  const page = await openShop(player);
  await page.press(BUTTON);
  await player.atProvider('google', me);
  await page.see('つなげる回数が、今日の上限に達しました');
  // 小窓を開いている間に言葉を替えても、いまの画面に出す。
  await page.press(BUTTON);
  page.pickLanguage('en');
  await player.atProvider('google', me);
  await page.see('You have connected sign-in methods too m');
  expect((await player.request('/app/me')).status).toBe(401);
}, 20_000);

test('TC-256-01: 使えない会員が SSO で入ろうとしたら、ログインの画面に、そのわけを出す', async () => {
  const { users } = schema;
  const linked = someone();
  const first = device();
  const account = await first.openAccount();
  await account.press(BUTTON);
  await first.atProvider('google', linked);
  await account.wait(() =>
    expect(account.document.querySelector('main')?.textContent).not.toContain(BUTTON),
  );
  // つないである人と、同じアドレスで初めて使う人。
  const unlinked = someone();
  await h.db.insert(users).values({ email: unlinked.email, emailVerified: true });
  for (const me of [linked, unlinked]) {
    await h.db.update(users).set({ status: 'suspended' }).where(eq(users.email, me.email));
    const player = device();
    const page = await openShop(player);
    await page.press(BUTTON);
    await player.atProvider('google', me);
    await page.see('このアカウントは使えません');
    await page.press(BUTTON);
    page.pickLanguage('en');
    await player.atProvider('google', me);
    await page.see('This account cannot be used');
    expect((await player.request('/app/me')).status).toBe(401);
  }
  for (const open of ['openAccount', 'openConsole'] as const) {
    const player = device();
    const page = await player[open]();
    await page.press(BUTTON);
    await player.atProvider('google', linked);
    await page.wait(() =>
      expect(page.document.querySelector('[role=alert]')?.textContent).toBe(
        'このアカウントは使えません',
      ),
    );
  }
}, 20_000);

test('TC-190-04: ブラウザが小窓を止めたら、どうすればよいかを出す', async () => {
  const player = device();
  player.browser.blocksPopups = true;
  const page = await player.openAccount();
  await page.press(BUTTON);
  await page.wait(() =>
    expect(page.document.querySelector('[role=alert]')?.textContent).toContain(
      'ポップアップを許可するか、メールアドレスで続けてください',
    ),
  );
  player.browser.blocksPopups = false;
  await page.press(BUTTON);
  expect(page.document.querySelector('[role=alert]')?.textContent).toBe('');
  await player.atProvider('google', someone());
  await page.wait(() =>
    expect(page.document.querySelector('main')?.textContent).not.toContain(BUTTON),
  );
});

test('TC-190-05: ボタンには、Google が配っているロゴを、4つの色のまま、白い背景に出す', async () => {
  const page = await device().openAccount();
  await page.see(BUTTON);
  const button = [...page.document.querySelectorAll('button')].find(
    ({ textContent }) => textContent === BUTTON,
  );
  const logo = button?.querySelector('img');
  expect(logo).toMatchObject({ alt: '', width: 20, height: 20 });
  const colors = decodeURIComponent(logo?.src ?? '').match(/#[0-9A-F]{6}/g);
  expect(colors).toEqual(['#EA4335', '#4285F4', '#FBBC05', '#34A853']);
  for (const path of ['/pay', '/console', '/account']) {
    const html = await (await device().request(path)).text();
    const style = /href="([^"]+\.css)"/.exec(html)?.[1] ?? '';
    const css = await (await device().request(style)).text();
    const rule = [...css.matchAll(/\.google[^{]*\{([^}]*)\}/g)].map(([, one]) => one).join('');
    for (const said of [
      ...['background: #fff', 'border-color: #747775', 'color: #1f1f1f', 'padding: 0 12px'],
      ...['gap: 10px', 'font-size: 14px', 'line-height: 20px'],
    ]) {
      expect(rule, path).toContain(`  ${said};`);
    }
  }
});

test('TC-190-07: 鍵を入れていない試しの環境では、ボタンを出さない', async () => {
  const page = await createService(h).device().openAccount();
  expect(await page.see('メールアドレス')).not.toContain('Google');
});

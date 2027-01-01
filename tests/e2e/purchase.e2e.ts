/** 練習用の環境で、買う流れと承認の画面を本物のブラウザで通す。お金は動かない。 */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import * as playwright from 'playwright-core';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, onTestFinished, test } from 'vitest';
import { signLink } from '../../apps/approve/src/links.ts';
import { isApproved, readApprovers } from '../../packages/auth/src/approvals.ts';
import { writeStatement, type SignedStatement } from '../../packages/contracts/src/index.ts';
import { statementChallenge } from '../../packages/core/src/payout-statement.ts';
import { recheckUrl } from '../../packages/sdk/src/protocol.ts';
import { SERVICE_NAME, SERVICE_NAME_EN } from '../../packages/sdk/src/service.ts';
import { GACHA_GAME, GOLDFISH, launchDev, SERVICE } from '../../scripts/launch-dev.ts';

const NAMES = ['chromium', 'firefox', 'webkit'] as const;
const name = NAMES.find((known) => known === (process.env.E2E_BROWSER ?? 'chromium'));
if (!name) throw new Error(`E2E_BROWSER は ${NAMES.join('、')} のどれかにしてください`);
/** 1つの操作で待つ上限。決め打ちでは待たず、画面が変わりしだい進む。 */
const STEP_MS = 15_000;
const RECORDS = fileURLToPath(new URL('../../e2e-records/', import.meta.url));

let dev: Awaited<ReturnType<typeof launchDev>>;
let browser: Browser;
let devices: BrowserContext[] = [];

beforeAll(async () => {
  // 自分で入れた Chromium を使うときだけ、場所を渡す。
  const executablePath = name === 'chromium' ? process.env.CHROMIUM_PATH : undefined;
  browser = await playwright[name].launch(
    executablePath
      ? { executablePath, chromiumSandbox: process.env.CHROMIUM_NO_SANDBOX !== '1' }
      : {},
  );
  dev = await launchDev();
});
afterAll(async () => {
  await browser?.close();
  await dev?.stop();
});

// 失敗したときだけ、画面と操作の記録を残す。
afterEach(async ({ task }) => {
  const label = `${name}-${task.name.split(':')[0]}`;
  const failed = task.result?.state === 'fail';
  for (const [i, device] of devices.entries()) {
    if (failed) {
      for (const [j, page] of device.pages().entries()) {
        await page.screenshot({ path: `${RECORDS}${label}-${i}-${j}.png` }).catch(console.error);
      }
      await device.tracing.stop({ path: `${RECORDS}${label}-${i}.zip` }).catch(console.error);
    }
    await device.close();
  }
  devices = [];
});

/** 何も覚えていない、新しい端末。 */
async function newDevice(locale = 'ja-JP') {
  const device = await browser.newContext({ viewport: { width: 390, height: 760 }, locale });
  device.setDefaultTimeout(STEP_MS);
  await device.tracing.start({ screenshots: true, snapshots: true });
  devices.push(device);
  return device.newPage();
}

const newEmail = () => `${randomUUID()}@example.com`;
const button = (page: Page, text: string | RegExp) => page.getByRole('button', { name: text });
const see = (page: Page, text: string | RegExp) => page.getByText(text).first().waitFor();

async function signIn(page: Page, email: string) {
  await page.locator('input[name=email]').fill(email);
  const before = dev.mark();
  await button(page, '続ける').click();
  const code = await dev.printed(new RegExp(`確認コード (\\d{6}) \\(${email}\\)`), before);
  await page.locator('input[name=code]').fill(code);
  await button(page, 'ログイン').click();
}

describe('小窓で買うゲーム', () => {
  const open = async () => {
    const page = await newDevice();
    await page.goto(GACHA_GAME);
    return page;
  };
  const popupOf = async (page: Page, press: string) => {
    const [popup] = await Promise.all([page.waitForEvent('popup'), page.locator(press).click()]);
    return popup;
  };
  const closeWith = (popup: Page, press: string) =>
    Promise.all([popup.waitForEvent('close'), button(popup, press).click()]);
  const log = (page: Page, text: string | RegExp) =>
    page.locator('#log').filter({ hasText: text }).waitFor();

  test('TC-3-01: 会員になって買い切りを買うと、すぐ使え、開き直しても残る', async () => {
    const page = await open();
    const popup = await popupOf(page, '#stage2');
    await signIn(popup, newEmail());
    await see(popup, 'テスト');
    await button(popup, '300円で買う').click();
    await closeWith(popup, 'ゲームに戻る');
    await log(page, 'ステージ2へようこそ');
    await page.reload();
    await log(page, 'ステージ2×1');
  });

  test('TC-50-10: 英語の設定のブラウザでは英語で買え、途中で日本語に替えられる', async () => {
    const page = await newDevice('en-US');
    await page.goto(GACHA_GAME);
    const popup = await popupOf(page, '#stage2');
    await popup.locator('input[name=email]').fill(newEmail());
    const picker = popup.locator('.language');
    const header = async () => (await popup.locator('body > header').textContent()) ?? '';
    expect(await header()).toContain(SERVICE_NAME_EN);
    await picker.selectOption('ja');
    // 上に出すサービスの名前も替わる。
    expect(await header()).toContain(SERVICE_NAME);
    expect(await popup.title()).toBe(SERVICE_NAME);
    await see(popup, 'ログインまたは会員登録');
    await picker.selectOption('en');
    await see(popup, 'Sign in or create an account');
    const email = await popup.locator('input[name=email]').inputValue();
    const before = dev.mark();
    await button(popup, 'Continue').click();
    const code = await dev.printed(new RegExp(`確認コード (\\d{6}) \\(${email}\\)`), before);
    await popup.locator('input[name=code]').fill(code);
    await button(popup, 'Sign in').click();
    await button(popup, 'Buy for JPY 300').click();
    await closeWith(popup, 'Back to the game');
    await log(page, 'ステージ2へようこそ');

    // 選んだ言葉は、マイページでも続く。
    const account = await page.context().newPage();
    await account.goto(`${SERVICE}/account`);
    await see(account, 'Connected games and items');
  });

  test('TC-3-02: ガチャを引くと、出た数だけゲームに届く', async () => {
    const page = await open();
    const popup = await popupOf(page, '#gacha');
    await signIn(popup, newEmail());
    await see(popup, '提供割合');
    await button(popup, /5回引く/).click();
    await see(popup, '5回の結果');
    await button(popup, 'ゲームに戻る').click();
    await log(page, /^(剣|盾)(、(剣|盾)){4}$/);
    await page.reload();
    await log(page, /[剣盾]×\d/);
    const counts = (await page.locator('#log').innerText()).match(/\d+/g) ?? [];
    expect(counts.reduce((sum, count) => sum + Number(count), 0)).toBe(5);
  });

  test('TC-109-14: 管理画面で守ったファイルは、買った人だけが開ける。開き直しても開き、買っていない人は開けない', async () => {
    const seller = await newDevice();
    await seller.goto(`${SERVICE}/console`);
    await signIn(seller, newEmail());
    await seller.locator('input[name=name]').fill('開発者');
    await button(seller, '登録する').click();
    await see(seller, 'ゲームを登録');
    await seller.locator('input[name=name]').fill('洞窟');
    await button(seller, 'ゲームを登録する').click();
    await seller.getByRole('link', { name: '自分で商品を登録する' }).click();
    await seller.locator('input[value=grant], input[type=radio]').first().check();
    await seller.locator('input[name=name]').fill('ステージ2');
    await seller.locator('input[name=id]').fill('stage2');
    await seller.locator('input[name=price]').fill('300');
    await button(seller, '保存して、組み込み方を見る').click();
    await seller.getByText('有料のファイルを暗号化する').click();
    const content = JSON.stringify({ boss: 'きのこ大王', map: 'x'.repeat(200_000) });
    await seller.locator('input[name=locked-files]').setInputFiles({
      ...{ name: 'stage2.json', mimeType: 'application/json', buffer: Buffer.from(content) },
    });
    await button(seller, '買った人だけが開けるファイルに変換').click();
    const link = seller.getByRole('link', { name: 'stage2.json.lock を保存' });
    const [download] = await Promise.all([seller.waitForEvent('download'), link.click()]);
    expect(download.suggestedFilename()).toBe('stage2.json.lock');
    const locked = await readFile(await download.path());
    expect(locked.includes('きのこ大王')).toBe(false);

    const tag = await seller.locator('.code pre').nth(1).innerText();
    const server = createServer((request, response) => {
      if (request.url?.endsWith('.lock')) return void response.end(locked);
      response.setHeader('content-type', 'text/html; charset=utf-8');
      response.end(`<!doctype html>${tag}<button id="buy">買う</button>
        <button id="restore">戻す</button><script>
        document.querySelector('#buy').onclick = () => gameShop.buy('stage2');
        document.querySelector('#restore').onclick = () => gameShop.restore();</script>`);
    }).listen(0);
    onTestFinished(() => void server.close());
    await once(server, 'listening');
    const site = `http://localhost:${(server.address() as AddressInfo).port}/`;
    const opened = `gameShop.open('stage2.json.lock').then((file) => file && file.json()).then((stage) => stage && stage.boss)`;
    // 開発者は、管理画面でログインしたままのブラウザで試す。
    const game = await seller.context().newPage();
    await game.goto(site);
    expect(await game.evaluate(opened)).toBeNull();
    const popup = await popupOf(game, '#buy');
    await button(popup, '300円で買う').click();
    await closeWith(popup, 'ゲームに戻る');
    await expect.poll(() => game.evaluate(opened)).toBe('きのこ大王');
    await game.reload();
    expect(await game.evaluate(opened)).toBe('きのこ大王');

    // ほかの人のテスト購入では、買えても開かない。購入の画面にわけを出す。
    const other = await newDevice();
    await other.goto(site);
    const window = await popupOf(other, '#buy');
    await signIn(window, newEmail());
    await see(
      window,
      '有料のファイルは、テスト購入では開けません。テストで開けるのは、このゲームの開発者だけです',
    );
    await button(window, '300円で買う').click();
    await closeWith(window, 'ゲームに戻る');
    await expect.poll(() => other.evaluate(`gameShop.items()`)).toMatchObject([{ id: 'stage2' }]);
    expect(await other.evaluate(opened)).toBeNull();
    const restoring = await popupOf(other, '#restore');
    await see(
      restoring,
      '有料のファイルは、テスト購入では開けません。テストで開けるのは、このゲームの開発者だけです',
    );
  });

  test('TC-239-06: 説明の合い鍵で開いたゲームは、ログインせずに、買う、やめる、開き直す、返金を画面で試せる', async () => {
    const seller = await newDevice();
    await seller.goto(`${SERVICE}/console`);
    await signIn(seller, newEmail());
    await seller.locator('input[name=name]').fill('開発者');
    await button(seller, '登録する').click();
    await see(seller, 'ゲームを登録');
    await seller.locator('input[name=name]').fill('洞窟');
    await button(seller, 'ゲームを登録する').click();
    await seller.getByRole('link', { name: '自分で商品を登録する' }).click();
    await seller.locator('input[value=grant], input[type=radio]').first().check();
    await seller.locator('input[name=name]').fill('ステージ2');
    await seller.locator('input[name=id]').fill('stage2');
    await seller.locator('input[name=price]').fill('300');
    await button(seller, '保存して、組み込み方を見る').click();
    const tag = await seller.locator('.code pre').nth(1).innerText();
    const gameId = /data-game="([^"]+)"/.exec(tag)?.[1] ?? '';
    const view = await seller.request.get(`${SERVICE}/app/developer/games/${gameId}/guide`);
    const { url } = (await view.json()) as { url: string };
    const guide = await (await seller.request.get(url)).text();
    const key = /\?tameshi=\w{22}/.exec(guide)?.[0] ?? '';

    const server = createServer((_, response) => {
      response.setHeader('content-type', 'text/html; charset=utf-8');
      response.end(`<!doctype html>${tag}<button id="buy">ステージ2へ</button>
        <button id="restore">戻す</button><p id="log"></p><script>
        const show = (items) => { log.textContent = items.length ? '使える' : '使えない'; };
        gameShop.items().then(show);
        buy.onclick = async () => { if (await gameShop.buy('stage2')) show([1]); };
        restore.onclick = () => gameShop.restore().then(show);</script>`);
    }).listen(0);
    onTestFinished(() => void server.close());
    await once(server, 'listening');
    const game = await newDevice();
    const popups: Page[] = [];
    game.on('popup', (popup) => popups.push(popup));
    await game.goto(`http://localhost:${(server.address() as AddressInfo).port}/${key}`);
    await see(game, 'お試し・お金は動きません');
    await log(game, '使えない');
    const state = `gameShop.trial.report()`;

    await game.locator('#buy').click();
    await button(game, 'やめる').click();
    await log(game, '使えない');
    await game.evaluate(`gameShop.trial.next('fail')`);
    await game.locator('#buy').click();
    await expect
      .poll(() => game.evaluate(state))
      .toMatchObject({
        products: { stage2: { canceled: true, failed: true, bought: false } },
      });
    await game.locator('#buy').click();
    await button(game, /^買う$/).click();
    await see(game, '買えました');
    await button(game, 'ゲームに戻る').click();
    await log(game, /^使える$/);
    await game.reload();
    await log(game, /^使える$/);
    await game.locator('#restore').click();
    await expect
      .poll(() => game.evaluate(state))
      .toMatchObject({ restoreCalled: true, done: false, goneAfterRefund: false });

    await button(game, '返金されたことにする').click();
    await log(game, '使えない');
    await expect
      .poll(() => game.evaluate(state))
      .toMatchObject({ done: true, next: null, goneAfterRefund: true });
    expect(popups).toEqual([]);
  });

  test('TC-215-51: 小窓が開いたときからキーを押しっぱなしにしても、連打しても、買ったことにならない', async () => {
    const page = await open();
    const popup = await popupOf(page, '#stage2');
    await signIn(popup, newEmail());
    await see(popup, '1秒待つと押せます');
    const buy = button(popup, '300円で買う');
    for (const key of ['Enter', 'Space']) {
      await buy.focus().catch(() => undefined);
      // 押しっぱなしのキーは、離すまで、押した知らせが続く。
      for (let times = 0; times < 20; times += 1) {
        await popup.keyboard.down(key);
        await popup.waitForTimeout(40);
      }
      await popup.waitForTimeout(1_200);
      expect(await buy.isDisabled()).toBe(true);
      await popup.keyboard.up(key);
      for (let times = 0; times < 15; times += 1) {
        await popup.keyboard.press(key);
        await popup.waitForTimeout(100);
      }
      expect(await buy.isDisabled()).toBe(true);
    }
    for (let times = 0; times < 15; times += 1) {
      await buy.click({ force: true, noWaitAfter: true });
      await popup.waitForTimeout(100);
    }
    expect(await buy.isDisabled()).toBe(true);
    // 手を離して1秒たてば、キーでも買える。
    await expect.poll(() => buy.isEnabled()).toBe(true);
    await buy.focus();
    await popup.keyboard.press('Enter');
    await closeWith(popup, 'ゲームに戻る');
    await log(page, 'ステージ2へようこそ');
  });

  test('TC-3-03: キャンセルすると何も付かず、続けてもう一度買える', async () => {
    const page = await open();
    // ゲームに返った答えを、あとで確かめるために取っておくボタン。
    await page.evaluate(
      `document.body.insertAdjacentHTML('beforeend', '<button id="ask">買う</button>');
      document.querySelector('#ask').onclick = () => (answer = gameShop.buy('stage2')); undefined`,
    );
    const popup = await popupOf(page, '#ask');
    await signIn(popup, newEmail());
    await closeWith(popup, 'キャンセル');
    expect(await page.evaluate('answer')).toBe(false);
    expect(await page.locator('#log').innerText()).toBe('');
    await page.reload();
    expect(await page.evaluate('gameShop.items()')).toEqual([]);
    // 2回目はログインしたままなので、すぐ値段が出る。
    const again = await popupOf(page, '#stage2');
    await button(again, '300円で買う').click();
    await button(again, 'ゲームに戻る').click();
    await log(page, 'ステージ2へようこそ');
  });

  test('TC-38-06: マイページから退会すると、買った品が使えなくなり、入れなくなる', async () => {
    const page = await open();
    const popup = await popupOf(page, '#stage2');
    const email = newEmail();
    await signIn(popup, email);
    await button(popup, '300円で買う').click();
    await closeWith(popup, 'ゲームに戻る');
    await log(page, 'ステージ2へようこそ');

    const account = await page.context().newPage();
    await account.goto(`${SERVICE}/account`);
    // 練習用の環境では、どの購入もテスト購入なので、持ち物には出ない。
    await see(account, '使える持ち物はありません');
    await button(account, '退会する').click();
    await see(account, '使えなくなる持ち物はありません');
    const before = dev.mark();
    await button(account, '確認コードを送る').click();
    const code = await dev.printed(new RegExp(`確認コード (\\d{6}) \\(${email}\\)`), before);
    await account.locator('input[name=recheck-code]').fill(code);
    await button(account, 'この内容で退会する').click();
    await see(account, '退会しました');
    await account.reload();
    await account.locator('input[name=email]').waitFor();
    // 端末の証明は、次の再確認まで使える。退会のあとに出すリンクで開くと、すぐに消える。
    await page.reload();
    expect(await page.evaluate('gameShop.items()')).toMatchObject([{ id: 'stage2' }]);
    await account.goto(recheckUrl(page.url()));
    await expect.poll(() => account.evaluate('gameShop.items()')).toEqual([]);
  });

  test('TC-3-04: 小窓を閉じただけでも、ゲームは続けられる', async () => {
    const page = await open();
    const popup = await popupOf(page, '#stage2');
    await see(popup, 'ログインまたは会員登録');
    await popup.close();
    // 閉じたことにゲームが気づくまでは、次の購入を始められない。開くまで押す。
    const press = () => page.locator('#stage2').click();
    await expect
      .poll(async () => (await press(), page.context().pages().length), {
        timeout: STEP_MS,
      })
      .toBe(2);
    const again = page.context().pages()[1] ?? page;
    await see(again, 'ログインまたは会員登録');
  });
});

describe('ページごと移って買うゲーム', () => {
  const buy = (page: Page) => page.locator('#buy-food10:not([disabled])');
  const open = async () => {
    const page = await newDevice();
    await page.goto(GOLDFISH);
    await buy(page).waitFor();
    return page;
  };
  const isTenfold = async (page: Page) => {
    await buy(page).or(page.locator('#restore:not([disabled])')).first().waitFor();
    return (await page.locator('#rate').innerText()).includes('10');
  };

  test('TC-3-05: 買うとゲームに戻ってすぐ効き、別の端末でも戻せる', async () => {
    const email = newEmail();
    const page = await open();
    expect(await isTenfold(page)).toBe(false);
    await buy(page).click();
    await signIn(page, email);
    await button(page, '300円で買う').click();
    await button(page, 'ゲームに戻る').click();
    await page.waitForURL(`${GOLDFISH}/**`);
    await page.locator('#rate').filter({ hasText: '10' }).waitFor();

    const other = await open();
    expect(await isTenfold(other)).toBe(false);
    await other.locator('#restore').click();
    await signIn(other, email);
    await see(other, 'えさ10倍');
    await button(other, /戻す/).click();
    await other.waitForURL(`${GOLDFISH}/**`);
    await other.locator('#rate').filter({ hasText: '10' }).waitFor();
  });

  test('TC-3-06: ブラウザの「戻る」で帰っても、また買える', async () => {
    const page = await open();
    await buy(page).click();
    await see(page, 'ログインまたは会員登録');
    await page.goBack();
    await buy(page).click();
    await see(page, 'ログインまたは会員登録');
  });
});

describe('振込の承認の画面', () => {
  const APPROVE = 'http://localhost:8789';
  /** 画面の決まり(CSP)に断られた動きが、1つもないこと。 */
  const open = async (hash = '') => {
    const page = await newDevice();
    const refused: string[] = [];
    page.on('console', (line) => {
      // アイコンは、画面が頼まなくても、ブラウザが自分で読みに行く。
      if (/Content.Security.Policy/i.test(line.text()) && !line.text().includes('/favicon.ico'))
        refused.push(line.text());
    });
    // コンソールに出さないブラウザもあるので、画面の側でも集める。
    await page.addInitScript(() => {
      addEventListener('securitypolicyviolation', ({ violatedDirective, blockedURI }) =>
        console.log(`content-security-policy: ${violatedDirective} ${blockedURI}`),
      );
    });
    await page.goto(`${APPROVE}/${hash}`);
    return { page, refused };
  };
  const statement = writeStatement({
    ...{ payoutId: randomUUID(), attempt: 1, developerId: randomUUID(), amount: 9_000 },
    ...{ previous: 1_000, orders: 3, restored: 0, restoredOrders: 0, shortage: 0 },
    ...{ account: 'acct_1', bankId: 'ba_1', holder: 'ヤマダ ハナ', last4: '1234' },
  });

  test('TC-161-70: 承認の画面が、通信を断つ決まりのままで開き、見せる中身が出る', async () => {
    const { page, refused } = await open();
    await button(page, 'この端末を登録する').waitFor();
    await page.goto(signLink(APPROVE, statement));
    await see(page, 'ヤマダ ハナ');
    expect(refused).toEqual([]);
    // 決まりが本当に効いていて、画面の外へは送れない。
    const isSent = await page.evaluate(() =>
      fetch('/', { method: 'POST' }).then(
        () => true,
        () => false,
      ),
    );
    expect(isSent).toBe(false);
    expect(refused).not.toEqual([]);
  });

  // 作り物のパスキーを差し込めるのは、Chromium だけ。ほかのブラウザでは、飛ばさずに、はじめから数に入れない。
  if (name === 'chromium') {
    test('TC-161-71: 登録で出た1行と、見せた文への署名を、振込のプログラムと同じ確かめ方で受け付ける', async () => {
      const { page } = await open();
      const devtools = await page.context().newCDPSession(page);
      await devtools.send('WebAuthn.enable');
      await devtools.send('WebAuthn.addVirtualAuthenticator', {
        options: {
          ...{ protocol: 'ctap2', transport: 'internal', hasResidentKey: true },
          ...{ hasUserVerification: true, isUserVerified: true },
        },
      });
      await page.locator('input[name=name]').fill('田中');
      await button(page, 'この端末を登録する').click();
      const approvers = readApprovers((await page.locator('main pre').innerText()).trim());

      await page.goto(signLink(APPROVE, statement));
      await see(page, 'ヤマダ ハナ');
      await button(page, 'パスキーで承認する').click();
      await page.waitForURL(`${SERVICE}/ops#/approved/**`);
      const packed = page.url().split('/').at(-1) ?? '';
      const signed = JSON.parse(Buffer.from(packed, 'base64url').toString()) as SignedStatement;
      expect(signed.statement).toBe(statement);
      const challenge = statementChallenge(signed.statement);
      expect(isApproved(APPROVE, approvers ?? [], challenge, signed)).toBe(true);
      expect(isApproved(APPROVE, approvers ?? [], statementChallenge('ほか'), signed)).toBe(false);
    });
  }
});

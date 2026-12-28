/** 会員に見せる文を、日本語と英語で出す。 */
import { randomUUID } from 'node:crypto';
import { glob, readFile } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test } from 'vitest';
import { en as accountEn, ja as accountJa } from '../apps/console/src/account-text.ts';
import {
  flagReasons,
  languageOf,
  pageLanguage,
  reportSymptoms,
  usageSteps,
} from '@game-api/contracts';
import type { CoreOptions } from '@game-api/core';
import { schema } from '@game-api/db';
import { SERVICE_NAME } from '@game-api/sdk/service';
import { windowTexts } from '@game-api/window/screens';
import { refusals } from '@game-api/window/text';
import { refusalsEn } from '@game-api/window/text-en';
import { openPage } from './support/browser.ts';
import { scriptedChecks } from './support/checks.ts';
import { createHarness, GAME_ORIGIN, sdkTag } from './support/harness.ts';
import { CardPayments, createService } from './support/service.ts';

const JAPANESE = /[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]/;

/** 名前と額を並べるだけで、どちらの言葉でも同じになる所。 */
const SAME = ['undelivered.line.1'];

/** 表の中の文を、「場所: 文」に並べる。文を作る関数には、日本語を含まない値を渡す。 */
function wordsOf(table: object, path = ''): [string, string][] {
  return Object.entries(table).flatMap(([key, value]: [string, unknown]) => {
    const at = `${path}${key}`;
    if (typeof value === 'string') return [[at, value]] as [string, string][];
    if (typeof value === 'function') return wordsOf({ [at]: sayWith(at, value as Say) });
    return wordsOf((value ?? {}), `${at}.`);
  });
}
type Say = (...values: unknown[]) => unknown;

function sayWith(at: string, say: Say): unknown {
  const key = at.split('.').at(-1) ?? '';
  const when = '2026-12-28T03:00:00.000Z';
  if (key === 'money') return [say(1_200, 'JPY'), say(1_234, 'USD')];
  if (['time', 'day'].includes(key)) return say(when);
  if (key === 'agree') return (say('TERMS', 'PRIVACY') as unknown[]).join('');
  if (key === 'notCharged') return Object.keys(refusals).map((reason) => say(reason));
  if (['title', 'found', 'none', 'bought', 'lead', 'unlock'].includes(key)) {
    return at.includes('report')
      ? say('Stage')
      : [say({ name: 'Stage' }, 1), say({ name: 'Stage' }, 2)];
  }
  if (key === 'line')
    return [say('Jan 1', 'Stage', 5, '¥100'), say('Jan 1', 'Stage', null, '¥100')];
  if (['times', 'gacha', 'draw'].includes(key)) return [say(1, '¥100'), say(10, '¥100')];
  if (key === 'range') return [say('Age', '1', ''), say('Age', '1', '9')];
  return say('Stage', '1', '9');
}

async function setup(options: Pick<Partial<CoreOptions>, 'checks'> = {}) {
  const cards = new CardPayments({ secret: 'test-secret', minimumAmount: 50 });
  const h = await createHarness({ providers: [cards], ...options });
  onTestFinished(h.close);
  const s = createService(h);
  const { developer, game } = await h.newGame({
    items: { sword: { name: 'Sword' }, shield: { name: 'Shield' } },
    products: {
      stage2: { name: 'Stage 2', price: 300 },
      gacha: {
        ...{ name: 'Weapons', prices: { 1: 100, 5: 500 } },
        odds: { sword: 50, shield: 50 },
      },
    },
  });
  await h.db.update(schema.games).set({ name: 'My Game' }).where(eq(schema.games.id, game.id));
  return { ...h, ...s, cards, developer, game };
}

describe('英語と日本語の文', () => {
  test('TC-50-01: ブラウザの設定から決め、画面で選んだものがあれば、それを使う', () => {
    const cases: [string | null, 'ja' | 'en'][] = [
      ['ja', 'ja'],
      ['ja-JP,ja;q=0.9,en-US;q=0.8', 'ja'],
      ['en-US,en;q=0.9,ja;q=0.8', 'en'],
      ['ja;q=0.5, en-GB', 'en'],
      ['fr-FR,fr;q=0.9,ja;q=0.1', 'ja'],
      ['fr-FR,ja;q=0', 'en'],
      ['zh-CN', 'en'],
      // 何も決めていない道具から呼ばれたとき。
      ['*', 'ja'],
      ['', 'ja'],
      [null, 'ja'],
    ];
    for (const [accept, lang] of cases)
      expect([accept, languageOf(accept)]).toEqual([accept, lang]);
    const page = (cookie: string) => pageLanguage(new Headers({ cookie, 'accept-language': 'ja' }));
    expect(page('a=1; lang=en')).toBe('en');
    expect(page('lang=ja')).toBe('ja');
    expect(page('lang=<b>')).toBe('ja');
    expect(page('other_lang=en')).toBe('ja');
  });

  test('TC-50-02: どちらかの言葉にしかない文がない', () => {
    const tables = [
      { ja: windowTexts.ja, en: windowTexts.en },
      { ja: accountJa, en: accountEn },
      { ja: refusals, en: refusalsEn },
      { ja: { ...usageSteps.ja }, en: { ...usageSteps.en } },
      { ja: reportSymptoms.ja, en: reportSymptoms.en },
      { ja: flagReasons.ja, en: flagReasons.en },
    ];
    for (const { ja, en } of tables) {
      const [japanese, english] = [wordsOf(ja), new Map(wordsOf(en))];
      expect([...english.keys()]).toEqual(japanese.map(([at]) => at));
      expect([...english].filter(([, words]) => JAPANESE.test(words))).toEqual([]);
      // 訳し忘れて、日本語の表をそのまま写した所。空の文、記号だけの文、記録の額は、同じになる。
      const isSame = ([at, words]: [string, string]) =>
        /[^\d\s$¥.,]/.test(words) && english.get(at) === words && !SAME.includes(at);
      expect(japanese.filter(isSame)).toEqual([]);
    }
  });

  test('TC-50-03: コードに並べて書いた文も、英語の側に日本語が残っていない', async () => {
    const found: string[] = [];
    let count = 0;
    for await (const file of glob('{packages,apps}/*/src/**/*.ts')) {
      const code = await readFile(file, 'utf8');
      for (const [, , words = ''] of code.matchAll(/\ben: (['"`])((?:\\.|(?!\1).)*)\1/gs)) {
        count += 1;
        if (JAPANESE.test(words)) found.push(`${file}: ${words}`);
      }
    }
    expect(found).toEqual([]);
    expect(count).toBeGreaterThan(80);
  });
});

/** サービスの名前は、どの言葉でも同じものを出す。 */
const hasJapanese = (shown: string) => JAPANESE.test(shown.replaceAll(SERVICE_NAME, ''));

describe('英語の設定のブラウザ', () => {
  const html = (id: string) =>
    `${sdkTag(id)}<button id="buy" onclick="hub.buy('stage2').then((r) => (document.title = String(r)))"></button><button id="gacha" onclick="hub.gacha('gacha').then((r) => (document.title = r.length + ' items'))"></button><button id="restore" onclick="hub.restore()"></button>`;

  test('TC-50-04: 会員登録から支払いまで、日本語が1つも出ない', async () => {
    const s = await setup();
    const phone = s.device({ language: 'en-US' });
    const page = await phone.openGame(html(s.game.id), `${GAME_ORIGIN}/`);
    const seen: string[] = [];
    const see = async (text: string) => seen.push(await page.see(text));
    const email = `${randomUUID()}@example.com`;
    page.click('#buy');
    await see('Sign in or create an account');
    await page.type('email', email);
    await page.press('Continue');
    await see(`Sent to ${email}`);
    await page.type('code', '000000');
    await page.press('Sign in');
    await see('That code is not right');
    await page.type('code', s.codes.get(email) ?? '');
    await page.press('Sign in');
    await see('Buy for ¥300');
    await page.press('Report this game or item');
    await see('What is wrong with "My Game"?');
    await page.press('Back');
    await page.press('Buy for ¥300');
    await see('Enter your date of birth');
    await page.type('birthDate', '2020-01-01');
    await page.press('Continue');
    await see('You must be at least 18 years old to buy');
    await page.press('Cancel');
    await page.wait(() => expect(page.document.title).toBe('false'));
    const user = await s.db.query.users.findFirst({ where: eq(schema.users.email, email) });
    await s.db
      .update(schema.users)
      .set({ birthDate: '1990-01-01' })
      .where(eq(schema.users.id, user?.id ?? ''));

    page.click('#gacha');
    await see('Chances for each draw');
    await page.press('1 draw for ¥100');
    await page.press('カードで支払う'); // 決済会社の部品の代わり。
    await see('Results of 1 draw');
    await page.press('Back to the game');
    await page.closed();
    page.click('#restore');
    await see('Shared with the game');
    await page.press('Restore');
    await page.closed();

    // 断るわけも、ログインの前から英語で出る。
    s.place.country = 'US';
    page.click('#buy');
    await see('Not available in your country (United States) yet');
    expect(seen.filter(hasJapanese)).toEqual([]);
    expect(phone.errors).toEqual([]);
  });

  test('TC-50-05: 途中で言葉を替えると、入れた文字を残して替わり、次に開いたページでも続く', async () => {
    const s = await setup();
    const phone = s.device({ language: 'ja-JP' });
    const page = await phone.openGame(html(s.game.id), `${GAME_ORIGIN}/`);
    const email = `${randomUUID()}@example.com`;
    page.click('#buy');
    await page.see('ログインか会員登録');
    await page.type('email', email);
    page.pickLanguage('en');
    expect(await page.see('Sign in or create an account')).not.toMatch(JAPANESE);
    // 打ち直さなくても送れる。
    await page.press('Continue');
    await page.see(`Sent to ${email}`);
    page.pickLanguage('ja');
    await page.see(`${email} に送りました`);
    page.pickLanguage('en');
    await page.type('code', s.codes.get(email) ?? '');
    await page.press('Sign in');
    await page.press('Buy for ¥300');
    await page.type('birthDate', '2999-01-01');
    await page.press('Continue');
    // サーバーの返事も、選んだ言葉になる。
    await page.see('The date of birth is not valid');
    page.closePopup();
    await page.wait(() => expect(page.document.title).toBe('false'));

    // 選んだ回数も残る。
    page.click('#gacha');
    await page.see('1 draw for ¥100');
    await page.choose('5 draws');
    page.pickLanguage('ja');
    await page.see('5回引く（500円）');
    page.pickLanguage('en');
    await page.see('5 draws for ¥500');
    page.closePopup();
    await page.closed();

    const account = await phone.openAccount();
    expect(account.document.title).toMatch(/^Your .+ account$/);
    expect(hasJapanese(await account.see('Connected games and items'))).toBe(false);
    account.pickLanguage('ja');
    await account.see('つないだゲームと持ち物');
    expect(phone.errors).toEqual([]);
  });

  test('TC-50-06: 番号を送っている間に言葉を替えても、二重には送れない', async () => {
    const s = await setup();
    const page = await s.device().openGame(html(s.game.id), `${GAME_ORIGIN}/`);
    page.click('#buy');
    await page.see('ログインか会員登録');
    await page.type('email', `${randomUUID()}@example.com`);
    const send = s.hold();
    await page.press('続ける');
    page.pickLanguage('en');
    expect(await page.see('ログインか会員登録')).toContain('続ける');
    await expect(page.press('続ける')).rejects.toThrow();
    send();
    await page.see('Enter the code we sent');
  });

  test('TC-50-07: マイページで、使えない品を知らせるところまで英語で進める', async () => {
    const s = await setup({ checks: scriptedChecks().checks });
    // 開発者がテスト購入をして、動くと確かめてから売る。
    const maker = await s.db.query.developers.findFirst({
      where: eq(schema.developers.id, s.developer.developerId),
    });
    await s.buy(await s.newPlayer(s.game.id, maker?.userId ?? ''), 'stage2');
    await s.core.runChecks();
    const email = `${randomUUID()}@example.com`;
    const player = await s.newPlayer(s.game.id, await s.newUser({ email }));
    await s.buy(player, 'stage2');
    const phone = s.device({ language: 'en-GB' });
    const page = await phone.openAccount();
    const seen: string[] = [];
    const see = async (text: string) => seen.push(await page.see(text));
    await see('Sign in or create an account');
    await page.type('email', email);
    await page.press('Continue');
    await see(`Sent to ${email}`);
    await page.type('code', s.codes.get(email) ?? '');
    await page.press('Sign in');
    await see('Stage 2 ×1');
    await page.press('Not working?');
    await see('What happened?');
    await page.press('Report the problem');
    await see('Checking automatically');
    await s.core.runChecks();
    await see('Press "Restore purchases" in the game');
    await page.press('Still not working');
    await see('Our team is checking');
    await page.press('Delete account');
    await see('You will lose all of the items below');
    expect(seen.filter(hasJapanese)).toEqual([]);
    expect(phone.errors).toEqual([]);
  });

  test('TC-50-08: 支払いの画面と提供割合のページも、その人の言葉で出す', async () => {
    const s = await setup();
    const asked: string[] = [];
    const { cards: provider } = s;
    const create = provider.createCheckout.bind(provider);
    provider.createCheckout = (input) => {
      asked.push(input.locale);
      return create(input);
    };
    for (const language of ['en-US', 'ja-JP']) {
      const email = `${randomUUID()}@example.com`;
      const userId = await s.newUser({ email });
      const { id } = await s.order(await s.newPlayer(s.game.id, userId), 'stage2');
      const phone = s.device({ language });
      await phone.logIn(email);
      const answer = await phone.request(`/app/orders/${id}/checkout`, { method: 'POST' });
      expect(answer.status).toBe(200);
      const odds = await (await phone.request(`/games/${s.game.id}/odds`)).text();
      expect(JAPANESE.test(odds)).toBe(language === 'ja-JP');
      expect(odds).toContain(language === 'ja-JP' ? '5回500円' : '5 draws for ¥500');
    }
    expect(asked).toEqual(['en', 'ja']);
  });

  test('TC-50-09: ゲームのページに出す誤りも、ブラウザの言葉で伝える', async () => {
    const s = await setup();
    const open = (language: string, id = s.game.id) =>
      openPage({
        ...{ app: s.app, html: html(id), url: `${GAME_ORIGIN}/`, language },
        ...{ user: { id: null }, screen: () => Promise.resolve(null) },
      });
    const english = await open('en-US', '');
    await expect(english.sdk.buy('stage2')).rejects.toThrow('Add data-game="your game ID"');
    const japanese = await open('ja', '');
    await expect(japanese.sdk.buy('stage2')).rejects.toThrow('data-game="ゲームのID" を付けて');
  });
});

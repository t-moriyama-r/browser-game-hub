/** ITEM_SECRET を控えごと失くしたあとの、立て直し。 */
import { randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { createApp } from '@game-api/api';
import { PracticeReviewer, type FetchFile } from '@game-api/checks';
import { PracticeRunner } from '@game-api/checks/practice';
import { SDK_PATH, type ItemData } from '@game-api/contracts';
import { lockFile } from '@game-api/contracts/locked';
import { generateProofKey, readFormerGames, type CoreOptions } from '@game-api/core';
import { schema } from '@game-api/db';
import type { PurchaseScreen } from '@game-api/sdk/host';
import { openPage, SERVICE, type PageOptions } from './support/browser.ts';
import { checkedGame } from './support/checked-game.ts';
import { gameHtml } from './support/games.ts';
import { by, catalog, GAME_ORIGIN, temporaryHarness } from './support/harness.ts';
import { notify } from './support/notify.ts';

const { auditLogs, entitlementChanges, items } = schema;
const DAY = 24 * 60 * 60 * 1000;
const proofKey = await generateProofKey();
const FILE = 'stage2.json.lock';
const bytes = (text: string) => new Uint8Array(Buffer.from(text));
type Harness = Awaited<ReturnType<typeof temporaryHarness>>;

const who = by('控えごと失くした');

/** 前の値を失くし、新しい値だけで動かす。データベースは、このファイルのほかのテストと分け合っている。 */
async function lose(options: Partial<CoreOptions> = {}) {
  const itemSecret = randomUUID();
  const fresh = await temporaryHarness({ proofKey, ...options, itemSecret });
  const recover = async () => {
    const lost = await fresh.core.findLostSecret();
    const done = await fresh.core.replaceLostSecret(who, lost?.itemKeys ?? 0);
    const formerGames = readFormerGames(done.formerGames) ?? undefined;
    if (!formerGames) throw new Error('FORMER_GAMES が読めません');
    const after = await temporaryHarness({ proofKey, ...options, itemSecret, formerGames });
    return { ...after, done, itemSecret, formerGames };
  };
  return { fresh, recover };
}

const appOf = ({ core }: Pick<Harness, 'core'>) =>
  createApp({
    ...{ core, serviceOrigin: SERVICE, countryOf: () => 'JP' },
    auth: { authenticate: (request) => request.headers.get('x-user') },
  });

test('TC-175-01: 先に数だけを見せる。鍵の数を入れ直すまで、何も変えない。立て直すと、貼った1行のままで動く', async () => {
  const h = await temporaryHarness({ proofKey });
  expect(await h.core.findLostSecret()).toBeNull();
  const { developer, game } = await h.newGame();
  await h.core.takeItemKeys(developer, game.id, ['stage2', 'sword']);
  await expect(h.core.replaceLostSecret(who, 0)).rejects.toMatchObject({
    code: 'conflict',
  });

  const { fresh, recover } = await lose();
  const name = async (own: Pick<Harness, 'core'>, id: string) =>
    (await appOf(own).request(`/v1/games/${id}/name`)).status;
  expect(await name(fresh, game.id)).toBe(404);
  const rows = () => h.db.select().from(items).orderBy(items.id);
  const before = await rows();
  expect(await fresh.core.findLostSecret()).toEqual({
    ...{ games: 1, itemKeys: 2, products: 0, cards: 0 },
  });
  await expect(fresh.core.replaceLostSecret(who, 1)).rejects.toMatchObject({
    code: 'conflict',
  });
  expect(await rows()).toEqual(before);
  expect(await fresh.core.checkItemSecret()).toBe(false);

  const after = await recover();
  expect(after.done).toMatchObject({ games: 1, itemKeys: 2 });
  expect(await name(after, game.id)).toBe(200);
  expect(await after.core.checkItemSecret()).toBe(true);
  expect(await after.core.findLostSecret()).toBeNull();
  // 1行を入れるまでは、まだ動かない。もう一度動かしても、同じ1行が出る。
  expect(await fresh.core.findLostSecret()).toMatchObject({ games: 1, itemKeys: 0 });
  const again = await fresh.core.replaceLostSecret(who, 0);
  expect(again.formerGames).toBe(after.done.formerGames);
  const logs = await h.db.query.auditLogs.findMany({
    where: eq(auditLogs.action, 'service.keys_replaced'),
  });
  expect(logs).toHaveLength(2);
  expect(logs[0]?.actor).toMatch(/^operator:/);
  expect(logs.map(({ detail }) => detail.reason)).toEqual(['控えごと失くした', '控えごと失くした']);
});

test('TC-175-02: 立て直したあとも、作っていない番号はデータベースに聞かずに断る。そのあと合言葉を替えても動く', async () => {
  const h = await temporaryHarness({ proofKey });
  const { game } = await h.newGame();
  const { recover } = await lose();
  const after = await recover();
  const { core } = after;
  const flipped = game.id.replace(/.$/, (last) => (last === '0' ? '1' : '0'));
  expect([game.id, game.id.toUpperCase()].map((id) => core.isGameId(id))).toEqual([true, true]);
  for (const id of [flipped, randomUUID(), 'none']) expect(core.isGameId(id)).toBe(false);
  // 立て直したあとに作ったゲームは、1行になくても動く。
  const { game: later } = await after.newGame();
  expect(core.isGameId(later.id)).toBe(true);

  const { itemSecret, formerGames } = after;
  const rotated = async (options: Partial<CoreOptions>) =>
    (await temporaryHarness({ proofKey, itemSecret: 'next', formerGames, ...options })).core;
  const moved = await rotated({ formerItemSecrets: [itemSecret] });
  expect([game.id, later.id].map((id) => moved.isGameId(id))).toEqual([true, true]);
  // 目印は合言葉と組なので、合言葉がなければ、目印だけでは通らない。
  expect((await rotated({})).isGameId(game.id)).toBe(false);
});

test('TC-175-03: FORMER_GAMES は、途中で切れていれば読まない', () => {
  const line = randomBytes(12).toString('base64url');
  expect(readFormerGames(line)?.size).toBe(2);
  expect(readFormerGames('')?.size).toBe(0);
  for (const wrong of [line.slice(1), `${line} `, `${line.slice(0, 7)}=`])
    expect(readFormerGames(wrong), wrong).toBeNull();
});

test('TC-175-04: 止めてあるカードは、立て直したあとも止まったまま。どのカードかを、決済会社に聞き直す', async () => {
  const options = {
    cardRule: { monthlyLimit: null, stopDays: 90 },
    // 申し立てが2件届いても、ゲームごとは止めない。
    sellerRules: { newDeveloperMonthlySales: null, stopSalesAfterReports: 9 },
  };
  const h = await temporaryHarness({ proofKey, ...options });
  const { game } = await h.newGame();
  const card = `card-${randomUUID()}`;
  const enter = async (own: Pick<Harness, 'core' | 'newPlayer' | 'order'>) => {
    const player = await own.newPlayer(game.id);
    const order = await own.order(player, 'stage2');
    await own.core.startCheckout(player.userId, order.id);
    const { headers, body } = h.provider.signedAuthorization({
      ...{ orderId: order.id, amount: order.amount, cardCountry: 'JP', cardId: card },
    });
    const input = { headers: new Headers(headers), rawBody: body };
    const result = await notify(own.core, 'fake', input);
    return { ...order, result: 'reason' in result ? result.reason : result.status };
  };
  const [disputed, later] = [await enter(h), await enter(h)];
  for (const { id, amount, result } of [disputed, later]) {
    expect(result).toBe('applied');
    await h.pay(id, amount);
  }
  await h.risk('payment.disputed', disputed.id, { disputeId: 'd1' });
  expect((await enter(h)).result).toBe('card_stopped');

  const { recover } = await lose({ ...options, providers: [h.provider] });
  const after = await recover();
  expect(after.done.cards).toBe(1);
  await after.core.tidyCards();
  expect((await enter(after)).result).toBe('card_stopped');
  // 前に払った注文への申し立ては、立て直したあとに届くこともある。
  await after.core.allowStoppedCard(disputed.id, by());
  expect((await enter(after)).result).toBe('applied');
  const { headers, body } = h.provider.signedRiskEvent('payment.disputed', later.id, {
    disputeId: 'd2',
  });
  await notify(after.core, 'fake', { headers: new Headers(headers), rawBody: body });
  await after.core.tidyCards();
  expect((await enter(after)).result).toBe('card_stopped');
});

describe('買った人のゲーム', () => {
  /** stage2 を買った人が、ゲームを開いている。 */
  async function playing(own: Harness, data?: ItemData) {
    const { developer, game } = await own.newGame();
    const product = catalog.products.stage2;
    if (!product) throw new Error('stage2');
    if (data) {
      const list = { stage2: { name: 'ステージ2', data } };
      await own.core.putProduct(developer, game.id, 'stage2', { items: list, product });
    }
    const user = { id: await own.newUser() };
    const pageOf = (now: Harness): PageOptions => {
      const screen: PurchaseScreen = async ({ id }, { api }) => {
        const order = await api.createOrder(id);
        await api.startCheckout(order.id);
        await now.pay(order.id, order.amount);
        return { orderIds: [order.id] };
      };
      return {
        ...{ app: appOf(now), url: `${GAME_ORIGIN}/my-game/`, user, screen },
        html: `<script src="${SERVICE}${SDK_PATH}" data-game="${game.id}"></script>`,
      };
    };
    /** 開発者が、管理画面でファイルを暗号化して置く。 */
    const convert = async (now: Harness, text: string) => {
      const { keys } = await now.core.takeItemKeys(developer, game.id, ['stage2']);
      const file = await lockFile(bytes(text), { itemId: 'stage2', key: keys.stage2 ?? '' });
      return { [`/my-game/${FILE}`]: file };
    };
    return { developer, game, pageOf, convert };
  }
  /** 付いた直後の印があると必ず読み直すので、あとの印がなくても通ってしまう。 */
  const ageMarks = ({ db }: Harness) =>
    db.update(entitlementChanges).set({ at: sql`${entitlementChanges.at} - interval '1 hour'` });

  test('TC-175-05: 開発者がファイルを作り直すまでは前のまま開き、作り直したら、待たずに新しい鍵を受け取って開く', async () => {
    const h = await temporaryHarness({ proofKey });
    const t = await playing(h);
    const files = await t.convert(h, '前の中身');
    const first = await openPage({ ...t.pageOf(h), files });
    await first.sdk.buy('stage2');
    const storage = first.storage();
    await ageMarks(h);

    const { recover } = await lose();
    const after = await recover();
    const old = await openPage({ ...t.pageOf(after), files, storage });
    expect(await (await old.sdk.open(FILE))?.text()).toBe('前の中身');
    expect(old.requests).toEqual([]);

    const renewed = await t.convert(after, '新しい中身');
    const again = await openPage({ ...t.pageOf(after), files: renewed, storage });
    expect(await (await again.sdk.open(FILE))?.text()).toBe('新しい中身');
    expect(again.requests.map(({ path }) => path)).toEqual(['/v1/me/proof/renew']);
    // 受け取ったあとは、もう聞かない。
    const last = await openPage({ ...t.pageOf(after), files: renewed, storage: again.storage() });
    expect(await (await last.sdk.open(FILE))?.text()).toBe('新しい中身');
    expect(last.requests).toEqual([]);

    // 立て直したあとに買う人も開ける。
    const page = { ...t.pageOf(after), files: renewed, user: { id: await after.newUser() } };
    const newcomer = await openPage(page);
    await newcomer.sdk.buy('stage2');
    expect(await (await newcomer.sdk.open(FILE))?.text()).toBe('新しい中身');
  });

  test('TC-175-06: ファイルが壊れているときに聞き直すのは、ページを開くたびに1回だけ', async () => {
    const h = await temporaryHarness({ proofKey });
    const t = await playing(h);
    const files = await t.convert(h, '中身');
    const first = await openPage({ ...t.pageOf(h), files });
    await first.sdk.buy('stage2');
    const broken = { [`/my-game/${FILE}`]: files[`/my-game/${FILE}`]?.slice(0, -3) ?? '' };
    const page = await openPage({ ...t.pageOf(h), files: broken, storage: first.storage() });
    for (let i = 0; i < 3; i += 1)
      await expect(page.sdk.open(FILE)).rejects.toMatchObject({ code: 'locked_file' });
    expect(page.requests).toHaveLength(1);
  });

  test('TC-175-07: 性能は、開発者が何もしなくても、前に買った人にもあとから買う人にも届く', async () => {
    const h = await temporaryHarness({ proofKey });
    const t = await playing(h, { attack: 30 });
    const first = await openPage(t.pageOf(h));
    await first.sdk.buy('stage2');
    expect((await first.sdk.items())[0]?.data).toEqual({ attack: 30 });
    await ageMarks(h);
    const { recover } = await lose();
    const after = await recover();
    const again = await openPage({ ...t.pageOf(after), storage: first.storage() });
    await vi.waitFor(async () => {
      expect((await again.sdk.items())[0]?.data).toEqual({ attack: 30 });
      expect(again.requests.map(({ path }) => path.replace(/[?].*/, ''))).toContain(
        `/v1/games/${t.game.id}/item-data`,
      );
    });
    // 新しいファイルに替わったあとも、性能が消えない。
    const later = await openPage({ ...t.pageOf(after), storage: again.storage() });
    expect((await later.sdk.items())[0]?.data).toEqual({ attack: 30 });
    const newcomer = await openPage({ ...t.pageOf(after), user: { id: await after.newUser() } });
    await newcomer.sdk.buy('stage2');
    expect((await newcomer.sdk.items())[0]?.data).toEqual({ attack: 30 });
  });
});

describe('売る前の確認', () => {
  const READS = `
    const paid = items.some(({ id }) => id === 'stage2') ? await gameShop.open('stage2.json.lock') : null;
    text('stage', paid ? JSON.parse(await paid.text()).title + 'で遊べます' : 'ステージ1だけ');`;

  test('TC-175-08: 守ったファイルのある商品だけを止め、開発者が作り直して頼むまで確かめない。直れば売り始める', async () => {
    const files: Record<string, string | Uint8Array> = {};
    const fetchFile: FetchFile = (asked) => {
      const content = files[asked];
      if (content === undefined) return Promise.resolve(null);
      const body = typeof content === 'string' ? bytes(content) : content;
      return Promise.resolve({ body, contentType: 'text/html' });
    };
    const runner = new PracticeRunner({ globalName: 'gameShop' });
    const t = await checkedGame(
      { reviewer: new PracticeReviewer(), runner, fetchFile },
      { proofKey },
    );
    const home = `${GAME_ORIGIN}/my-game/`;
    const lock = async (own: Pick<Harness, 'core'>) => {
      const { keys } = await own.core.takeItemKeys(t.developer, t.game.id, ['stage2']);
      const key = keys.stage2 ?? '';
      files[`${home}${FILE}`] = await lockFile(bytes('{"title":"雪の城"}'), {
        itemId: 'stage2',
        key,
      });
    };
    files[home] = gameHtml({ apply: READS }).replace(
      'function show(items)',
      'async function show(items)',
    );
    await lock(t);
    await t.core.createSecretKey(t.developer, t.game.id);
    await t.passed();
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    await t.subjects();
    t.sent.length = 0;

    const { fresh, recover } = await lose({ checks: { ...t.checks } });
    expect(await fresh.core.findLostSecret()).toMatchObject({ products: 1 });
    const after = await recover();
    const stateOf = async () => (await after.core.viewChecks(t.game.id))?.stage2;
    const stopped = { state: 'broken', reason: 'keys_lost' };
    expect(await stateOf()).toMatchObject(stopped);
    const player = await after.newPlayer(t.game.id);
    await expect(after.order(player, 'stage2')).rejects.toThrow('現在販売を止めています');
    await after.core.deliverMails();
    // 秘密鍵を持っているのは、このゲームだけ。ほかは、ほかのテストのゲームへの知らせ。
    const mails = after.sent.filter(({ text }) => text.includes('秘密鍵の作り直し'));
    expect(mails).toHaveLength(1);
    expect(mails[0]?.subject).toContain('ゲームの設定をやり直してください');
    expect(mails[0]?.text).toContain('有料のファイルの暗号化: ステージ2');

    // 見回りでは見に行かず、AI の費用もかけない。
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + DAY });
    onTestFinished(() => void vi.useRealTimers());
    await after.core.watchPages();
    await after.core.runChecks();
    expect(await stateOf()).toMatchObject(stopped);

    // 作り直す前のファイルのまま頼むと、動かないと分かる。作り直せば、ページが同じでも、もう一度見る。
    await after.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await after.core.runChecks();
    expect(await stateOf()).toMatchObject({ state: 'broken', note: null });
    expect((await stateOf())?.reason).not.toBe('keys_lost');
    await lock(after);
    await after.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await after.core.runChecks();
    expect(await stateOf()).toMatchObject({ state: 'passed' });
    expect((await after.order(player, 'stage2')).isTest).toBe(false);
  });
});

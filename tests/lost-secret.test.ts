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

const { auditLogs, entitlementChanges, items, productChecks, stoppedCards } = schema;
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
    ...{ games: 1, itemKeys: 2, restorable: 0, products: 0, cards: 0 },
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
  expect(logs).toHaveLength(1);
  expect(logs[0]).toMatchObject({
    ...{ actor: `operator:${who.operatorId}`, detail: { reason: '控えごと失くした', itemKeys: 2 } },
  });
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

  const { fresh, recover } = await lose({ ...options, providers: [h.provider] });
  const after = await recover();
  expect(after.done).toMatchObject({ cards: 1, unknownCards: 0 });
  expect((await enter(after)).result).toBe('card_stopped');
  // 済んだあとにもう一度動かしても、いまの印には触らない。
  const markOf = async () => (await h.db.select().from(stoppedCards)).map(({ mark }) => mark);
  const marked = await markOf();
  await fresh.core.replaceLostSecret(who, 0);
  expect(await markOf()).toEqual(marked);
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
    // 起動のときに、いくつものファイルをまとめて開くゲームもある。
    const opened = await Promise.all([1, 2, 3].map(() => again.sdk.open(FILE)));
    const texts = await Promise.all(opened.map((one) => one?.text() ?? Promise.resolve('')));
    expect(texts).toEqual(Array.from({ length: 3 }, () => '新しい中身'));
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

  test('TC-175-10: 新しい鍵の返事が遅くても、ゲームは止めない', async () => {
    const h = await temporaryHarness({ proofKey });
    const t = await playing(h, { attack: 30 });
    const first = await openPage(t.pageOf(h));
    await first.sdk.buy('stage2');
    await first.sdk.items();
    await ageMarks(h);
    const { recover } = await lose();
    const after = await recover();
    const app = appOf(after);
    const request = app.request.bind(app);
    let release = () => {};
    const held = new Promise<void>((next) => (release = next));
    app.request = async (...args) => {
      const [asked] = args;
      if (typeof asked === 'string' && asked.includes('/me/proof/renew')) await held;
      return request(...args);
    };
    const again = await openPage({ ...t.pageOf(after), app, storage: first.storage() });
    await vi.waitFor(async () => {
      await again.sdk.items();
      expect(again.requests.some(({ path }) => path.includes('/item-data'))).toBe(true);
    }, 10_000);
    const startedAt = Date.now();
    expect(await again.sdk.items()).toMatchObject([{ id: 'stage2' }]);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    release();
    await vi.waitFor(
      async () => expect((await again.sdk.items())[0]?.data).toEqual({ attack: 30 }),
      10_000,
    );
  }, 20_000);
});

test('TC-175-11: 同時に動かしても、作り直すのは1回だけ', async () => {
  const h = await temporaryHarness({ proofKey });
  const { developer, game } = await h.newGame();
  await h.core.takeItemKeys(developer, game.id, ['stage2']);
  const { fresh } = await lose();
  const { itemKeys = 0 } = (await fresh.core.findLostSecret()) ?? {};
  const both = await Promise.allSettled(
    [1, 2].map(() => fresh.core.replaceLostSecret(who, itemKeys)),
  );
  expect(both.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);
});

// ページを開いて確かめる回数が多い。
describe('売る前の確認', { timeout: 60_000 }, () => {
  const READS = `
    const paid = items.some(({ id }) => id === 'stage2') ? await gameShop.open('stage2.json.lock') : null;
    text('stage', paid ? JSON.parse(await paid.text()).title + 'で遊べます' : 'ステージ1だけ');`;
  const home = `${GAME_ORIGIN}/my-game/`;

  /** 守ったファイルのある stage2 を売っているゲーム。 */
  async function selling() {
    const files: Record<string, string | Uint8Array> = {};
    const fetchFile: FetchFile = (asked) => {
      const content = files[asked];
      if (content === undefined) return Promise.resolve(null);
      const body = typeof content === 'string' ? bytes(content) : content;
      return Promise.resolve({ body, contentType: 'text/html' });
    };
    const runner = new PracticeRunner({ globalName: 'gameShop' });
    const rules = { reviewer: new PracticeReviewer(), runner, fetchFile };
    const t = await checkedGame(rules, { proofKey });
    const keyOf = async (own: Pick<Harness, 'core'>) =>
      (await own.core.takeItemKeys(t.developer, t.game.id, ['stage2'])).keys.stage2 ?? '';
    const lock = async (own: Pick<Harness, 'core'>) => {
      const key = await keyOf(own);
      files[`${home}${FILE}`] = await lockFile(bytes('{"title":"雪の城"}'), {
        ...{ itemId: 'stage2', key },
      });
    };
    files[home] = gameHtml({ apply: READS }).replace(
      'function show(items)',
      'async function show(items)',
    );
    await lock(t);
    await t.passed();
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    await t.subjects();
    const id = await t.productId();
    const set = (values: Partial<typeof productChecks.$inferInsert>) =>
      t.db.update(productChecks).set(values).where(eq(productChecks.productId, id));
    const stateOf = async (own: Pick<Harness, 'core'>) =>
      (await own.core.viewChecks(t.game.id))?.stage2;
    const again = async (own: Pick<Harness, 'core'>) => {
      await own.core.recheckProduct(t.developer, t.game.id, 'stage2');
      await own.core.runChecks();
      return stateOf(own);
    };
    return { ...t, files, keyOf, lock, id, set, stateOfIn: stateOf, again };
  }
  const stopped = { state: 'broken', reason: 'keys_lost' };

  test('TC-175-08: 守ったファイルのある商品だけを止め、開発者が作り直して頼むまで確かめない。直れば売り始める', async () => {
    const t = await selling();
    await t.core.createSecretKey(t.developer, t.game.id);
    const { fresh, recover } = await lose({ checks: t.checks });
    expect(await fresh.core.findLostSecret()).toMatchObject({ products: 1 });
    const after = await recover();
    expect(await t.stateOfIn(after)).toMatchObject(stopped);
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
    expect(await t.stateOfIn(after)).toMatchObject(stopped);

    // 作り直す前のファイルのまま頼んでも、わけは変わらない。作り直せば、ページが同じでも売り始める。
    expect(await t.again(after)).toMatchObject({ ...stopped, note: null });
    await t.lock(after);
    expect(await t.again(after)).toMatchObject({ state: 'passed' });
    expect((await after.order(player, 'stage2')).isTest).toBe(false);
  });

  test.each([
    ['開けずに止まっていた', { status: 'stopped', reason: 'page_unreachable' }],
    ['動かないと分かっていた', { status: 'stopped', reason: 'no_effect' }],
    ['運営の確認を待っていた', { reviewSince: new Date(), reviewCause: 'check_failed' }],
    ['確認を頼まれていた', { askedAt: new Date() }],
  ] as const)(
    'TC-175-12: %s商品も、ファイルを作り直すまで売らない。開発者は自分で確認を頼める',
    async (_, values) => {
      const t = await selling();
      await t.set(values);
      if ('askedAt' in values) await t.core.recheckProduct(t.developer, t.game.id, 'stage2');
      const after = await (await lose({ checks: t.checks })).recover();
      await after.core.runChecks();
      await after.core.watchPages({ restMs: 0 });
      expect(await t.stateOfIn(after)).toMatchObject({ ...stopped, inReview: false });
      await t.lock(after);
      expect(await t.again(after)).toMatchObject({ state: 'passed' });
    },
  );

  test('TC-175-13: 前の鍵で確かめている途中に止めたら、その結果では売り始めない。運営も、作り直す前には売れない', async () => {
    const t = await selling();
    let recovered: Awaited<ReturnType<Awaited<ReturnType<typeof lose>>['recover']>> | undefined;
    const { runner } = t.checks;
    const during = await temporaryHarness({
      proofKey,
      checks: {
        ...t.checks,
        runner: {
          ...{ name: 'slow' },
          run: async (request) => {
            const trace = await runner.run(request);
            recovered ??= await (await lose({ checks: t.checks })).recover();
            return trace;
          },
        },
      },
    });
    t.files[home] = `${String(t.files[home])}<!-- 直した -->`;
    await t.again(during);
    if (!recovered) throw new Error('確かめていません');
    expect(await t.stateOfIn(recovered)).toMatchObject(stopped);
    await recovered.core.objectToCheck(t.developer, t.game.id, 'stage2');
    await expect(recovered.core.decideCheck(t.id, true, who)).rejects.toMatchObject({
      code: 'conflict',
    });
  });

  test('TC-175-14: 運営が止めた商品は、守ったファイルがあっても、頼むだけでは見直さない', async () => {
    const t = await selling();
    await t.set({ status: 'stopped', reason: 'operator', byPerson: true });
    expect(await t.again(t)).toMatchObject({ reason: 'operator', note: 'same_content' });
  });

  test('TC-175-15: 間違った値で動かしても、正しい値でもう一度動かすと、元の鍵と販売に戻る', async () => {
    const t = await selling();
    const key = await t.keyOf(t);
    const wrong = await (await lose({ checks: t.checks })).recover();
    expect(await t.keyOf(wrong)).not.toBe(key);
    expect(await t.stateOfIn(t)).toMatchObject(stopped);

    const lost = await t.core.findLostSecret();
    expect(lost?.restorable).toBeGreaterThan(0);
    await t.core.replaceLostSecret(who, lost?.itemKeys ?? 0);
    expect(await t.keyOf(t)).toBe(key);
    await t.core.runChecks();
    expect(await t.stateOfIn(t)).toMatchObject({ state: 'passed' });
  });
});

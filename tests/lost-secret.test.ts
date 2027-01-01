/** ITEM_SECRET を控えごと失くしたあとの、立て直し。 */
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { createApp } from '@game-api/api';
import { PracticeReviewer, type FetchFile } from '@game-api/checks';
import { PracticeRunner } from '@game-api/checks/practice';
import { SDK_PATH, type ItemData } from '@game-api/contracts';
import { lockFile } from '@game-api/contracts/locked';
import {
  generateProofKey,
  readFormerGames,
  type ChangeMarks,
  type CoreOptions,
  type Mark,
} from '@game-api/core';
import { schema, type OperatorAlert } from '@game-api/db';
import type { PurchaseScreen } from '@game-api/sdk/host';
import { openPage, SERVICE, type PageOptions } from './support/browser.ts';
import { checkedGame } from './support/checked-game.ts';
import { complaint } from './support/checks.ts';
import { gameHtml } from './support/games.ts';
import { by, catalog, GAME_ORIGIN, temporaryHarness } from './support/harness.ts';
import { memoryQueue } from './support/memory-queue.ts';
import { notify } from './support/notify.ts';

const { auditLogs, entitlementChanges, itemReports, items } = schema;
const { operatorAlerts, operators, productChecks, stoppedCards } = schema;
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

test('TC-175-04: 合言葉を替えた時から、止めたカードを見分けられるまで、どのカードも通さない。立て直しは、カードの印に触らない', async () => {
  const options = {
    cardRule: { monthlyLimit: null, stopDays: 90 },
    // 申し立てが2件届いても、ゲームごとは止めない。
    sellerRules: { newDeveloperMonthlySales: null, stopSalesAfterReports: 9 },
  };
  const h = await temporaryHarness({ proofKey, ...options });
  const { game } = await h.newGame();
  const [card, other] = [`card-${randomUUID()}`, `card-${randomUUID()}`];
  const enter = async (own: Pick<Harness, 'core' | 'newPlayer' | 'order'>, cardId = card) => {
    const player = await own.newPlayer(game.id);
    const order = await own.order(player, 'stage2');
    await own.core.startCheckout(player.userId, order.id);
    const { headers, body } = h.provider.signedAuthorization({
      ...{ orderId: order.id, amount: order.amount, cardCountry: 'JP', cardId },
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

  const markOf = async () => (await h.db.select().from(stoppedCards)).map(({ mark }) => mark);
  const marked = await markOf();
  const operatorEmail = 'ops@example.com';
  const { fresh, recover } = await lose({ ...options, operatorEmail, providers: [h.provider] });
  await h.db.delete(operatorAlerts);
  for (const one of [card, other]) expect((await enter(fresh, one)).result).toBe('card_later');
  // 断ったことは、続けて来ても1回だけ、すぐに運営に知らせる。
  expect((await h.db.select().from(operatorAlerts)).map(({ alert }) => alert)).toEqual([
    { kind: 'cards_unread', count: 1, orderIds: [disputed.id] },
  ]);
  expect(await fresh.core.findLostSecret()).toMatchObject({ cards: 1 });
  const after = await recover();
  expect((await enter(after, other)).result).toBe('card_later');
  // 間違えて動かしたときも、動いているサイトは、いつも通りに見分ける。
  expect(await markOf()).toEqual(marked);
  expect((await enter(h)).result).toBe('card_stopped');
  expect((await enter(h, other)).result).toBe('applied');

  await after.core.tidyCards();
  expect((await enter(after)).result).toBe('card_stopped');
  expect((await enter(after, other)).result).toBe('applied');
  // 前に払った注文への申し立ては、立て直したあとに届くこともある。
  await after.core.allowStoppedCard(disputed.id, by());
  expect((await enter(after)).result).toBe('applied');
  const { headers, body } = h.provider.signedRiskEvent('payment.disputed', later.id, {
    disputeId: 'd2',
  });
  await notify(after.core, 'fake', { headers: new Headers(headers), rawBody: body });
  expect((await enter(after)).result).toBe('card_later');
  await after.core.tidyCards();
  expect((await enter(after)).result).toBe('card_stopped');
});

test('TC-179-03: 前の値で印を付けた注文に申し立てが届いても、見分けたらすぐに、ほかのカードは買える', async () => {
  const cardRule = { monthlyLimit: null, stopDays: 90 };
  const h = await temporaryHarness({ proofKey, cardRule });
  await h.db.delete(stoppedCards);
  await h.db.delete(operatorAlerts);
  const { game } = await h.newGame();
  const [card, other] = [`card-${randomUUID()}`, `card-${randomUUID()}`];
  const enter = async (own: Pick<Harness, 'core' | 'newPlayer' | 'order'>, cardId: string) => {
    const player = await own.newPlayer(game.id);
    const order = await own.order(player, 'stage2');
    await own.core.startCheckout(player.userId, order.id);
    const { headers, body } = h.provider.signedAuthorization({
      ...{ orderId: order.id, amount: order.amount, cardCountry: 'JP', cardId },
    });
    const input = { headers: new Headers(headers), rawBody: body };
    const result = await notify(own.core, 'fake', input);
    return { ...order, result: 'reason' in result ? result.reason : result.status };
  };
  const { id, amount } = await enter(h, card);
  await h.pay(id, amount);
  const q = memoryQueue();
  const { recover } = await lose({
    ...{ cardRule, operatorEmail: 'ops@example.com', providers: [h.provider], queue: q.queue },
  });
  const after = await recover();
  const { headers, body } = h.provider.signedRiskEvent('payment.disputed', id, { disputeId: 'd' });
  await notify(after.core, 'fake', { headers: new Headers(headers), rawBody: body });
  expect(q.waits('cards')).toContain(0);
  await q.work(after.core);
  expect((await enter(after, other)).result).toBe('applied');
  expect((await enter(after, card)).result).toBe('card_stopped');

  // 違う値で印を付け直されても、断ったときに聞き直す。買う人が続けて来ても、続けては聞かない。頼みが届かなくても、2分たてば聞き直す。
  q.clear();
  await h.db.update(stoppedCards).set({ mark: 'ほかの値.印' });
  for (let i = 0; i < 3; i += 1) expect((await enter(after, other)).result).toBe('card_later');
  expect(q.waits('cards')).toEqual([0]);
  q.clear();
  onTestFinished(() => void vi.useRealTimers());
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 121_000 });
  expect((await enter(after, other)).result).toBe('card_later');
  expect(q.waits('cards')).toEqual([0]);
  await q.work(after.core);
  vi.useRealTimers();
  expect((await enter(after, other)).result).toBe('applied');
  expect((await enter(after, card)).result).toBe('card_stopped');

  // 値を入れ忘れて置き、すぐに直したときも、知らせが出たばかりでも聞き直す。
  const right = memoryQueue();
  const options: Partial<CoreOptions> = { cardRule, providers: [h.provider] };
  const fixed = await temporaryHarness({ proofKey, ...options, queue: right.queue });
  expect((await enter(fixed, other)).result).toBe('card_later');
  await right.work(fixed.core);
  expect((await enter(fixed, other)).result).toBe('applied');
  expect((await enter(fixed, card)).result).toBe('card_stopped');
});

test('TC-175-16: どのカードかを聞けないか、答えで分からないときは、印を消さずに運営に知らせる。運営は停止を解ける', async () => {
  const h = await temporaryHarness({ proofKey });
  await h.db.delete(stoppedCards);
  const { game } = await h.newGame();
  const { id } = await h.buy(await h.newPlayer(game.id), 'stage2');
  const mark = '失くした値の印';
  await h.db.insert(stoppedCards).values({ orderId: id, mark });
  const marks = async () => (await h.db.select().from(stoppedCards)).map((one) => one.mark);
  const alerts: OperatorAlert[] = [];
  const onOperatorAlert = (alert: OperatorAlert) => Promise.resolve(void alerts.push(alert));
  const other = Object.assign(Object.create(h.provider) as typeof h.provider, { name: 'other' });
  // ほかの決済会社だけを使うサーバーでは、断る理由にも、知らせる理由にもならない。
  const elsewhere = await temporaryHarness({ proofKey, onOperatorAlert, providers: [other] });
  await elsewhere.core.tidyCards();
  expect(alerts).toEqual([]);
  const now = await temporaryHarness({ proofKey, providers: [h.provider], onOperatorAlert });
  const ask = vi.spyOn(h.provider, 'cardOf').mockRejectedValueOnce(new Error('休み'));
  await expect(now.core.tidyCards()).rejects.toThrow();
  ask.mockResolvedValueOnce(null);
  await now.core.tidyCards();
  const told = { kind: 'cards_unread', count: 1, orderIds: [id] };
  expect(alerts.splice(0)).toEqual([told, told]);
  expect(await marks()).toEqual([mark]);
  ask.mockResolvedValueOnce(`card-${randomUUID()}`);
  await now.core.tidyCards();
  expect(alerts).toEqual([]);
  expect(await marks()).not.toEqual([mark]);
  ask.mockRestore();
  await h.db.update(stoppedCards).set({ mark });
  await now.core.allowStoppedCard(id, by());
  await now.core.tidyCards();
  expect(alerts).toEqual([]);
});

test('TC-175-25: 立て直すと、入れた名前と数を運営にメールで知らせる。数を見るだけなら送らない', async () => {
  const h = await temporaryHarness({ proofKey });
  const { developer, game } = await h.newGame();
  await h.core.takeItemKeys(developer, game.id, ['stage2']);
  await h.db.delete(operatorAlerts);
  const [operator] = await h.db.insert(operators).values({ name: '山田 花' }).returning();
  const { fresh } = await lose({ operatorEmail: 'ops@example.com' });
  const lost = await fresh.core.findLostSecret();
  const letters = async () => {
    await h.db.update(operatorAlerts).set({ nextAttemptAt: new Date(0) });
    await fresh.core.deliverMails();
    return fresh.sent.filter(({ to }) => to === 'ops@example.com');
  };
  expect(await letters()).toEqual([]);
  const by = { operatorId: operator?.id ?? '', reason: '控えごと失くした' };
  await fresh.core.replaceLostSecret(by, lost?.itemKeys ?? 0);
  const [letter, ...rest] = await letters();
  expect(rest).toEqual([]);
  expect(letter?.subject).toContain('急ぎ');
  expect(letter?.text).toContain('運営「山田 花」の名前で');
  expect(letter?.text).toContain(`作り直した鍵: ${lost?.itemKeys ?? 0}個、元に戻した鍵: 0個`);
  // 元に戻したときは、作り直した数に入れない。
  const own = await temporaryHarness({ proofKey, operatorEmail: 'ops@example.com' });
  const back = await own.core.findLostSecret();
  fresh.sent.splice(0);
  await own.core.replaceLostSecret(by, back?.itemKeys ?? 0);
  const [second] = await letters();
  expect(back?.restorable).toBeGreaterThan(0);
  expect(second?.text).toContain(
    `作り直した鍵: ${(back?.itemKeys ?? 0) - (back?.restorable ?? 0)}個、元に戻した鍵: ${back?.restorable ?? 0}個`,
  );
});

test('TC-175-31: 前の版で残した鍵を、新しい形に移す。差し替え待ちだった品は、戻したあとにファイルを確かめ直す', async () => {
  const h = await temporaryHarness({ proofKey });
  const { game } = await h.newGame();
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 31, 8, minute, 0, 123));
  await h.ownerDb.transaction(async (tx) => {
    const add = (key: string, lockedAt: Date | null, remadeAt: Date | null) =>
      tx.insert(items).values({
        ...{ gameId: game.id, key, name: key, consumable: false, sealedKey: 'いま' },
        ...{ lockedAt, remadeAt },
      });
    await add('open', null, null);
    await add('done', at(1), null);
    await add('waiting', at(1), at(2));
    await add('taken', at(3), at(2));
    await tx.execute(sql`alter table items add column former_sealed_key text default '前'`);
    const migration = readFileSync(
      new URL('../packages/db/migrations/0031_former-item-keys.sql', import.meta.url),
      'utf8',
    );
    const [, move = '', drop = ''] = migration.split('--> statement-breakpoint');
    for (const part of [move, drop]) await tx.execute(part);
  });
  const rows = await h.db.select().from(items).where(eq(items.gameId, game.id));
  const formerOf = (key: string) => rows.find((row) => row.key === key)?.formerKeys;
  const beforeOf = (time: Date) => new Date(time.getTime() - 1).toISOString();
  expect(formerOf('open')).toEqual([{ sealed: '前', lockedAt: null, remadeAt: null }]);
  expect(formerOf('done')).toEqual([
    { sealed: '前', lockedAt: at(1).toISOString(), remadeAt: null },
  ]);
  for (const [key, time] of [
    ['waiting', at(1)],
    ['taken', at(2)],
  ] as const)
    expect(formerOf(key), key).toEqual([
      { sealed: '前', lockedAt: time.toISOString(), remadeAt: beforeOf(time) },
    ]);
  await h.db.delete(items).where(eq(items.gameId, game.id));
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

  test('TC-175-26: 動いているサイトに違う値で動かされても、買った人は品を受け取り、開ける', async () => {
    const h = await temporaryHarness({ proofKey });
    const t = await playing(h, { attack: 30 });
    const files = await t.convert(h, '中身');
    // 2回続けて間違えても、同じ。
    for (let i = 0; i < 2; i += 1) await (await lose()).recover();
    const user = { id: await h.newUser() };
    const page = await openPage({ ...t.pageOf(h), files, user });
    await page.sdk.buy('stage2');
    expect((await page.sdk.items())[0]?.data).toEqual({ attack: 30 });
    expect(await (await page.sdk.open(FILE))?.text()).toBe('中身');
  });

  test('TC-175-30: 前に使った値や、値を1つ入れ忘れて動かしても、動いているサイトの買った人は受け取り、開ける', async () => {
    const h = await temporaryHarness({ proofKey });
    const t = await playing(h, { attack: 30 });
    const buyIn = async (own: Harness, files: PageOptions['files'] = {}) => {
      const page = await openPage({ ...t.pageOf(own), files, user: { id: await own.newUser() } });
      await page.sdk.buy('stage2');
      expect((await page.sdk.items())[0]?.data).toEqual({ attack: 30 });
      return page;
    };
    const run = async ({ core }: Pick<Harness, 'core'>) =>
      core.replaceLostSecret(who, (await core.findLostSecret())?.itemKeys ?? 0);
    await buyIn(h);
    const now = await (await lose()).recover();
    await run(h);
    await buyIn(now);
    // 守ったファイルがあり、まだ差し替えていないときも同じ。
    const files = await t.convert(h, '中身');
    const next = await (await lose()).recover();
    await run(h);
    await buyIn(next);

    const both = { proofKey, itemSecret: 'next', formerItemSecrets: ['item-secret'] };
    await run(await temporaryHarness({ proofKey, itemSecret: 'next' }));
    const page = await buyIn(await temporaryHarness(both), files);
    expect(await (await page.sdk.open(FILE))?.text()).toBe('中身');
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

  test('TC-175-20: 新しい鍵を聞けなかったときは、ファイルのせいにせず、間を空けて聞き直す', async () => {
    const h = await temporaryHarness({ proofKey });
    const t = await playing(h);
    const first = await openPage({ ...t.pageOf(h), files: await t.convert(h, '中身') });
    await first.sdk.buy('stage2');
    const after = await (await lose()).recover();
    const app = appOf(after);
    const request = app.request.bind(app);
    let isDown = true;
    app.request = (...args) => {
      const [asked] = args;
      const isRenewal = typeof asked === 'string' && asked.includes('/me/proof/renew');
      return isDown && isRenewal ? new Response('', { status: 500 }) : request(...args);
    };
    const files = await t.convert(after, '新しい中身');
    const page = await openPage({ ...t.pageOf(after), app, files, storage: first.storage() });
    const failed: unknown = await page.sdk.open(FILE).catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(Error);
    expect(failed).not.toMatchObject({ code: 'locked_file' });
    isDown = false;
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60 * 60_000 });
    onTestFinished(() => void vi.useRealTimers());
    expect(await (await page.sdk.open(FILE))?.text()).toBe('新しい中身');
  });

  test('TC-175-07: 性能は、開発者が何もしなくても、前に買った人にもあとから買う人にも届く', async () => {
    const h = await temporaryHarness({ proofKey });
    const t = await playing(h, { attack: 30 });
    const first = await openPage(t.pageOf(h));
    await first.sdk.buy('stage2');
    expect((await first.sdk.items())[0]?.data).toEqual({ attack: 30 });
    await ageMarks(h);
    const q = memoryQueue();
    const kept = new Map<string, Mark>();
    const marks: ChangeMarks = {
      put: (some) => Promise.resolve(some.forEach((mark) => kept.set(mark.subject, mark))),
      latest: (subjects) => Promise.resolve(subjects.flatMap((one) => kept.get(one) ?? [])),
    };
    const { recover } = await lose({ queue: q.queue, marks });
    q.clear();
    const after = await recover();
    // 変わった番号を、見回りを待たずに、外の置き場所に写す。
    expect(q.waits('marks')).toContain(0);
    await q.work(after.core);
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
      const asked = again.requests.map(({ path }) => path);
      expect(asked.some((path) => path.includes('/item-data?'))).toBe(true);
      expect(asked).toContain('/v1/me/proof/renew');
    }, 15_000);
    for (let i = 0; i < 2; i += 1) {
      const startedAt = Date.now();
      expect(await again.sdk.items()).toMatchObject([{ id: 'stage2' }]);
      expect(Date.now() - startedAt).toBeLessThan(3_500);
    }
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
  const OTHER = 'extra.json.lock';
  type Own = Pick<Harness, 'core'>;

  /** 守ったファイルのある stage2 を売っているゲーム。 */
  async function selling() {
    const files: Record<string, string | Uint8Array> = {};
    const fetchFile: FetchFile = (asked) => {
      const content = files[asked];
      if (content === undefined) return Promise.resolve(null);
      const body = typeof content === 'string' ? bytes(content) : content;
      return Promise.resolve({ body, contentType: 'text/html' });
    };
    const run = vi.fn((...args: Parameters<PracticeRunner['run']>) => runner.run(...args));
    const runner = new PracticeRunner({ globalName: 'gameShop' });
    const rules = {
      reviewer: new PracticeReviewer(),
      runner: { name: 'practice', run },
      fetchFile,
    };
    const t = await checkedGame(rules, { proofKey });
    const keyOf = async (own: Own) =>
      (await own.core.takeItemKeys(t.developer, t.game.id, ['stage2'])).keys.stage2 ?? '';
    /** 鍵を受け取って、ファイルを暗号化し、公開する。 */
    const publish = async (own: Own, ...names: string[]) => {
      const key = await keyOf(own);
      for (const name of names)
        files[`${home}${name}`] = await lockFile(bytes('{"title":"雪の城"}'), {
          ...{ itemId: 'stage2', key },
        });
    };
    files[home] = gameHtml({ apply: READS }).replace(
      'function show(items)',
      'async function show(items)',
    );
    await publish(t, FILE);
    await t.passed();
    expect(await t.stateOf()).toMatchObject({ state: 'passed' });
    await t.subjects();
    run.mockClear();
    const id = await t.productId();
    const set = (values: Partial<typeof productChecks.$inferInsert>) =>
      t.db.update(productChecks).set(values).where(eq(productChecks.productId, id));
    const viewIn = async (own: Own) => (await own.core.viewChecks(t.game.id))?.stage2;
    /** 「もう一度確認する」を押したあとの結果。 */
    const again = async (own: Own) => {
      await own.core.recheckProduct(t.developer, t.game.id, 'stage2');
      await own.core.runChecks();
      return viewIn(own);
    };
    const buy = async (own: Pick<Harness, 'core' | 'newPlayer' | 'order'>) =>
      own.order(await own.newPlayer(t.game.id), 'stage2');
    const mailsIn = async (own: Pick<Harness, 'core' | 'sent'>) => {
      own.sent.splice(0);
      await own.core.deliverMails();
      return own.sent.filter(({ text }) => text.includes(`「${t.game.name}」`));
    };
    return { ...t, files, fetchFile, run, publish, id, set, viewIn, again, buy, mailsIn };
  }
  const closed = { state: 'broken', reason: 'keys_lost' };
  const PAUSED = '現在販売を止めています';

  /** 合言葉が正しいサーバーで、出た数のとおりに立て直す。 */
  const undo = async (own: Own) => {
    const lost = await own.core.findLostSecret();
    if (!lost) throw new Error('立て直すものがありません');
    return own.core.replaceLostSecret(who, lost.itemKeys);
  };

  test('TC-175-08: 守ったファイルのある商品だけを止める。ファイルが新しい鍵で開けば、AI を使わずに売り始める', async () => {
    const t = await selling();
    await t.core.createSecretKey(t.developer, t.game.id);
    const { fresh, recover } = await lose({ checks: t.checks });
    expect(await fresh.core.findLostSecret()).toMatchObject({ products: 1 });
    // 鍵を渡せないので、立て直す前も売らない。
    await expect(t.buy(fresh)).rejects.toThrow(PAUSED);
    const after = await recover();
    expect(await t.viewIn(after)).toMatchObject(closed);
    await expect(t.buy(after)).rejects.toThrow(PAUSED);
    await after.core.deliverMails();
    // 秘密鍵を持っているのは、このゲームだけ。ほかは、ほかのテストのゲームへの知らせ。
    const mails = after.sent.filter(({ text }) => text.includes('秘密鍵の作り直し'));
    expect(mails).toHaveLength(1);
    expect(mails[0]?.subject).toContain('ゲームの設定をやり直してください');
    expect(mails[0]?.text).toContain('有料のファイルの暗号化: ステージ2');

    // 作り直す前に押すと、わけを見せる。
    expect(await t.again(after)).toMatchObject({ ...closed, note: 'old_files' });
    await expect(t.buy(after)).rejects.toThrow(PAUSED);
    // 押さなくても、公開すれば見回りが気づく。
    await t.publish(after, FILE);
    await after.core.watchPages({ restMs: 0 });
    expect(await t.viewIn(after)).toMatchObject({ state: 'passed', note: null });
    expect((await t.buy(after)).isTest).toBe(false);
    expect(t.run).not.toHaveBeenCalled();
  });

  test('TC-175-12: 一部だけ作り直したときは、まだ売らず、開けなかったファイルを見せる。使わないものは消せばよい', async () => {
    const t = await selling();
    await t.publish(t, OTHER);
    await t.set({ lockedFiles: ['/my-game/stage2.json', '/my-game/extra.json'] });
    const after = await (await lose({ checks: t.checks })).recover();
    await t.publish(after, FILE);
    expect(await t.again(after)).toMatchObject({
      ...{ ...closed, note: 'old_files', oldFiles: ['/my-game/extra.json.lock'] },
    });
    Reflect.deleteProperty(t.files, `${home}${OTHER}`);
    expect(await t.again(after)).toMatchObject({ state: 'passed', oldFiles: [] });
    expect(t.run).not.toHaveBeenCalled();
  });

  test('TC-175-13: 新しい鍵で開けたと言えないときは、開発者が頼んでから、ふつうの確認をやり直す', async () => {
    const t = await selling();
    const after = await (await lose({ checks: t.checks })).recover();
    // 鍵を受け取っただけで、ファイルはどこにもない。
    await t.publish(after, OTHER);
    Reflect.deleteProperty(t.files, `${home}${FILE}`);
    await after.core.watchPages({ restMs: 0 });
    expect(await t.viewIn(after)).toMatchObject(closed);
    const view = await t.again(after);
    expect(t.run).toHaveBeenCalled();
    expect(view?.state).not.toBe('passed');
    expect(view?.reason).not.toBe('keys_lost');
    await expect(t.buy(after)).rejects.toThrow();
    // ファイルだけを置き直しても、ページは変わって見えない。頼めば、もう一度見る。
    await t.publish(after, FILE);
    expect(await t.again(after)).toMatchObject({ state: 'passed' });
  });

  test('TC-175-22: ページを開けずに止まっていた商品も、ファイルを確かめずには売らない', async () => {
    const t = await selling();
    await t.set({ ...{ status: 'stopped', reason: 'page_unreachable' }, lockedFiles: [] });
    const after = await (await lose({ checks: t.checks })).recover();
    await t.publish(after, OTHER);
    Reflect.deleteProperty(t.files, `${home}${FILE}`);
    expect((await t.again(after))?.state).not.toBe('passed');
    await expect(t.buy(after)).rejects.toThrow();
  });

  test('TC-175-23: 2つの品のうち1つずつ差し替えても、しばらく売れていなくても、最後は販売に戻る', async () => {
    const t = await selling();
    const sword = async (own: Own) => {
      const { keys } = await own.core.takeItemKeys(t.developer, t.game.id, ['sword']);
      t.files[`${home}sword.json.lock`] = await lockFile(bytes('{}'), {
        ...{ itemId: 'sword', key: keys.sword ?? '' },
      });
    };
    await sword(t);
    const item = { name: 'ステージ2' };
    const product = { ...catalog.products.stage2, grants: { stage2: 1, sword: 1 } };
    await t.core.putProduct(t.developer, t.game.id, 'stage2', {
      ...{ items: { stage2: item, sword: { name: '剣' } }, product: product },
    });
    await t.core.runChecks();
    await t.set({ status: 'passed', reason: null, lockedFiles: ['/my-game/sword.json'] });
    const after = await (await lose({ checks: t.checks })).recover();
    await t.publish(after, FILE);
    expect(await t.again(after)).toMatchObject(closed);
    await t.set({ checkedAt: new Date(Date.now() - 60 * 24 * 60 * 60 * 1000) });
    await sword(after);
    t.run.mockClear();
    await after.core.watchPages({ restMs: 0 });
    await after.core.runChecks();
    expect(t.run).toHaveBeenCalled();
    expect(await t.viewIn(after)).toMatchObject({ state: 'passed' });
  });

  test('TC-175-21: 取れないファイルか、前の確認で開けていなかった商品でも、頼めば戻れる', async () => {
    const t = await selling();
    await t.set({ lockedFiles: [], askedAt: new Date(Date.now() - 1_000) });
    const after = await (await lose({ checks: t.checks })).recover();
    await t.publish(after, FILE);
    // 立て直す前に押したままの印では、動かさない。
    await after.core.watchPages({ restMs: 0 });
    expect(await t.viewIn(after)).toMatchObject(closed);
    expect(await t.again(after)).toMatchObject({ state: 'passed' });
    expect(t.run).toHaveBeenCalled();

    await t.set({ lockedFiles: ['/my-game/stage2.json', '/my-game/extra.json'] });
    const { recover } = await lose({
      checks: {
        ...t.checks,
        fetchFile: (url) =>
          url.endsWith(OTHER) ? Promise.reject(new Error('遅い')) : t.fetchFile(url),
      },
    });
    const slow = await recover();
    await t.publish(slow, FILE);
    await slow.core.watchPages({ restMs: 0 });
    expect(await t.viewIn(slow)).toMatchObject(closed);
    expect(await t.again(slow)).toMatchObject({ state: 'passed' });
  });

  test.each([
    ['運営が止めた', { status: 'stopped', reason: 'operator', byPerson: true, advice: '直す点' }],
    ['人の判断を待っている', { status: 'stopped', reason: 'cashable', reviewCause: 'cashable' }],
    ['運営が動かないと決めた', { status: 'stopped', reason: 'no_effect', byPerson: true }],
    ['運営に回した', { status: 'stopped', reason: 'no_effect', reviewCause: 'developer_objects' }],
  ] as const)('TC-175-14: %s商品は、ファイルを作り直しても、止まったまま', async (_, values) => {
    const t = await selling();
    const reviewSince = 'reviewCause' in values ? new Date() : null;
    await t.set({ ...values, reviewSince });
    const after = await (await lose({ checks: t.checks })).recover();
    expect(await t.viewIn(after)).toMatchObject(closed);
    await t.publish(after, FILE);
    const view = await t.again(after);
    expect(view?.state).not.toBe('passed');
    const row = await t.db.query.productChecks.findFirst({
      where: eq(productChecks.productId, t.id),
    });
    expect(row).toMatchObject({ ...values, reviewSince });
    expect(t.run).not.toHaveBeenCalled();
    await expect(t.buy(after)).rejects.toThrow();
  });

  test('TC-175-24: 自動の確認で止めた商品は、ファイルが新しくなっても、頼まれるまで見直さない', async () => {
    const t = await selling();
    await t.set({ status: 'stopped', reason: 'no_effect' });
    const after = await (await lose({ checks: t.checks })).recover();
    await t.publish(after, FILE);
    await after.core.watchPages({ restMs: 0 });
    await after.core.runChecks();
    expect(await t.viewIn(after)).toMatchObject({ state: 'broken', reason: 'no_effect' });
    expect(t.run).not.toHaveBeenCalled();
    expect(await t.again(after)).toMatchObject({ state: 'passed' });
  });

  test('TC-175-17: 作り直すまでは、確かめ直さず、届いた「使えない」は人に回す。前の鍵で確かめていた結果も使わない', async () => {
    const t = await selling();
    const { fresh } = await lose({ checks: t.checks });
    let isRecovered = false;
    t.run.mockImplementationOnce(async (...args) => {
      const trace = await new PracticeRunner({ globalName: 'gameShop' }).run(...args);
      await undo(fresh);
      isRecovered = true;
      return trace;
    });
    // 立て直しと重なった確認。ページが変わっているので、見に行く。
    t.files[home] = `${String(t.files[home])}<!-- 直した -->`;
    const { player, order } = await t.buyAs();
    // 前の値で動いているサーバーも、作り直した鍵で確かめるまでは、使えることにしない。
    expect(await t.again(t)).toMatchObject({ state: 'broken', reason: 'keys_lost' });
    expect(isRecovered).toBe(true);
    const row = () =>
      t.db.query.productChecks.findFirst({ where: eq(productChecks.productId, t.id) });
    expect(await row()).toMatchObject({ status: 'passed' });

    t.run.mockClear();
    await t.core.reportOrder(player.userId, order.id, complaint);
    await fresh.core.recheckProduct(t.developer, t.game.id, 'stage2');
    await fresh.core.runChecks();
    expect(t.run).not.toHaveBeenCalled();
    const [report] = await t.db.select().from(itemReports).where(eq(itemReports.orderId, order.id));
    expect(report).toMatchObject({ status: 'person' });
    // 売っていないので、期限は付けない。ファイルが新しくなれば、また売れる。
    expect(await row()).toMatchObject({ reviewBy: null });
    const todos = (await fresh.core.listTodos()).filter(({ id }) => id === t.id);
    expect(todos).toMatchObject([{ kind: 'report', selling: false, causes: ['keys_lost'] }]);
  });

  test('TC-175-15: 間違った値で動かしても、正しい値でもう一度動かすと、すぐに元の鍵と販売に戻る', async () => {
    const t = await selling();
    const sealed = async () =>
      (
        await t.db.query.items.findFirst({
          where: and(eq(items.gameId, t.game.id), eq(items.key, 'stage2')),
        })
      )?.sealedKey;
    const right = await sealed();
    // 続けて2回、違う値で間違えることもある。
    for (let i = 0; i < 2; i += 1) {
      const wrong = await (await lose({ checks: t.checks })).recover();
      expect(await t.viewIn(wrong)).toMatchObject(closed);
      // 元に戻すまでは、開発者に鍵を渡さない。渡すと、どの鍵のファイルが公開中なのかが分からなくなる。
      await expect(t.publish(t, FILE)).rejects.toThrow('いまは鍵を渡せません');
    }
    // 正しい値のサイトでも、元に戻すまでは、新しい鍵ができたことにしない。
    await t.core.watchPages({ restMs: 0 });
    expect(await t.viewIn(t)).toMatchObject(closed);
    expect(await sealed()).not.toBe(right);
    expect((await undo(t)).restorable).toBeGreaterThan(0);
    expect(await sealed()).toBe(right);
    expect(await t.viewIn(t)).toMatchObject({ state: 'passed' });
    expect((await t.buy(t)).isTest).toBe(false);
    await t.mailsIn(t);
  });

  test('TC-175-27: 守ったファイルのない商品は、違う値で動かされても、動いているサイトでは売り続ける', async () => {
    const t = await selling();
    await t.db.update(items).set({ lockedAt: null }).where(eq(items.gameId, t.game.id));
    await (await lose({ checks: t.checks })).recover();
    expect((await t.buy(t)).isTest).toBe(false);
  });

  test('TC-175-28: 一度立て直したあとに違う値で動かしても、買った人は受け取れ、差し替え待ちは差し替えるまで続く', async () => {
    const t = await selling();
    const wrongly = async () => (await lose({ checks: t.checks })).recover();
    const now = await wrongly();
    for (const isTaken of [false, true]) {
      if (isTaken) await now.core.takeItemKeys(t.developer, t.game.id, ['stage2']);
      for (let i = 0; i < 2; i += 1) await wrongly();
      expect((await undo(now)).restorable).toBeGreaterThan(0);
      expect(await t.viewIn(now)).toMatchObject(closed);
      await expect(t.buy(now)).rejects.toThrow(PAUSED);
      expect(await t.again(now)).toMatchObject({ ...closed, note: 'old_files' });
    }
    await t.publish(now, FILE);
    expect(await t.again(now)).toMatchObject({ state: 'passed' });
    expect((await t.buy(now)).isTest).toBe(false);
  });

  test('TC-175-29: 守ったファイルのない商品は、一度立て直したあとに違う値で動かしても売り続け、元の鍵にも戻せる', async () => {
    const t = await selling();
    await t.db.update(items).set({ lockedAt: null }).where(eq(items.gameId, t.game.id));
    const row = () =>
      t.db.query.items.findFirst({
        where: and(eq(items.gameId, t.game.id), eq(items.key, 'stage2')),
      });
    const first = await row();
    const now = await (await lose({ checks: t.checks })).recover();
    const second = await row();
    for (let i = 0; i < 2; i += 1) await (await lose({ checks: t.checks })).recover();
    expect((await t.buy(now)).isTest).toBe(false);
    await undo(now);
    expect((await row())?.sealedKey).toBe(second?.sealedKey);
    // 失くした値があとで見つかれば、その時の鍵に戻る。
    await undo(t);
    expect((await row())?.sealedKey).toBe(first?.sealedKey);
    expect((await t.buy(t)).isTest).toBe(false);
  });

  test('TC-175-18: 前の値を入れ忘れて動かしたときも、入れ直してもう一度動かすと、元に戻る', async () => {
    const t = await selling();
    const wrong = await (await lose({ checks: t.checks })).recover();
    const right = await temporaryHarness({
      ...{ proofKey, checks: t.checks, itemSecret: wrong.itemSecret },
      formerItemSecrets: ['item-secret'],
    });
    // 戻すまでは、公開中のファイルが前の鍵で開いても、新しい鍵のものとは見なさない。鍵も渡さない。
    await right.core.watchPages({ restMs: 0 });
    expect(await t.again(right)).toMatchObject(closed);
    await expect(t.buy(right)).rejects.toThrow(PAUSED);
    await expect(t.publish(right, FILE)).rejects.toThrow('いまは鍵を渡せません');
    expect((await undo(right)).restorable).toBeGreaterThan(0);
    expect(await t.viewIn(right)).toMatchObject({ state: 'passed' });
    expect((await t.buy(right)).isTest).toBe(false);
    const { keys } = await right.core.takeItemKeys(t.developer, t.game.id, ['stage2']);
    const before = await t.core.takeItemKeys(t.developer, t.game.id, ['stage2']);
    expect(keys).toEqual(before.keys);
    expect((await right.core.findLostSecret())?.itemKeys ?? 0).toBe(0);
  });

  test('TC-175-19: 開発者が差し替えたあとで元の値に戻すと、もう一度差し替えてもらうまで売らない', async () => {
    const t = await selling();
    const wrong = await (await lose({ checks: t.checks })).recover();
    await t.publish(wrong, FILE);
    expect(await t.again(wrong)).toMatchObject({ state: 'passed' });

    // いまの値も残っていれば、差し替えたファイルのほうを生かす。
    const both = await temporaryHarness({
      ...{ proofKey, itemSecret: wrong.itemSecret, formerGames: wrong.formerGames },
      ...{ checks: t.checks, formerItemSecrets: ['item-secret'] },
    });
    const keep = await both.core.findLostSecret();
    if (keep) await both.core.replaceLostSecret(who, keep.itemKeys);
    expect(await t.viewIn(both)).toMatchObject({ state: 'passed' });

    // 前の値だけのサーバーでは、差し替えたファイルを開ける鍵を渡せないので、売らない。
    await expect(t.buy(t)).rejects.toThrow(PAUSED);
    await t.mailsIn(t);
    expect((await undo(t)).products).toBe(1);
    expect(await t.viewIn(t)).toMatchObject(closed);
    await expect(t.buy(t)).rejects.toThrow(PAUSED);
    const [mail] = await t.mailsIn(t);
    expect(mail?.text).toContain('有料のファイルの暗号化: ステージ2');
    await t.publish(t, FILE);
    expect(await t.again(t)).toMatchObject({ state: 'passed' });
  });

  test('TC-179-04: 元の鍵に戻したあとは、開発者がその鍵を受け取り直すまで売らない', async () => {
    const t = await selling();
    const wrong = await (await lose({ checks: t.checks })).recover();
    const before = t.files[`${home}${FILE}`] ?? '';
    await t.publish(wrong, FILE);
    const between = t.files[`${home}${FILE}`] ?? '';
    // まだ公開していない。
    t.files[`${home}${FILE}`] = before;
    await undo(t);
    await t.core.watchPages({ restMs: 0 });
    expect(await t.viewIn(t)).toMatchObject(closed);
    expect(await t.again(t)).toMatchObject({ ...closed, note: 'old_files' });
    await expect(t.buy(t)).rejects.toThrow(PAUSED);
    await t.publish(t, FILE);
    expect(await t.again(t)).toMatchObject({ state: 'passed' });
    expect((await t.buy(t)).isTest).toBe(false);

    // 途中の鍵で作っておいたファイルを、あとから置いたら、見回りで知らせる。
    const unopened = async () => (await t.viewIn(t))?.unopened;
    const right = t.files[`${home}${FILE}`] ?? '';
    t.files[`${home}${FILE}`] = between;
    await t.core.watchPages({ restMs: 0 });
    expect(await unopened()).toEqual(['/my-game/stage2.json.lock']);
    t.files[`${home}${FILE}`] = right;
    await t.core.watchPages({ restMs: 0 });
    expect(await unopened()).toEqual([]);
  });

  test('TC-181-03: 前の合言葉のままのサーバーが見回っても、差し替えの済んだファイルを、開かないとは決めない', async () => {
    const t = await selling();
    const now = await (await lose({ checks: t.checks })).recover();
    // 差し替えを待っている間は、鍵の作り直しのお願いだけを送る。
    await t.mailsIn(now);
    await now.core.watchPages({ restMs: 0 });
    expect(await t.mailsIn(now)).toEqual([]);
    await t.publish(now, FILE);
    expect(await t.again(now)).toMatchObject({ state: 'passed' });
    await t.core.watchPages({ restMs: 0 });
    expect(await t.viewIn(now)).toMatchObject({ state: 'passed', unopened: [] });
  });
});

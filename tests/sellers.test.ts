/** 誰でも開発者になれるようにするための守り。 */
import { randomUUID } from 'node:crypto';
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { schema, type Transaction } from '@game-api/db';
import type { CoreOptions, OperatorAlert } from '@game-api/core';
import { FakePayoutProvider } from '@game-api/payments';
import { isOverSalesLimit } from '../packages/core/src/sellers.ts';
import { by, catalog, GAME_ORIGIN, temporaryHarness, useHarness } from './support/harness.ts';

const h = await useHarness();
const LOCAL = 'http://localhost:5173';
const notForSale = { code: 'not_for_sale' };
const sellerRules = { newDeveloperMonthlySales: 1_000, stopSalesAfterReports: 2 };

const actionsOf = async (developerId: string) =>
  (
    await h.db.query.auditLogs.findMany({
      where: eq(schema.auditLogs.developerId, developerId),
    })
  ).map(({ action }) => action);

describe('振込先を登録するまで、本物のお金では売れない', () => {
  test('TC-SEL-01: 登録の前はテスト購入だけができ、登録が済むと自動で売れるようになる', async () => {
    const { developer, game } = await h.newGame(catalog, { selling: false });
    expect((await h.core.viewSeller(developer.developerId)).status).toBe('none');
    const local = await h.newPlayer(game.id, undefined, LOCAL);
    expect((await h.buy(local, 'stage2')).status).toBe('paid');
    const player = await h.newPlayer(game.id);
    await expect(h.order(player, 'stage2')).rejects.toMatchObject(notForSale);

    expect(await h.core.startSelling(developer, 'JP')).toMatchObject({ status: 'ready' });
    expect((await h.buy(player, 'stage2')).status).toBe('paid');
    // もう一度開いても、同じ振込先のまま。
    await h.core.startSelling(developer, 'JP');
    expect(await actionsOf(developer.developerId)).toContain('developer.payout_account_changed');
  });

  test('TC-SEL-02: 振込先が使えなくなると新しい購入は止まり、買った品は残り、直ると再開する', async () => {
    const { developer, game } = await h.newGame();
    const player = await h.newPlayer(game.id);
    await h.buy(player, 'stage2');
    const waiting = await h.order(player, 'potions');
    const account = (status: 'restricted' | 'ready') =>
      h.payoutAccountEvent(developer.developerId, status);
    expect(await account('restricted')).toBe(true);
    await expect(h.order(player, 'potions')).rejects.toMatchObject(notForSale);
    // 注文だけ先に作っていても、支払いは始められない。
    await expect(h.core.startCheckout(player.userId, waiting.id)).rejects.toMatchObject(notForSale);
    expect(await h.quantities(player.id)).toEqual({ stage2: 1 });
    await account('ready');
    await h.core.startCheckout(player.userId, waiting.id);
  });

  test('TC-SEL-03: 振り込めない国では始められず、途中の人は売れない', async () => {
    const incomplete = new FakePayoutProvider({ secret: 's', status: 'incomplete' });
    const t = await temporaryHarness({ payoutProviders: [incomplete] });
    const { developer, game } = await t.newGame(catalog, { selling: false });
    await expect(t.core.startSelling(developer, 'US')).rejects.toMatchObject({
      code: 'invalid_request',
    });
    expect(await t.core.startSelling(developer, 'JP')).toMatchObject({ status: 'incomplete' });
    const player = await t.newPlayer(game.id);
    await expect(t.order(player, 'stage2')).rejects.toMatchObject(notForSale);
  });
});

describe('自分のゲームの品', () => {
  test('TC-SEL-04: 開発者が自分で買うと、公開したサイトでもテスト購入になる', async () => {
    const { developer, game } = await h.newGame();
    const row = await h.db.query.developers.findFirst({
      where: eq(schema.developers.id, developer.developerId),
    });
    const owner = await h.newPlayer(game.id, row?.userId);
    const bought = await h.buy(owner, 'stage2');
    expect(bought).toMatchObject({ isTest: true, status: 'paid' });
    // 公開したサイトのトークンのまま、持ち物も見られる。
    const session = await h.core.verifySession(owner.token, GAME_ORIGIN);
    expect(await h.quantities(session.playerId)).toEqual({ stage2: 1 });
    expect(await h.core.requireSite(game.id, GAME_ORIGIN, owner.userId, { country: 'JP' })).toEqual(
      {
        ...{ isTest: true, keepsLocked: false, notForSale: null },
      },
    );
    expect(await h.core.requireSite(game.id, GAME_ORIGIN, null, { country: 'JP' })).toEqual({
      ...{ isTest: false, keepsLocked: false, notForSale: null },
    });
    expect(await h.core.ledgerBalance(`game:${game.id}:unallocated`)).toBe(0);

    // ほかの人の、手元で作ったテストのトークンは、公開したサイトでは使えない。
    const other = await h.newPlayer(game.id, undefined, LOCAL);
    const test = await h.core.verifySession(other.token, LOCAL);
    expect(test.isTest).toBe(true);
    await expect(h.core.verifySession(other.token, GAME_ORIGIN)).rejects.toMatchObject({
      code: 'origin_not_allowed',
    });
    const buyer = await h.newPlayer(game.id);
    expect((await h.buy(buyer, 'stage2')).isTest).toBe(false);
  });
});

describe('おかしな支払いが続いたゲーム', () => {
  const alerts: OperatorAlert[] = [];
  const onOperatorAlert = (alert: OperatorAlert) => {
    alerts.push(alert);
    return Promise.resolve();
  };

  test('TC-SEL-05: 2件目の申し立てか警告で販売が止まり、買った品は使え、運営が再開できる', async () => {
    const t = await temporaryHarness({ onOperatorAlert });
    const { game } = await t.newGame();
    const [first, second, third] = [
      await t.newPlayer(game.id),
      await t.newPlayer(game.id),
      await t.newPlayer(game.id),
    ];
    const orders = [];
    for (const player of [first, second, third]) orders.push(await t.buy(player, 'stage2'));
    // 同じ注文への警告と申し立ては、1件と数える。
    await t.risk('payment.fraud_warning', orders[0]?.id ?? '');
    await t.risk('payment.disputed', orders[0]?.id ?? '');
    await t.order(third, 'potions');
    await t.risk('payment.fraud_warning', orders[1]?.id ?? '');
    await expect(t.order(third, 'potions')).rejects.toMatchObject(notForSale);
    expect(await t.quantities(third.id)).toEqual({ stage2: 1 });
    expect(alerts.filter((a) => a.kind === 'sales_stopped' && a.gameId === game.id)).toHaveLength(
      1,
    );
    // 手元でのテスト購入は、止めている間もできる。
    const local = await t.newPlayer(game.id, undefined, LOCAL);
    expect((await t.buy(local, 'stage2')).status).toBe('paid');

    await t.core.resumeSales(game.id, by('連絡がつき、問題がなかった'));
    await t.order(third, 'potions');
    // 再開のあとは、前の分を数えない。
    await t.risk('payment.fraud_warning', orders[2]?.id ?? '');
    await t.order(third, 'potions');
    const logs = await t.db.query.auditLogs.findMany({
      where: eq(schema.auditLogs.gameId, game.id),
    });
    expect(logs.map((l) => [l.actor, l.action])).toEqual(
      expect.arrayContaining([
        ['system', 'game.sales_stopped'],
        [`operator:${by().operatorId}`, 'game.sales_resumed'],
      ]),
    );
  });

  test('TC-SEL-06: 2件が同時に届いても止まる。運営は1件でも止められる', async () => {
    for (let round = 0; round < 5; round += 1) {
      const { game } = await h.newGame();
      const players = [await h.newPlayer(game.id), await h.newPlayer(game.id)] as const;
      const orders = [await h.buy(players[0], 'stage2'), await h.buy(players[1], 'stage2')];
      await Promise.all(orders.map(({ id }) => h.risk('payment.disputed', id)));
      const next = await h.newPlayer(game.id);
      await expect(h.order(next, 'stage2')).rejects.toMatchObject(notForSale);
    }
    const { game } = await h.newGame();
    await h.core.stopSales(game.id, by('通報があった'));
    await expect(h.order(await h.newPlayer(game.id), 'stage2')).rejects.toMatchObject(notForSale);
  });
});

describe('売り始めの上限', () => {
  test('TC-SEL-07: 上限を超える支払いは始められず、同時に来ても超えない。近づくと運営に知らせる', async () => {
    const alerts: OperatorAlert[] = [];
    const t = await temporaryHarness({
      sellerRules,
      // 上限を数えてから支払いを始めるまでの間に、ほかの人の分が割り込めるようにする。
      purchaseGuard: async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { allowed: true };
      },
      onOperatorAlert: (alert) => {
        alerts.push(alert);
        return Promise.resolve();
      },
    });
    const { developer, game } = await t.newGame();
    const players = await Promise.all([1, 2, 3, 4, 5].map(() => t.newPlayer(game.id)));
    const orders = await Promise.all(players.map((player) => t.order(player, 'stage2')));
    const started = await Promise.allSettled(
      players.map((player, i) => t.core.startCheckout(player.userId, orders[i]?.id ?? '')),
    );
    // 300円を3件で900円。4件目は1,000円を超える。
    expect(started.filter(({ status }) => status === 'fulfilled')).toHaveLength(3);
    expect(alerts).toEqual([
      expect.objectContaining({ kind: 'sales_near_limit', sold: 900, limit: 1_000 }),
    ]);
    // 始めた支払いは、開き直せる。
    const open = started.findIndex(({ status }) => status === 'fulfilled');
    await t.core.startCheckout(players[open]?.userId ?? '', orders[open]?.id ?? '');

    const refused = started.findIndex(({ status }) => status === 'rejected');
    const retry = () =>
      t.core.startCheckout(players[refused]?.userId ?? '', orders[refused]?.id ?? '');
    await expect(retry()).rejects.toMatchObject(notForSale);
    await t.core.setMonthlySalesLimit(developer.developerId, null, by('実績を確かめた'));
    await retry();
    expect((await t.core.viewSeller(developer.developerId)).monthlySalesLimit).toBeNull();
  });

  test('TC-SEL-09: 上限までの残りで買えない商品だけを、会員登録の前に知らせる', async () => {
    const t = await temporaryHarness({ sellerRules });
    const { developer, game } = await t.newGame();
    const player = () => t.newPlayer(game.id);
    for (let i = 0; i < 2; i += 1) await t.buy(await player(), 'stage2');
    const left = async (product?: string) =>
      (await t.core.requireSite(game.id, GAME_ORIGIN, null, { product, country: 'JP' })).notForSale;
    expect(await left('stage2')).toBeNull();
    // 支払いの画面を開いただけの人の分では、まだ断らない。
    const waiting = await player();
    const opened = await t.order(waiting, 'stage2');
    await t.core.startCheckout(waiting.userId, opened.id);
    expect(await left('stage2')).toBeNull();
    await t.core.cancelOrder(waiting.userId, opened.id);

    await t.buy(await player(), 'stage2');
    // 900円まで売れた。300円の品は上限を超え、100円までの品はまだ買える。
    expect(await left('stage2')).toMatchObject({ ownerCanTest: true });
    expect((await left('stage2'))?.reason.ja).toContain('今月販売できる上限に達しました');
    expect(await left('gacha')).toBeNull();
    expect(await left()).toBeNull();
    await t.core.setMonthlySalesLimit(developer.developerId, null, by());
    expect(await left('stage2')).toBeNull();
  });

  test('TC-SEL-08: 数えるのは今月の、全部のゲームの分。返金した分と先月の分は数えない', async () => {
    const t = await temporaryHarness({ sellerRules });
    const { developer, game } = await t.newGame();
    const second = await t.core.createGame(developer, { name: '2本目', url: `${GAME_ORIGIN}/b/` });
    await t.core.putSites(developer, second.id, { sites: [`${GAME_ORIGIN}/b/`] });
    await t.core.putCatalog(developer, second.id, catalog);
    const buyIn = async (gameId: string) => t.buy(await t.newPlayer(gameId), 'stage2');
    const old = await buyIn(game.id);
    await buyIn(second.id);
    const refunded = await buyIn(game.id);
    await expect(buyIn(second.id)).rejects.toMatchObject(notForSale);
    await t.refund(refunded.id, 300);
    await buyIn(second.id);
    await expect(buyIn(game.id)).rejects.toMatchObject(notForSale);
    await t.db
      .update(schema.orders)
      .set({ paidAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000) })
      .where(eq(schema.orders.id, old.id));
    await buyIn(game.id);
  });
});

describe('同じ口座を使う開発者', () => {
  async function shop(options: Partial<CoreOptions> = {}) {
    const t = await temporaryHarness({ sellerRules, ...options });
    /** この口座を登録した、別の会員の開発者と、そのゲーム。 */
    const seller = async (fingerprint: string | null) => {
      const made = await t.newGame();
      const { developerId } = made.developer;
      await setBank(developerId, fingerprint);
      return { ...made, developerId };
    };
    /** 口座を入れるか、替える。false なら消す。 */
    const setBank = async (developerId: string, fingerprint: string | null | false) => {
      const bank = { id: `ba_${fingerprint}`, holder: null, label: '', last4: '' };
      t.payoutProvider.banks.set(
        `acct_${developerId}`,
        fingerprint === false ? null : { ...bank, fingerprint },
      );
      await t.payoutAccountEvent(developerId, 'ready');
    };
    const buyIn = async (gameId: string) => t.buy(await t.newPlayer(gameId), 'stage2');
    // データベースはほかのテストと同じなので、口座はテストごとに変える。
    return { ...t, seller, setBank, buyIn, bank: `bank-${randomUUID()}` };
  }

  test('TC-142-01: 登録を分けても、売り始めの上限は合わせて1人分になる', async () => {
    const t = await shop();
    const [first, second, other] = [
      await t.seller(t.bank),
      await t.seller(t.bank),
      await t.seller(`${t.bank}-other`),
    ];
    await t.buyIn(first.game.id);
    await t.buyIn(second.game.id);
    const last = await t.buyIn(first.game.id);
    // 合わせて900円。上限は1,000円。
    for (const { game } of [first, second]) {
      await expect(t.buyIn(game.id)).rejects.toMatchObject(notForSale);
    }
    expect((await t.core.viewSales(second.developerId)).remaining).toBe(100);
    // 口座の違う開発者には、関わらない。
    await t.buyIn(other.game.id);
    // 販売をやめても、その月に売れた分は残る。
    await t.core.setClosed({ developerId: first.developerId }, true);
    await expect(t.buyIn(second.game.id)).rejects.toMatchObject(notForSale);
    await t.refund(last.id, 300);
    await t.buyIn(second.game.id);
  });

  test('TC-142-02: 上限の外れた人の分は足さない。口座の番号が分からない人どうしも合わせない', async () => {
    const t = await shop();
    const [trusted, fresh] = [await t.seller(t.bank), await t.seller(t.bank)];
    await t.core.setMonthlySalesLimit(trusted.developerId, null, by());
    for (let i = 0; i < 4; i += 1) await t.buyIn(trusted.game.id);
    for (let i = 0; i < 3; i += 1) await t.buyIn(fresh.game.id);
    await expect(t.buyIn(fresh.game.id)).rejects.toMatchObject(notForSale);
    const [a, b] = [await t.seller(null), await t.seller(null)];
    for (let i = 0; i < 3; i += 1) await t.buyIn(a.game.id);
    await t.buyIn(b.game.id);
  });

  test('TC-142-03: 2人のゲームで同時に支払いを始めても、合計は上限を超えない', async () => {
    const t = await shop({
      purchaseGuard: async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return { allowed: true };
      },
    });
    const sellers = [await t.seller(t.bank), await t.seller(t.bank), await t.seller(t.bank)];
    const started = await Promise.allSettled(
      [...sellers, ...sellers].map(async ({ game }) => {
        const player = await t.newPlayer(game.id);
        const order = await t.order(player, 'stage2');
        return t.core.startCheckout(player.userId, order.id);
      }),
    );
    expect(started.filter(({ status }) => status === 'fulfilled')).toHaveLength(3);
  });

  test('TC-142-04: 運営は、同じ口座の開発者を、ゲームの一覧で見つけられる', async () => {
    const t = await shop();
    const [first, second] = [await t.seller(t.bank), await t.seller(t.bank)];
    const name = `もう1つの名前 ${randomUUID()}`;
    const { developers } = schema;
    await t.db.update(developers).set({ name }).where(eq(developers.id, second.developerId));
    expect(await t.core.findGames(first.game.id)).toMatchObject([{ sameBank: [name] }]);
    const alone = await t.seller(`${t.bank}-other`);
    expect(await t.core.findGames(alone.game.id)).toMatchObject([{ sameBank: [] }]);
  });

  test('TC-142-06: 口座を替えても消しても、その月に売れた分は、使った口座の分に残る', async () => {
    const t = await shop();
    const seen = async (id: string) => (await t.core.viewSales(id)).remaining;
    const [moved, removed] = [await t.seller(t.bank), await t.seller(t.bank)];
    await t.buyIn(moved.game.id);
    await t.buyIn(removed.game.id);
    await t.setBank(moved.developerId, `${t.bank}-new`);
    await t.setBank(removed.developerId, false);
    // 前の口座を使い始めた人にも、新しい口座を使う人にも、売れた分が付いてくる。
    const [atOld, atNew] = [await t.seller(t.bank), await t.seller(`${t.bank}-new`)];
    expect(await seen(atOld.developerId)).toBe(400);
    expect(await seen(atNew.developerId)).toBe(700);
    expect(await seen(moved.developerId)).toBe(400);
    // 消しただけなら、月が替わっても、前の口座の人として数える。
    const kept = await t.db.query.developerBanks.findMany({
      where: and(
        eq(schema.developerBanks.developerId, removed.developerId),
        isNull(schema.developerBanks.leftAt),
      ),
    });
    expect(kept).toMatchObject([{ fingerprint: t.bank }]);
    // 元の口座に戻しても、1回ずつしか数えない。
    await t.setBank(removed.developerId, t.bank);
    expect(await seen(removed.developerId)).toBe(400);

    // 先月までに使わなくなった口座は、もう合わせず、番号も消す。
    const { developerBanks } = schema;
    const old = eq(developerBanks.developerId, moved.developerId);
    const lastMonth = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    await t.db
      .update(developerBanks)
      .set({ leftAt: lastMonth })
      .where(and(old, isNotNull(developerBanks.leftAt)));
    expect(await seen(atOld.developerId)).toBe(700);
    await t.core.forgetBanks();
    expect(await t.db.select().from(developerBanks).where(old)).toMatchObject([
      { fingerprint: `${t.bank}-new`, leftAt: null },
    ]);
  });

  test('TC-142-09: 使った口座が重なる人どうしが同時に売っても、行き詰まらず、上限も超えない', async () => {
    const t = await shop({
      purchaseGuard: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { allowed: true };
      },
    });
    const banks = [0, 1, 2, 3].map((i) => `${t.bank}-${i}`);
    const sellers = [];
    for (const order of [banks, banks.toReversed(), [...banks.slice(2), ...banks.slice(0, 2)]]) {
      const seller = await t.seller(null);
      for (const bank of order) await t.setBank(seller.developerId, bank);
      sellers.push(seller);
    }
    const started = await Promise.allSettled(
      [...sellers, ...sellers, ...sellers].map(async ({ game }) => {
        const player = await t.newPlayer(game.id);
        const order = await t.order(player, 'stage2');
        return t.core.startCheckout(player.userId, order.id);
      }),
    );
    expect(started.filter(({ status }) => status === 'fulfilled')).toHaveLength(3);
    for (const one of started) {
      if (one.status === 'rejected') expect(one.reason).toMatchObject(notForSale);
    }
  });

  test('TC-142-07: 払われない支払いの画面が、同じ口座の別のゲームで買う人をふさがない', async () => {
    const t = await shop({ sellerRules: { ...sellerRules, idleMinutes: 0 } });
    const [first, second] = [await t.seller(t.bank), await t.seller(t.bank)];
    for (let i = 0; i < 3; i += 1) {
      const { userId, order } = await open(first.game.id);
      await t.core.startCheckout(userId, order.id);
    }
    await t.buyIn(second.game.id);

    async function open(gameId: string) {
      const player = await t.newPlayer(gameId);
      return { userId: player.userId, order: await t.order(player, 'stage2') };
    }
  });

  test('TC-142-08: 支払い済みの知らせも、同じ口座の人の分が終わるまで待つ', async () => {
    const t = await shop();
    const sellers = [await t.seller(t.bank), await t.seller(t.bank)] as const;
    const check = (tx: Transaction, { developerId }: { developerId: string }) =>
      isOverSalesLimit(tx, { developerId, amount: 300 });
    await t.db.transaction(async (tx) => {
      expect(await check(tx, sellers[0])).toBe(false);
      const other = t.db.transaction(async (later) => {
        await later.execute(sql`set local lock_timeout = '200ms'`);
        return check(later, sellers[1]);
      });
      await expect(other).rejects.toMatchObject({ cause: { code: '55P03' } });
    });
  });
});

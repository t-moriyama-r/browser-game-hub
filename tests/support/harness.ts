import { randomUUID } from 'node:crypto';
import { afterAll, inject, onTestFinished } from 'vitest';
import { connect, schema } from '@game-api/db';
import {
  createCore,
  generateSigningKey,
  type CoinSettings,
  type CoreOptions,
  type FetchPage,
  type Mailer,
  type PayoutRules,
} from '@game-api/core';
import { testDatabase } from './database.ts';
import { SDK_PATH, type CatalogInput, type PayMethod } from '@game-api/contracts';
import {
  FakePaymentProvider,
  FakePayoutProvider,
  type PayoutEvent,
  type RiskEvent,
  type SettlementEvent,
} from '@game-api/payments';

/** 開発者が自分で公開しているゲームのサイト。購入画面とは別のオリジン。 */
export const GAME_ORIGIN = 'https://dev.example';

/** 運営の人がした操作。 */
export const by = (reason = 'テスト') => ({
  operatorId: '00000000-0000-4000-8000-000000000000',
  reason,
});

export const SERVICE_URL = 'https://pay.test';
export const SDK_URL = `${SERVICE_URL}${SDK_PATH}`;
export const sdkTag = (gameId: string, src = SDK_URL) =>
  `<script src="${src}" data-game="${gameId}"></script>`;

export const catalog = {
  items: {
    sword: { name: '剣' },
    shield: { name: '盾' },
    potion: { name: '回復薬', consumable: true },
  },
  products: {
    stage2: { name: 'ステージ2', price: 300 },
    potions: { name: '回復薬5本', price: 100, grants: { potion: 5 } },
    gacha: {
      name: '武器ガチャ',
      prices: { 1: 10, 5: 50, 30: 300 },
      odds: { sword: 10, shield: 90 },
    },
  },
} satisfies CatalogInput;

export const coinSettings: CoinSettings = {
  yenPerCoin: 1,
  packs: [100, 300, 1000],
  validMonths: 6,
  maxBalance: 1500,
  scope: 'shared',
};

interface OrderOptions {
  draws?: number | undefined;
  payWith?: PayMethod;
  key?: string;
}

/** 国内は5,000円、国外は10,000円から振り込む。 */
export const payoutRules: PayoutRules = {
  servicePercent: 20,
  paymentFeePercent: 3.6,
  terms: {
    JP: { minimum: 5_000, cost: { fixed: 450, percent: 0.25 } },
    other: { minimum: 10_000, cost: { fixed: 600, percent: 0 } },
  },
};

/** テストごとに開発者・ゲーム・プレイヤーを新しく作るので、互いのデータに触れない。 */
export async function createHarness(options: Partial<CoreOptions> = {}) {
  const connection = connect(await testDatabase(inject('postgres')));
  const provider = new FakePaymentProvider({ secret: 'test-secret' });
  const sent: Parameters<Mailer['send']>[0][] = [];
  const payoutProvider = new FakePayoutProvider({ secret: 'payout-secret' });
  /** 開発者のサイトの代わり。既定では、どのページにも、どのゲームの行も入っている。 */
  let pages: (url: string) => Promise<string | Awaited<ReturnType<FetchPage>>> = async () => {
    const games = await connection.db.query.games.findMany({ columns: { id: true } });
    return games.map(({ id }) => sdkTag(id)).join('\n');
  };
  const core = createCore({
    db: connection.db,
    providers: [provider],
    issuer: SERVICE_URL,
    signingKey: await generateSigningKey(),
    fetchPage: async (url) => {
      const page = await pages(url);
      return typeof page === 'string' ? { html: page, openerPolicy: null } : page;
    },
    purchaseGuard: () => ({ allowed: true }),
    minimumAge: 18,
    monthlyLimit: null,
    allowConsumables: true,
    coins: coinSettings,
    checks: null,
    operatorEmail: null,
    mailer: { send: (mail) => Promise.resolve(void sent.push(mail)) },
    support: {
      serviceName: 'テスト',
      contact: 'help@pay.test',
      consoleUrl: `${SERVICE_URL}/console`,
      accountUrl: `${SERVICE_URL}/account`,
      opsUrl: `${SERVICE_URL}/ops`,
    },
    payoutProviders: [payoutProvider],
    sellerRules: { newDeveloperMonthlySales: null, stopSalesAfterReports: 2 },
    payoutRules,
    ...options,
  });

  /** 生年月日まで入れ終えた会員。 */
  const newUser = async (values: Partial<typeof schema.users.$inferInsert> = {}) => {
    const [user] = await connection.db
      .insert(schema.users)
      .values({
        ...{ email: `${randomUUID()}@example.com`, emailVerified: true },
        ...{ birthDate: '1990-01-01', ...values },
      })
      .returning();
    if (!user) throw new Error('user was not created');
    return user.id;
  };

  /** 販売を始めた開発者のゲーム。selling が false なら、振込先をまだ登録していない。 */
  const newGame = async (input: CatalogInput = catalog, { selling = true } = {}) => {
    const { id: developerId } = await core.registerDeveloper(await newUser(), 'テスト開発者');
    const developer = { developerId };
    const game = await core.createGame(developer, {
      name: 'テストゲーム',
      url: `${GAME_ORIGIN}/my-game/`,
    });
    await core.putSites(developer, game.id, { sites: [`${GAME_ORIGIN}/my-game/`] });
    await core.putCatalog(developer, game.id, input);
    if (selling) await core.startSelling(developer, 'JP');
    return { developer, game };
  };

  const newPlayer = async (gameId: string, member?: string, origin = GAME_ORIGIN) => {
    const userId = member ?? (await newUser());
    await core.connect(userId, gameId, origin);
    const session = await core.createSession(userId, gameId, origin);
    return { userId, gameId, origin, id: session.playerId, token: session.token };
  };

  const order = (
    player: { userId: string; gameId: string; origin?: string },
    product: string,
    {
      draws = product.startsWith('gacha') ? 1 : undefined,
      payWith,
      key = randomUUID(),
    }: OrderOptions = {},
  ) =>
    core.createOrder(
      player.userId,
      {
        ...{ gameId: player.gameId, origin: player.origin ?? GAME_ORIGIN, product },
        ...(draws === undefined ? {} : { draws }),
        ...(payWith === undefined ? {} : { payWith }),
      },
      key,
    );

  const pay = async (orderId: string, amount: number, extra: Partial<SettlementEvent> = {}) =>
    core.handleWebhook('fake', webhook('payment.succeeded', orderId, amount, extra));

  const refund = async (orderId: string, amount: number, extra: Partial<SettlementEvent> = {}) =>
    core.handleWebhook('fake', webhook('payment.refunded', orderId, amount, extra));

  const webhook = (
    type: SettlementEvent['type'],
    orderId: string,
    amount: number,
    extra: Partial<SettlementEvent> = {},
  ) => {
    const { headers, body } = provider.signedEvent({ type, orderId, amount, ...extra });
    return { headers: new Headers(headers), rawBody: body };
  };

  /** カード会社の側で起きたことの通知。 */
  const risk = (type: RiskEvent['type'], orderId: string) => {
    const { headers, body } = provider.signedRiskEvent(type, orderId);
    return core.handleWebhook('fake', { headers: new Headers(headers), rawBody: body });
  };

  const payoutEvent = (event: PayoutEvent) => {
    const { headers, body } = payoutProvider.signedEvent(event);
    return core.handlePayoutWebhook('fake', { headers: new Headers(headers), rawBody: body });
  };

  const buyCoins = async (
    player: { userId: string; gameId: string; origin?: string },
    coins: number,
  ) => {
    const input = { coins, gameId: player.gameId, origin: player.origin ?? GAME_ORIGIN };
    const created = await core.createCoinOrder(player.userId, input, randomUUID());
    await core.startCheckout(player.userId, created.id);
    if (!created.isTest) await pay(created.id, created.amount);
    return created;
  };

  const balance = async (player: { userId: string; gameId: string; origin?: string }) =>
    (await core.getCoins(player.userId, player.gameId, player.origin ?? GAME_ORIGIN)).balance;

  /** 注文から支払いまで。都度払いなら、決済会社の通知も届かせる。 */
  const buy = async (
    player: { id: string; userId: string; gameId: string; origin?: string },
    product: string,
    options?: OrderOptions,
  ) => {
    const created = await order(player, product, options);
    await core.startCheckout(player.userId, created.id);
    if (created.payWith === 'direct' && !created.isTest) await pay(created.id, created.amount);
    return core.getOrder(created.id, { playerId: player.id });
  };

  const quantities = async (playerId: string) =>
    Object.fromEntries((await core.listItems(playerId)).map((i) => [i.id, i.count]));

  return {
    ...{
      core,
      db: connection.db,
      provider,
      payoutProvider,
      payoutEvent,
      sent,
      close: connection.close,
    },
    /** そのテストの間だけ、開発者のサイトの中身を変える。 */
    setPages: (next: typeof pages) => {
      const previous = pages;
      pages = next;
      onTestFinished(() => {
        pages = previous;
      });
    },
    ...{
      newGame,
      newUser,
      newPlayer,
      order,
      pay,
      refund,
      risk,
      webhook,
      buy,
      buyCoins,
      balance,
      quantities,
    },
  };
}

/** ファイル全体で使う。 */
export async function useHarness(options?: Partial<CoreOptions>) {
  const harness = await createHarness(options);
  afterAll(harness.close);
  return harness;
}

/** 設定を変えて、1つのテストの中だけで使う。 */
export async function temporaryHarness(options: Partial<CoreOptions>) {
  const harness = await createHarness(options);
  onTestFinished(harness.close);
  return harness;
}

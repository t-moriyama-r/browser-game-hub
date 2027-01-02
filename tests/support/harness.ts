import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { afterAll, inject, onTestFinished } from 'vitest';
import { connect, schema } from '@game-api/db';
import { asc, eq, inArray } from 'drizzle-orm';
import {
  createCore,
  generateProofKey,
  generateSigningKey,
  readPayoutWork,
  requestKey,
  writePayoutRun,
  writeRefunds,
  type CoreOptions,
  type FetchPage,
  refundStatementOf,
  type Mailer,
  type OperatorAction,
  type PayoutRules,
} from '@game-api/core';
import { practiceRules } from '../../apps/server/src/rules.ts';
import { ownerDatabase, testDatabase } from './database.ts';
import { SDK_PATH, type CatalogInput, type RefundList } from '@game-api/contracts';
import {
  FakePaymentProvider,
  FakePayoutProvider,
  FakePayoutSender,
  type AuthorizedEvent,
  type PayoutEvent,
  type RiskEvent,
  type SettlementEvent,
} from '@game-api/payments';
import { memoryStore, openBook, runPayouts, type RunOptions } from '@game-api/payouts';
import { APPROVE_ORIGIN, approversOf, signStatement } from './approvals.ts';
import { Passkey } from './passkey.ts';
import { notify, notifyPayout } from './notify.ts';

/** 開発者が自分で公開しているゲームのサイト。購入画面とは別のオリジン。 */
export const GAME_ORIGIN = 'https://dev.example';

const OPERATOR = '00000000-0000-4000-8000-000000000000';
/** 運営の人がした操作。 */
export const by = (reason = 'テスト') => ({
  operatorId: OPERATOR,
  reason,
});

export const SERVICE_URL = 'https://pay.test';
export const TERMS_VERSION = '2026-12-01';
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

interface OrderOptions {
  draws?: number | undefined;
  key?: string;
  /** 接続元の国。 */
  country?: string | null;
  /** 画面の言葉。 */
  lang?: 'ja' | 'en' | undefined;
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
  const owner = connect(await ownerDatabase(inject('postgres')));
  const provider = new FakePaymentProvider({ secret: 'test-secret' });
  const sent: Parameters<Mailer['send']>[0][] = [];
  const payoutProvider = new FakePayoutProvider({ secret: 'payout-secret' });
  /** どのゲームのサイトとして開いたか。既定では、どのページにも、そのゲームの行だけが入っている。 */
  const opened = new AsyncLocalStorage<string>();
  let pages: (url: string) => Promise<string | Awaited<ReturnType<FetchPage>>> = () =>
    Promise.resolve(sdkTag(opened.getStore() ?? ''));
  const core = createCore({
    db: connection.db,
    providers: [provider],
    issuer: SERVICE_URL,
    termsVersion: TERMS_VERSION,
    signingKey: await generateSigningKey(),
    proofKey: await generateProofKey(),
    itemSecret: 'item-secret',
    fetchPage: async (url) => {
      const page = await pages(url);
      return typeof page === 'string' ? { html: page, openerPolicy: null } : page;
    },
    purchaseGuard: () => ({ allowed: true }),
    minimumAge: 18,
    monthlyLimit: null,
    allowConsumables: true,
    checks: null,
    operatorEmail: null,
    mailer: { send: (mail) => Promise.resolve(void sent.push(mail)) },
    mailsPerDay: 1_000_000,
    support: {
      serviceName: { ja: 'テスト', en: 'Test' },
      contact: 'help@pay.test',
      consoleUrl: `${SERVICE_URL}/console`,
      accountUrl: `${SERVICE_URL}/account`,
      opsUrl: `${SERVICE_URL}/ops`,
    },
    payoutProviders: [payoutProvider],
    sellerRules: { monthlySalesSteps: [], stopSalesAfterReports: 2 },
    payoutRules,
    payoutHolds: [],
    ...options,
  });
  /** このサービスに登録した開発者。データベースは、同じファイルのほかのテストと分け合っている。 */
  const mine = new Set<string>();
  const registerDeveloper = core.registerDeveloper.bind(core);
  core.registerDeveloper = async (...input) => {
    const made = await registerDeveloper(...input);
    mine.add(made.id);
    return made;
  };

  const putSites = core.putSites.bind(core);
  core.putSites = (actor, gameId, ...rest) =>
    opened.run(gameId, () => putSites(actor, gameId, ...rest));
  const previewSale = core.previewSale.bind(core);
  core.previewSale = (actor, gameId, link) =>
    opened.run(gameId, () => previewSale(actor, gameId, link));
  const startSale = core.startSale.bind(core);
  core.startSale = (actor, gameId, input) =>
    opened.run(gameId, () => startSale(actor, gameId, input));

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
      key = randomUUID(),
      country = 'JP',
      lang,
    }: OrderOptions = {},
  ) =>
    core.createOrder(
      player.userId,
      {
        ...{ gameId: player.gameId, origin: player.origin ?? GAME_ORIGIN, product },
        ...(draws === undefined ? {} : { draws }),
      },
      key,
      { country, ...(lang ? { lang } : {}) },
    );

  const pay = async (orderId: string, amount: number, extra: Partial<SettlementEvent> = {}) =>
    notify(core, 'fake', webhook('payment.succeeded', orderId, amount, extra));

  /** 枠を押さえた通知。引き落とすかどうかが、ここで決まる。 */
  const authorize = (
    orderId: string,
    amount: number,
    cardCountry: string | null,
    cardId: string | null = `card_${orderId}`,
    more: Partial<Pick<AuthorizedEvent, 'authentication' | 'customer' | 'holdUntil'>> = {},
  ) => {
    const { headers, body } = provider.signedAuthorization({
      ...{ orderId, amount, cardCountry, cardId, ...more },
    });
    return notify(core, 'fake', { headers: new Headers(headers), rawBody: body });
  };

  const refund = async (orderId: string, amount: number, extra: Partial<SettlementEvent> = {}) =>
    notify(core, 'fake', webhook('payment.refunded', orderId, amount, extra));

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
  const risk = (
    type: RiskEvent['type'],
    orderId: string,
    more?: Omit<RiskEvent, 'id' | 'type' | 'paymentId'>,
  ) => {
    const { headers, body } = provider.signedRiskEvent(type, orderId, more);
    return notify(core, 'fake', { headers: new Headers(headers), rawBody: body });
  };

  const payoutSender = new FakePayoutSender(provider, payoutProvider);
  /** 承認してよい人の、承認の画面で作ったパスキー。 */
  const approver = new Passkey();
  /** 振込の控え。データベースとは別の所にある。 */
  const store = memoryStore();
  /** 振込のプログラムが送ったメール。 */
  const payoutLetters: Parameters<Mailer['send']>[0][] = [];

  /** 運営が、画面に出ている振込を、承認の画面で承認する。shown を渡すと、前に開いた画面からの承認になる。 */
  const approve = async (
    payoutId: string,
    who: OperatorAction = by(),
    shown?: { bankChangedAt: string | null },
  ) => {
    await connection.db
      .insert(schema.operators)
      .values({ id: who.operatorId, name: 'テスト' })
      .onConflictDoNothing();
    const view = (await core.listAllPayouts()).find(({ id }) => id === payoutId);
    const seen = shown ?? { bankChangedAt: view?.bankChangedAt ?? null };
    const statement = await core.preparePayout(payoutId, seen);
    await core.approvePayout(payoutId, who, seen, signStatement(statement, approver));
  };

  /** 運営が、待っている返金を、承認の画面で承認する。 */
  const approveRefunds = async (list: RefundList) => {
    const at = { operatorId: OPERATOR, reason: 'テスト' };
    await connection.db
      .insert(schema.operators)
      .values({ id: OPERATOR, name: 'テスト' })
      .onConflictDoNothing();
    await core.approveRefunds(at, { list, ...signStatement(refundStatementOf(list), approver) });
  };

  const ownOrders = async () => {
    const { orders, players, games } = schema;
    const found = await connection.db
      .select({ order: orders })
      .from(orders)
      .innerJoin(players, eq(players.id, orders.playerId))
      .innerJoin(games, eq(games.id, players.gameId))
      .where(inArray(games.developerId, [...mine]))
      .orderBy(asc(orders.refundRequestedAt), asc(orders.createdAt));
    return found.map(({ order }) => order);
  };

  /** 振込のプログラムが読む、データベースの中身。支払いの会社もテストごとに別なので、ほかのテストの開発者の分は読まない。 */
  const readWork = async () => {
    const work = await readPayoutWork(connection.db, provider.name);
    const own = new Set((await ownOrders()).map(({ id }) => id));
    return {
      ...work,
      payouts: work.payouts.filter(({ developerId }) => mine.has(developerId)),
      rows: work.rows.filter(({ developer }) => mine.has(developer)),
      refunds: work.refunds.filter(({ order }) => own.has(order)),
    };
  };

  /** 振込のプログラムを1回動かす。 */
  const payOut = async (more: Partial<RunOptions> = {}) => {
    // テストでは、注文の払った時刻だけを昔にする。会社の記録も、それに合わせる。
    for (const { id, paidAt } of await ownOrders()) if (paidAt) provider.paidAt.set(id, paidAt);
    return runPayouts({
      readWork,
      writeRun: (run) => writePayoutRun(connection.db, run),
      writeRefunds: (news) => writeRefunds(connection.db, news),
      ...{
        book: openBook(store),
        sender: payoutSender,
        serverCanSend: () => Promise.resolve(false),
      },
      mailer: { send: (mail) => Promise.resolve(void payoutLetters.push(mail)) },
      mail: { fromName: 'テスト', operator: 'ops@pay.test', contact: 'help@pay.test' },
      ...{ rules: payoutRules, returnsPerDay: 1_000_000 },
      limits: { refundsPerDay: 1_000_000, unsignedLoss: 1_000_000, loss: 1_000_000 },
      openLoss: { ...practiceRules.lossRule, limit: 1_000_000_000 },
      ...{ approveOrigin: APPROVE_ORIGIN, approvers: approversOf(approver) },
      ...more,
    });
  };

  const DAY = 24 * 60 * 60_000;
  /** 初めての口座への振込は、知らせてから1日待つので、次の日の分まで動かす。 */
  const payOutTwice = async () => {
    await payOut();
    return payOut({ now: () => new Date(Date.now() + DAY) });
  };

  /** 返金すると決めた注文を、決めた順に。 */
  const refundsAsked = async () => {
    const asked = (await ownOrders()).filter(({ refundRequestedAt }) => refundRequestedAt);
    return asked.map(({ id: orderId, amount }) => ({ orderId, amount }));
  };

  const lastKey = async (payoutId: string) => {
    const payout = await connection.db.query.payouts.findFirst({
      where: eq(schema.payouts.id, payoutId),
    });
    return requestKey({ id: payoutId, attempt: payout?.attempt ?? 0 });
  };
  /** 振込の会社からの知らせ。key を省くと、その振込で最後に頼んだ分の結果にする。 */
  const payoutEvent = async (
    event:
      | Extract<PayoutEvent, { reference: string }>
      | (Omit<Extract<PayoutEvent, { key: string }>, 'key'> & { key?: string }),
  ) => {
    const { headers, body } = payoutProvider.signedEvent(
      'reference' in event ? event : { key: await lastKey(event.payoutId), ...event },
    );
    return notifyPayout(core, 'fake', { headers: new Headers(headers), rawBody: body });
  };

  /** 振込先の状態が変わったという知らせ。 */
  const payoutAccountEvent = async (
    developerId: string,
    status: FakePayoutProvider['status'],
  ): Promise<boolean> => {
    payoutProvider.status = status;
    const reference = `acct_${developerId}`;
    const event = { id: randomUUID(), type: 'account.updated', reference } as const;
    return payoutEvent(event).finally(() => (payoutProvider.status = 'ready'));
  };

  /** 注文から支払いまで。テスト購入でなければ、決済会社の通知も届かせる。 */
  const buy = async (
    player: { id: string; userId: string; gameId: string; origin?: string },
    product: string,
    options?: OrderOptions,
  ) => {
    const created = await order(player, product, options);
    await core.startCheckout(player.userId, created.id);
    if (!created.isTest) await pay(created.id, created.amount);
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
      payoutSender,
      approver,
      store,
      payoutLetters,
      approve,
      approveRefunds,
      readWork,
      payOut,
      payOutTwice,
      refundsAsked,
      payoutEvent,
      payoutAccountEvent,
      sent,
      /** 表の持ち主。サーバーには許していないことを試すときと、ふつうは起きない故障を作るときに使う。 */
      ownerDb: owner.db,
      close: async () => {
        await Promise.all([connection.close(), owner.close()]);
      },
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
      authorize,
      refund,
      risk,
      webhook,
      buy,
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

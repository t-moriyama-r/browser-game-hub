import { randomUUID } from 'node:crypto';
import { afterAll, inject, onTestFinished } from 'vitest';
import { connect } from '@hub/db';
import { createCore, generateSigningKey, type CoreOptions } from '@hub/core';
import type { CatalogInput } from '@hub/contracts';
import { FakePaymentProvider, type PaymentEvent } from '@hub/payments';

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
}

/** テストごとに開発者・ゲーム・プレイヤーを新しく作るので、互いのデータに触れない。 */
export async function createHarness(options: Partial<CoreOptions> = {}) {
  const connection = connect(inject('databaseUrl'));
  const provider = new FakePaymentProvider({ secret: 'test-secret' });
  const core = createCore({
    db: connection.db,
    providers: [provider],
    issuer: 'https://hub.test',
    signingKey: await generateSigningKey(),
    purchaseGuard: () => ({ allowed: true }),
    allowConsumables: true,
    ...options,
  });

  const newGame = async (input: CatalogInput = catalog) => {
    const developer = await core.createDeveloper('テスト開発者');
    const game = await core.createGame(developer.id, { name: 'テストゲーム' });
    await core.putCatalog(developer.id, game.id, input);
    return { developer, game };
  };

  const newPlayer = async (gameId: string) => {
    const userId = `user-${randomUUID()}`;
    const session = await core.createSession(userId, gameId);
    return { userId, gameId, id: session.playerId, token: session.token };
  };

  const order = (
    player: { userId: string; gameId: string },
    product: string,
    { draws = product === 'gacha' ? 1 : undefined, key = randomUUID() }: OrderOptions = {},
  ) =>
    core.createOrder(
      player.userId,
      { gameId: player.gameId, product, ...(draws === undefined ? {} : { draws }) },
      key,
    );

  const pay = async (orderId: string, amount: number, extra: Partial<PaymentEvent> = {}) =>
    core.handleWebhook('fake', webhook('payment.succeeded', orderId, amount, extra));

  const refund = async (orderId: string, amount: number, extra: Partial<PaymentEvent> = {}) =>
    core.handleWebhook('fake', webhook('payment.refunded', orderId, amount, extra));

  const webhook = (
    type: PaymentEvent['type'],
    orderId: string,
    amount: number,
    extra: Partial<PaymentEvent> = {},
  ) => {
    const { headers, body } = provider.signedEvent({ type, orderId, amount, ...extra });
    return { headers: new Headers(headers), rawBody: body };
  };

  /** 注文から支払いの確定まで。 */
  const buy = async (
    player: { id: string; userId: string; gameId: string },
    product: string,
    options?: OrderOptions,
  ) => {
    const created = await order(player, product, options);
    await core.startCheckout(player.userId, created.id);
    await pay(created.id, created.amount);
    return core.getOrder(created.id, { playerId: player.id });
  };

  const quantities = async (playerId: string) =>
    Object.fromEntries((await core.listItems(playerId)).map((i) => [i.id, i.count]));

  return {
    ...{ core, db: connection.db, provider, close: connection.close },
    ...{ newGame, newPlayer, order, pay, refund, webhook, buy, quantities },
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

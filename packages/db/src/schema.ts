import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const id = () => uuid().primaryKey().defaultRandom();
const createdAt = () => timestamp({ withTimezone: true }).notNull().defaultNow();

export const developers = pgTable('developers', {
  id: id(),
  name: text().notNull(),
  createdAt: createdAt(),
});

/** 秘密鍵は控えを持たず、ハッシュだけを残す。 */
export const apiKeys = pgTable(
  'api_keys',
  {
    id: id(),
    developerId: uuid()
      .notNull()
      .references(() => developers.id),
    secretHash: text().notNull().unique(),
    createdAt: createdAt(),
    revokedAt: timestamp({ withTimezone: true }),
  },
  (t) => [index().on(t.developerId)],
);

export const games = pgTable(
  'games',
  {
    id: id(),
    developerId: uuid()
      .notNull()
      .references(() => developers.id),
    name: text().notNull(),
    status: text({ enum: ['active', 'suspended'] })
      .notNull()
      .default('active'),
    createdAt: createdAt(),
  },
  (t) => [
    index().on(t.developerId),
    check('games_status_check', sql`${t.status} in ('active', 'suspended')`),
  ],
);

export const items = pgTable(
  'items',
  {
    id: id(),
    gameId: uuid()
      .notNull()
      .references(() => games.id),
    key: text().notNull(),
    name: text().notNull(),
    consumable: boolean().notNull(),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.gameId, t.key)],
);

export const products = pgTable(
  'products',
  {
    id: id(),
    gameId: uuid()
      .notNull()
      .references(() => games.id),
    key: text().notNull(),
    active: boolean().notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.gameId, t.key)],
);

export type ProductDefinition =
  | { kind: 'grant'; amount: number; grants: { itemId: string; quantity: number }[] }
  | {
      kind: 'gacha';
      options: { draws: number; amount: number }[];
      /** rate は 10万分のいくつか。合計は必ず 10万。 */
      odds: { itemId: string; rate: number }[];
    };

/**
 * 名前、価格、中身、確率の組。変更は新しい版として足し、既存の行は書き換えない。
 * 注文が版を指すので、買う前に見せた確率と抽選に使う確率が必ず一致する。
 */
export const productVersions = pgTable(
  'product_versions',
  {
    id: id(),
    productId: uuid()
      .notNull()
      .references(() => products.id),
    version: integer().notNull(),
    name: text().notNull(),
    currency: text({ enum: ['JPY'] }).notNull(),
    definition: jsonb().$type<ProductDefinition>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.productId, t.version)],
);

/** ゲームごとに別の番号を割り当てる。開発者同士が同じ人を突き合わせられないようにするため。 */
export const players = pgTable(
  'players',
  {
    id: id(),
    gameId: uuid()
      .notNull()
      .references(() => games.id),
    /** ハブの利用者の番号。ログインの方式が決まるまでは、文字列としてだけ扱う。 */
    hubUserId: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.gameId, t.hubUserId)],
);

export const orders = pgTable(
  'orders',
  {
    id: id(),
    playerId: uuid()
      .notNull()
      .references(() => players.id),
    productVersionId: uuid()
      .notNull()
      .references(() => productVersions.id),
    /** ガチャで引く回数。ガチャでなければ null。 */
    draws: integer(),
    amount: integer().notNull(),
    currency: text({ enum: ['JPY'] }).notNull(),
    status: text({ enum: ['created', 'paid', 'refunded', 'canceled'] })
      .notNull()
      .default('created'),
    idempotencyKey: text().notNull(),
    provider: text(),
    providerReference: text(),
    checkoutAction: jsonb().$type<{ type: 'redirect'; url: string } | { type: 'none' }>(),
    paymentId: text(),
    /** 運営が目を通す理由。購入の処理は止めない。 */
    reviewReason: text({ enum: ['paid_after_cancel', 'already_owned'] }),
    createdAt: createdAt(),
    paidAt: timestamp({ withTimezone: true }),
    refundedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    unique().on(t.playerId, t.idempotencyKey),
    check('orders_status_check', sql`${t.status} in ('created', 'paid', 'refunded', 'canceled')`),
    check('orders_amount_check', sql`${t.amount} > 0`),
    check(
      'orders_paid_check',
      sql`(${t.status} in ('paid', 'refunded')) = (${t.paidAt} is not null)`,
    ),
    check('orders_refunded_check', sql`(${t.status} = 'refunded') = (${t.refundedAt} is not null)`),
  ],
);

/** 受け取った通知の控え。主キーが、同じ通知の二重処理を防ぐ。 */
export const providerEvents = pgTable(
  'provider_events',
  {
    provider: text().notNull(),
    eventId: text().notNull(),
    type: text({
      enum: ['payment.succeeded', 'payment.failed', 'payment.refunded'],
    }).notNull(),
    /** 通知に書かれた番号のまま残す。存在しない注文を指すこともある。 */
    orderId: text().notNull(),
    paymentId: text().notNull(),
    amount: bigint({ mode: 'number' }).notNull(),
    currency: text().notNull(),
    status: text({ enum: ['applied', 'ignored', 'deferred', 'needs_review'] }).notNull(),
    reason: text(),
    receivedAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.provider, t.eventId] }), index().on(t.orderId, t.status)],
);

/** 付与の記録。持ち数は、取り消されていない行の remaining の合計。 */
export const itemGrants = pgTable(
  'item_grants',
  {
    id: id(),
    playerId: uuid()
      .notNull()
      .references(() => players.id),
    itemId: uuid()
      .notNull()
      .references(() => items.id),
    orderId: uuid()
      .notNull()
      .references(() => orders.id),
    quantity: integer().notNull(),
    remaining: integer().notNull(),
    createdAt: createdAt(),
    revokedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    // 1つの注文から同じアイテムが二重に付くことを、DB の側でも防ぐ。
    uniqueIndex().on(t.orderId, t.itemId),
    index().on(t.playerId, t.itemId),
    check('item_grants_remaining_check', sql`${t.remaining} between 0 and ${t.quantity}`),
    check('item_grants_quantity_check', sql`${t.quantity} > 0`),
  ],
);

export const itemConsumptions = pgTable(
  'item_consumptions',
  {
    id: id(),
    playerId: uuid()
      .notNull()
      .references(() => players.id),
    itemId: uuid()
      .notNull()
      .references(() => items.id),
    quantity: integer().notNull(),
    /** 使った直後の持ち数。同じ依頼が再び届いたら、この値を返す。 */
    quantityAfter: integer().notNull(),
    idempotencyKey: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.playerId, t.idempotencyKey)],
);

/**
 * 抽選の記録。追記だけ。
 * roll は 0 以上 10万 未満の乱数で、注文が指す版の odds に当てはめると itemId になる。
 */
export const gachaDraws = pgTable(
  'gacha_draws',
  {
    orderId: uuid()
      .notNull()
      .references(() => orders.id),
    drawIndex: integer().notNull(),
    itemId: uuid()
      .notNull()
      .references(() => items.id),
    roll: integer().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.orderId, t.drawIndex] }),
    check('gacha_draws_roll_check', sql`${t.roll} between 0 and 99999`),
  ],
);

/** 複式の台帳。追記だけで、取引ごとの合計は必ず 0 になる。 */
export const ledgerTransactions = pgTable(
  'ledger_transactions',
  {
    id: id(),
    kind: text({ enum: ['sale', 'refund'] }).notNull(),
    orderId: uuid()
      .notNull()
      .references(() => orders.id),
    provider: text().notNull(),
    eventId: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique().on(t.orderId, t.kind),
    foreignKey({
      columns: [t.provider, t.eventId],
      foreignColumns: [providerEvents.provider, providerEvents.eventId],
    }),
  ],
);

export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    id: id(),
    transactionId: uuid()
      .notNull()
      .references(() => ledgerTransactions.id),
    account: text().notNull(),
    /** 借方が正、貸方が負。 */
    amount: bigint({ mode: 'number' }).notNull(),
    currency: text({ enum: ['JPY'] }).notNull(),
  },
  (t) => [
    index().on(t.account),
    index().on(t.transactionId),
    check('ledger_entries_amount_check', sql`${t.amount} <> 0`),
  ],
);

/** API の入出力の形。SDK、API、テストがすべてここを参照する。 */
import { z } from 'zod';

export const keySchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, '半角の小文字・数字・_・- で64文字まで');

const nameSchema = z.string().trim().min(1).max(100);

/** 円。小数は持たない。上限は打ち間違いを止めるための値で、事業上の上限額ではない。 */
export const priceSchema = z.int().min(1).max(100_000);
const quantitySchema = z.int().min(1).max(9_999);
const weightSchema = z.int().min(1).max(1_000_000);

export const itemInputSchema = z.strictObject({
  name: nameSchema,
  /** true なら使うと減る。false(既定)なら持っているかどうかだけを見る。 */
  consumable: z.boolean().default(false),
});

/** 買うと決まったアイテムが付く商品。 */
const grantProductSchema = z.strictObject({
  name: nameSchema,
  price: priceSchema,
  grants: z
    .record(keySchema, quantitySchema)
    .refine((v) => Object.keys(v).length > 0, 'アイテムを1つ以上指定してください'),
});

/** 買うと抽選でアイテムが付く商品。odds は重みで、合計は自由。 */
const gachaProductSchema = z.strictObject({
  name: nameSchema,
  price: priceSchema,
  /** 1回の購入で引く回数。 */
  draws: z.int().min(1).max(100).default(1),
  odds: z
    .record(keySchema, weightSchema)
    .refine((v) => Object.keys(v).length > 0, 'アイテムを1つ以上指定してください')
    .refine((v) => Object.keys(v).length <= 1_000, 'アイテムは1000種類までです'),
});

export const productInputSchema = z.union([grantProductSchema, gachaProductSchema]);
export type ProductInput = z.infer<typeof productInputSchema>;

/** ゲーム1本ぶんの商品設定。まるごと送ると、その内容に置き換わる。 */
export const catalogInputSchema = z
  .strictObject({
    items: z.record(keySchema, itemInputSchema),
    products: z.record(keySchema, productInputSchema),
  })
  .superRefine((catalog, ctx) => {
    for (const [productKey, product] of Object.entries(catalog.products)) {
      const field = 'odds' in product ? 'odds' : 'grants';
      const refs = 'odds' in product ? product.odds : product.grants;
      for (const itemKey of Object.keys(refs)) {
        if (!Object.hasOwn(catalog.items, itemKey)) {
          ctx.addIssue({
            code: 'custom',
            path: ['products', productKey, field, itemKey],
            message: `items に ${itemKey} がありません`,
          });
        }
      }
    }
  });
export type CatalogInput = z.input<typeof catalogInputSchema>;
export type Catalog = z.output<typeof catalogInputSchema>;

export const createGameInputSchema = z.strictObject({ name: nameSchema });
export const createOrderInputSchema = z.strictObject({ product: keySchema });
export const consumeInputSchema = z.strictObject({ quantity: quantitySchema.default(1) });
export const createSessionInputSchema = z.strictObject({ gameId: z.uuid() });
export const idempotencyKeySchema = z.string().min(8).max(200);

export interface OddsView {
  item: string;
  name: string;
  weight: number;
  totalWeight: number;
  /** 表示用。小数第4位までの百分率。 */
  percent: string;
}

export interface ProductView {
  key: string;
  name: string;
  price: number;
  currency: 'JPY';
  kind: 'grant' | 'gacha';
  grants?: { item: string; name: string; quantity: number }[];
  draws?: number;
  odds?: OddsView[];
}

export interface OwnedItem {
  item: string;
  name: string;
  consumable: boolean;
  quantity: number;
}

export type OrderStatus = 'created' | 'paid' | 'refunded' | 'canceled';

export interface OrderView {
  id: string;
  gameId: string;
  playerId: string;
  product: ProductView;
  amount: number;
  currency: 'JPY';
  status: OrderStatus;
  createdAt: string;
  /** この注文で付いたアイテム。ガチャは引いた順。支払いが済むまでは空。 */
  received: { item: string; name: string; quantity: number }[];
}

export interface SessionView {
  token: string;
  playerId: string;
  gameId: string;
  expiresAt: string;
}

export interface CheckoutView {
  orderId: string;
  /** none は、画面の移動なしで支払いが進む決済手段。 */
  action: { type: 'redirect'; url: string } | { type: 'none' };
}

export const errorCodes = [
  'invalid_request',
  'unauthorized',
  'forbidden',
  'not_found',
  'conflict',
  'already_owned',
  'insufficient_items',
  'not_consumable',
  'game_suspended',
  'purchase_not_allowed',
  'invalid_signature',
  'internal',
] as const;
export type ErrorCode = (typeof errorCodes)[number];

export interface ErrorBody {
  error: { code: ErrorCode; message: string; details?: unknown };
}

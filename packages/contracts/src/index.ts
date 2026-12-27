/** API の入出力の形。SDK、API、テストがすべてここを参照する。 */
import { z } from 'zod';

export const keySchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, '半角の小文字・数字・_・- で64文字まで');

const nameSchema = z.string().trim().min(1).max(100);

/** 円。小数は持たない。上限は打ち間違いを止めるための値で、事業上の上限額ではない。 */
export const priceSchema = z.int().min(1).max(100_000);
const countSchema = z.int().min(1).max(9_999);

/** 提供割合は 10万分のいくつかの整数で扱う。小数の誤差で、表示と抽選がずれないようにするため。 */
export const RATE_TOTAL = 100_000;
export const toRate = (percent: number) => Math.round(percent * 1_000);

const percentSchema = z
  .number()
  .min(0.001)
  .max(100)
  .refine((v) => Math.abs(v * 1_000 - toRate(v)) < 1e-6, '小数第3位までで指定してください');

export const itemInputSchema = z.strictObject({
  name: nameSchema,
  /** true なら使うと減る。false(既定)なら持っているかどうかだけを見る。 */
  consumable: z.boolean().default(false),
});

/** 買うと決まったアイテムが付く商品。 */
const grantProductSchema = z.strictObject({
  name: nameSchema,
  price: priceSchema,
  /** 省くと、商品と同じ ID のアイテムが1つ付く。 */
  grants: z
    .record(keySchema, countSchema)
    .refine((v) => Object.keys(v).length > 0, 'アイテムを1つ以上指定してください')
    .optional(),
});

/** 買うと抽選でアイテムが付く商品。 */
const gachaProductSchema = z.strictObject({
  name: nameSchema,
  /** 引く回数ごとの価格。{ "5": 50, "10": 100 } なら、5回50円か10回100円を選べる。 */
  prices: z
    .record(z.string().regex(/^([1-9]\d?|100)$/, '回数は1〜100で指定してください'), priceSchema)
    .refine((v) => Object.keys(v).length > 0, '回数と価格を1つ以上指定してください'),
  /** 提供割合(%)。合計がちょうど100でなければ登録できない。 */
  odds: z
    .record(keySchema, percentSchema)
    .refine((v) => Object.keys(v).length <= 1_000, 'アイテムは1000種類までです')
    .refine(
      (v) => Object.values(v).reduce((total, percent) => total + toRate(percent), 0) === RATE_TOTAL,
      '提供割合の合計を100%にしてください',
    ),
});

export const productInputSchema = z.union([grantProductSchema, gachaProductSchema]);
export type ProductInput = z.infer<typeof productInputSchema>;

/** ゲーム1本ぶんの商品設定。まるごと送ると、その内容に置き換わる。 */
export const catalogInputSchema = z
  .strictObject({
    items: z.record(keySchema, itemInputSchema).default({}),
    products: z.record(keySchema, productInputSchema),
  })
  .transform(({ items, products }) => {
    // 中身を省いた商品は、同じ ID のアイテムを付けるものとして補う。
    const filled = { ...items };
    for (const [id, product] of Object.entries(products)) {
      if ('odds' in product || product.grants) continue;
      if (!Object.hasOwn(filled, id)) filled[id] = { name: product.name, consumable: false };
      product.grants = { [id]: 1 };
    }
    return { items: filled, products };
  })
  .superRefine((catalog, ctx) => {
    for (const [productId, product] of Object.entries(catalog.products)) {
      const field = 'odds' in product ? 'odds' : 'grants';
      const refs = 'odds' in product ? product.odds : (product.grants ?? {});
      for (const itemId of Object.keys(refs)) {
        if (!Object.hasOwn(catalog.items, itemId)) {
          ctx.addIssue({
            code: 'custom',
            path: ['products', productId, field, itemId],
            message: `items に ${itemId} がありません`,
          });
        }
      }
    }
  });
export type CatalogInput = z.input<typeof catalogInputSchema>;
export type Catalog = z.output<typeof catalogInputSchema>;

export const createGameInputSchema = z.strictObject({ name: nameSchema });
export const createOrderInputSchema = z.strictObject({
  gameId: z.uuid(),
  product: keySchema,
  /** ガチャで引く回数。商品の prices にある回数だけを選べる。 */
  draws: z.int().optional(),
});
export type CreateOrderInput = z.infer<typeof createOrderInputSchema>;
export const consumeInputSchema = z.strictObject({ count: countSchema.default(1) });
export const createSessionInputSchema = z.strictObject({ gameId: z.uuid() });
export const idempotencyKeySchema = z.string().min(8).max(200);

interface ItemLabel {
  id: string;
  name: string;
}

export interface GrantProductView {
  id: string;
  name: string;
  currency: 'JPY';
  kind: 'grant';
  price: number;
  grants: (ItemLabel & { count: number })[];
}

export interface GachaProductView {
  id: string;
  name: string;
  currency: 'JPY';
  kind: 'gacha';
  options: { draws: number; price: number }[];
  /** 提供割合(%)。抽選に使う表から作るので、表示と抽選はずれない。 */
  odds: (ItemLabel & { percent: number })[];
}

export type ProductView = GrantProductView | GachaProductView;

export interface OwnedItem extends ItemLabel {
  consumable: boolean;
  count: number;
}

export type OrderStatus = 'created' | 'paid' | 'refunded' | 'canceled';

export interface OrderView {
  id: string;
  gameId: string;
  playerId: string;
  product: ProductView;
  /** ガチャで引く回数。ガチャでなければ null。 */
  draws: number | null;
  amount: number;
  currency: 'JPY';
  status: OrderStatus;
  createdAt: string;
  /** この注文で付いたアイテム。ガチャは引いた順。支払いが済むまでは空。 */
  received: (ItemLabel & { count: number })[];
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

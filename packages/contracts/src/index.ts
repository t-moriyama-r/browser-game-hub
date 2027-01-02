/** API の入出力の形。SDK、API、テストがすべてここを参照する。 */
import { z } from 'zod';
import { DATA_NAME, DATA_NAME_RULE } from './item-data.ts';
import type { Lang, Words } from './language.ts';
import { cleanName, TITLE_LENGTH } from './names.ts';
import { MAX_PRICE, type PlanPrize, type PlanProblem } from './plan.ts';
import { signInProviders, type SignInProvider } from './sign-in.ts';
import {
  FLAG_REASONS,
  REFUND_METHODS,
  REPORT_SYMPTOMS,
  STOP_REASONS,
  type FlagReason,
  type RefundMethod,
  type ReportSymptom,
  type StopReason,
} from './values.ts';

export * from './language.ts';
export * from './names.ts';
export * from './plan.ts';
export * from './sign-in.ts';
export * from './values.ts';

/** 開かれた住所を、サービスの住所の中から選ぶ。どれでもなければ、いまの住所とみなす。 */
export const openedOrigin = (
  url: string,
  { serviceOrigin, formerOrigins = [] }: { serviceOrigin: string; formerOrigins?: string[] },
): string => {
  // プロキシの内側は http でつなぐので、住所に書かれた「:443」が残る。
  const host = new URL(url).host.replace(/:443$/, '');
  return formerOrigins.find((origin) => new URL(origin).host === host) ?? serviceOrigin;
};

export const keySchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, '半角の小文字・数字・_・- で64文字まで');

const nameSchema = z.string().trim().min(1).max(100);
/** ゲーム、商品、アイテムの名前。買う人の画面と、AI に渡す説明に載る。 */
const titleSchema = z
  .string()
  .transform(cleanName)
  .pipe(
    z
      .string()
      .min(1, '名前を入力してください')
      .max(TITLE_LENGTH, `名前は${TITLE_LENGTH}文字までです`),
  );

/** 円。小数は持たない。上限は打ち間違いを止めるための値で、事業上の上限額ではない。 */
export const priceSchema = z.int().min(1).max(MAX_PRICE);
const countSchema = z.int().min(1).max(9_999);

/** 提供割合は 10万分のいくつかの整数で扱う。小数の誤差で、表示と抽選がずれないようにするため。 */
export const RATE_TOTAL = 100_000;
export const toRate = (percent: number) => Math.round(percent * 1_000);

const percentSchema = z
  .number()
  .min(0.001)
  .max(100)
  .refine((v) => Math.abs(v * 1_000 - toRate(v)) < 1e-6, '小数第3位までで指定してください');

/** データベースに入らない文字を断る。NUL と、片割れの文字。 */
const storable = (text: string) => !/[\0\p{Cs}]/u.test(text);
const STORABLE = '使えない文字が入っています';
const dataKeySchema = z
  .string()
  .min(1)
  .max(64)
  .refine((key) => key !== '__proto__', 'この名前は使えません')
  .refine(storable, STORABLE);
const dataNameSchema = dataKeySchema.regex(DATA_NAME, DATA_NAME_RULE);
/** 値の形が違うときも、直し方が伝わる文にする。 */
const DATA_VALUE_RULE =
  '性能の値には、数値、文字、true、false、null と、それを並べたものだけを使ってください。入れ子は4段までです';
const scalarSchema = z.union(
  [
    // -0 は、残すと 0 になる。同じ内容なのに変わったと見えないよう、先にそろえる。
    z.number().transform((value) => value + 0),
    z.string().refine(storable, STORABLE),
    z.boolean(),
    z.null(),
  ],
  DATA_VALUE_RULE,
);
/** 入れ子は、この深さまで。深い入れ子で、読むだけで止まることがないようにする。 */
const nested = (depth: number): z.ZodType<ItemDataValue> =>
  depth === 0
    ? scalarSchema
    : z.union(
        [scalarSchema, z.array(nested(depth - 1)), z.record(dataKeySchema, nested(depth - 1))],
        DATA_VALUE_RULE,
      );
/** 攻撃力などの性能。{ "attack": 30 } のように、ゲームが使う名前で書く。大きさは、登録するときに確かめる。 */
export const itemDataSchema = z.record(dataNameSchema, nested(4));

export const itemInputSchema = z.strictObject({
  name: titleSchema,
  /** 買った人のゲームに渡す性能。省くと前のまま残り、null か {} で消える。 */
  data: itemDataSchema.nullable().optional(),
  /** true なら使うと減る。false(既定)なら持っているかどうかだけを見る。 */
  consumable: z.boolean().default(false),
});

/** 買うと決まったアイテムが付く商品。 */
const grantProductSchema = z.strictObject({
  name: titleSchema,
  price: priceSchema,
  /** 省くと、商品と同じ ID のアイテムが1つ付く。 */
  grants: z
    .record(keySchema, countSchema)
    .refine((v) => Object.keys(v).length > 0, 'アイテムを1つ以上指定してください')
    .optional(),
});

/** 買うと抽選でアイテムが付く商品。 */
const gachaProductSchema = z.strictObject({
  name: titleSchema,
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

/** ゲームを公開している場所。ページの URL をそのまま渡してよく、オリジンの部分だけを使う。 */
const siteUrlSchema = z
  .url({ protocol: /^https?$/ })
  .max(2_000)
  // 公開したページの住所に、ユーザー名やパスワードは要らない。
  .refine((url) => {
    if (!URL.canParse(url)) return true;
    const { username, password } = new URL(url);
    return username + password === '';
  }, 'ユーザー名やパスワードの入っていない URL にしてください');

export const registerDeveloperInputSchema = z.strictObject({ name: nameSchema });

/** 商品を1つだけ登録するか、書き換える。items は、ガチャの中身などの名前。 */
export const saveProductInputSchema = z.strictObject({
  items: z.record(keySchema, itemInputSchema).default({}),
  product: productInputSchema,
});
export type SaveProductInput = z.input<typeof saveProductInputSchema>;

export const createGameInputSchema = z.strictObject({
  name: titleSchema,
  url: siteUrlSchema.optional(),
});
export type CreateGameInput = z.infer<typeof createGameInputSchema>;

export const gameSitesInputSchema = z.strictObject({
  /** SDK を読み込む行を入れたページの URL。ここに無いサイトからの呼び出しは断る。 */
  sites: z.array(siteUrlSchema).max(20),
  /** 一覧に載せるときのゲームのページ。載せないなら null。sites にも自動で入る。 */
  listingUrl: siteUrlSchema.nullable().default(null),
});
export type GameSitesInput = z.input<typeof gameSitesInputSchema>;

export interface GameView {
  id: string;
  name: string;
  status: 'active' | 'suspended';
  /** 課金の画面を開いてよいサイト。verified が false のあいだは、まだ使えない。 */
  sites: { origin: string; url: string; verified: boolean }[];
  listingUrl: string | null;
}

/** 秘密鍵の一覧。鍵そのものは、作ったときにだけ返す。 */
export interface SecretKeyView {
  id: string;
  /** 最後の4文字。 */
  hint: string;
  createdAt: string;
  /** ブラウザから送られてきた時刻。null でなければ、止めて作り直してもらう。 */
  exposedAt: string | null;
  revokedAt: string | null;
}

export const startSellingInputSchema = z.strictObject({
  /** 振込先の口座がある国。 */
  country: z.string().regex(/^[A-Z]{2}$/, '国は2文字の記号で指定してください'),
});

/** 本物のお金で売るための準備。 */
export interface SellerView {
  /** none はまだ始めていない。ready になると、公開したサイトで本物のお金で売れる。 */
  status: 'none' | 'incomplete' | 'ready' | 'restricted';
  /** 1か月に売れる上限(円)。運営が外すと null になる。 */
  monthlySalesLimit: number | null;
  /** 最低入金額に届いた振込が問題なく終わると、上限が自動で1段上がる。 */
  limitRises: boolean;
  /** 本人が販売をやめている。いつでも、もう一度始められる。 */
  closed: boolean;
}

export const closingInputSchema = z.strictObject({ closed: z.boolean() });

/**
 * 販売が止まったわけ。reports はカード会社からの申し立てや警告が続いて自動で、operator は運営が止めた。
 * unsafe_site は、登録したページが危険なサイトの一覧に載って自動で止まった。
 */
export type SalesStopCause = 'reports' | 'operator' | 'unsafe_site';

/** 今月の売れ方。月は日本の時刻で分ける。テスト購入は入らない。 */
export interface SalesView {
  /** 売れた額と、そのうち受け取る分(円)。 */
  total: number;
  share: number;
  /** 上限まであといくら売れるか。上限がなければ null。 */
  remaining: number | null;
  /** まだ振込に入っていない受け取り分。先月より前の分も入る。 */
  unpaid: number;
  /** unpaid のうち、運営が確かめるまで振り込まない分。 */
  held: number;
  /** 最低入金額。受け取る分がこの額になると振り込む。 */
  minimumPayout: number;
  /** 売れた額のうち、サービスの取り分(%)。 */
  servicePercent: number;
  /** unpaid から引いてある、動かなかった品を返金したときの決済の手数料(円)と、その率(%)。 */
  refundFees: number;
  refundFeePercent: number;
  /** 最低入金額に届かないまま販売をやめるとき。cost は振込の実費、amount と date はいまやめると振り込まれる額(円)と、その予定日(YYYY-MM-DD)。 */
  closing: { cost: { fixed: number; percent: number }; amount: number; date: string };
  products: { gameName: string; name: string; count: number; total: number }[];
}

/**
 * 品が本当に動くかを確かめた結果。
 * untested は開発者のテスト購入待ち、no_site は確かめたサイトがない、hint は確かめ方を書いてもらう番、review は運営が見ている。
 */
export type ProductCheckState =
  'untested' | 'no_site' | 'waiting' | 'passed' | 'broken' | 'hint' | 'review';

export interface ProductCheckView {
  state: ProductCheckState;
  /** 動かない理由。 */
  reason: string | null;
  /** ガチャで出てこなかった品の名前か、売れないと読んだ文。どれとも言えないときは null。 */
  item: string | null;
  /** 運営が止めたときに書いた、直すところ。 */
  advice: string | null;
  /** 自動の確認ではなく、運営が決めた。 */
  byPerson: boolean;
  /** 売っているが、返金したあとも使えるかもしれない。 */
  mayKeep: boolean;
  /** 守ったのに、守る前のまま公開されているファイルの場所。 */
  exposed: string[];
  /** いまの鍵で開かない、守ったファイルの場所。 */
  unopened: string[];
  /** 鍵を作り直したあと、まだいまの鍵で開けないファイルの場所。 */
  oldFiles: string[];
  /** すぐに確かめられなかったか、自動では確かめられなかったわけ。 */
  note:
    | 'tomorrow'
    | 'page_unreachable'
    | 'same_content'
    | 'too_large'
    | 'unseen_parts'
    | 'old_files'
    | 'file_unopened'
    | null;
  /** 前に合格して、売れるようになっていた。 */
  hasPassed: boolean;
  /** 運営も見ている。 */
  inReview: boolean;
  /** いま、確かめる順番を待っているか、確かめている。 */
  pending: boolean;
  /** 確かめ始める時刻の目安。過ぎていれば、ほかのゲームの順番を待っている。もう始めたか、頼んでいなければ null。 */
  startsAt: string | null;
  /** 売っている間に運営がもう一度見ていて、この時刻までに終わらないと、いったん止まる。 */
  until: string | null;
  /** until が付いたわけ。reported は買った人からの知らせ、changed は中身が変わって自動では確かめきれないこと。 */
  untilCause: 'reported' | 'changed' | null;
  checkedAt: string | null;
}

/** 管理画面に出す商品。active が false なら、販売を止めている。check は、動きを確かめない設定なら null。 */
export type OwnProductView = ProductView & {
  active: boolean;
  check: ProductCheckView | null;
};

/** 管理画面に出す品。商品から外した品も、買った人が持っているので残る。 */
export interface OwnItemView {
  id: string;
  name: string;
  /** 登録した性能。買う前の人には見せない。 */
  data: ItemData | null;
}

export interface OwnCatalogView {
  products: OwnProductView[];
  items: OwnItemView[];
}

const oneLine = z
  .string()
  .trim()
  .max(200)
  .transform((text) => text.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim());
export const reportInputSchema = z.strictObject({
  symptom: z.enum(REPORT_SYMPTOMS),
  comment: oneLine.default(''),
});
export type ReportInput = z.output<typeof reportInputSchema>;

export const flagInputSchema = z
  .strictObject({
    reason: z.enum(FLAG_REASONS),
    comment: oneLine.default(''),
    /** 開いていた品。分からなければ省く。 */
    product: z.string().max(100).optional(),
  })
  .refine(({ reason, comment }) => reason !== 'other' || comment !== '', {
    ...{ path: ['comment'], message: '「そのほか」を選んだときは、内容を入力してください' },
  });
export type FlagInput = z.output<typeof flagInputSchema>;

/** 通報への、運営の答え。 */
export const FLAG_ANSWERS = ['stop', 'fine'] as const;
export type FlagAnswer = (typeof FLAG_ANSWERS)[number];

/** 「使えない」への、運営の答え。broken は動かない、courtesy はこの人だけ使えないので返す、works は動いている。 */
export const REPORT_ANSWERS = ['broken', 'courtesy', 'works'] as const;
export type ReportAnswer = (typeof REPORT_ANSWERS)[number];

/** 効き目の確かめ方。開発者が1行で書く。 */
export const checkHintInputSchema = z.strictObject({
  hint: z.string().trim().min(1, '確認方法を入力してください').max(200),
});

/** 振込1回ぶん。 */
export interface PayoutView {
  id: string;
  /** 売上と、そのうち振り込む額(円)。 */
  gross: number;
  amount: number;
  /** 販売をやめた人の最後の振込から引いた、振込の実費(円)。 */
  fee: number;
  /** 動かなかった品を返金した分の、戻らない決済の手数料として引いた額(円)。 */
  refundFees: number;
  currency: 'JPY';
  /** draft は運営の確認待ち、approved は振込の途中。 */
  status: 'draft' | 'approved' | 'paid' | 'failed';
  createdAt: string;
  paidAt: string | null;
}

export interface StartSellingView extends SellerView {
  /** 続けて入れてもらうもの。none なら、もう無い。 */
  action: BankForm;
  /** 口座の欄も開いたか。もう口座が入っていれば、書類などの欄だけになる。 */
  collectsBank: boolean;
  /** まだ1回も口座が入っていないか。 */
  isFirstBank: boolean;
}

/** 振込の会社の入力欄。none なら、入れるものはない。 */
export type BankForm =
  | {
      type: 'stripe';
      publishableKey: string;
      clientSecret: string;
      component: 'account-onboarding' | 'account-management';
    }
  | { type: 'none' };

/** 振込先の口座。 */
export interface BankView {
  registered: boolean;
  /** 替える手続き。requested は運営の確認待ち、allowed は替えてよい、reopened は入れ直してほしい、held は替わった口座を運営が確かめている。どれも、振込は止まっている。 */
  change: 'requested' | 'allowed' | 'held' | 'reopened' | null;
  /** 登録したパスキーの数。 */
  passkeys: number;
}

export const bankHolderInputSchema = z.strictObject({ holder: z.string().trim().min(1).max(100) });

export const BANK_CHANGE_ANSWERS = ['allow', 'deny', 'release', 'reopen'] as const;
export type BankChangeAnswer = (typeof BANK_CHANGE_ANSWERS)[number];

/** 振込を保留にしたわけ。短い間に集中して売れた、1人が続けて買った、販売を止めたゲームの売上。 */
export const HOLD_REASONS = ['many_sales', 'one_member', 'stopped'] as const;
export type HoldReason = (typeof HOLD_REASONS)[number];
/** 保留の決め方。release は振り込んでよい、refund は買った人に返す。 */
export const HOLD_ANSWERS = ['release', 'refund'] as const;
export type HoldAnswer = (typeof HOLD_ANSWERS)[number];

/** 運営の操作には、必ず理由を書く。 */
export const reasonInputSchema = z.object({
  reason: z.string().trim().min(1, '理由を入力してください').max(500),
});
export const holdAnswerInputSchema = reasonInputSchema.extend({
  answer: z.enum(HOLD_ANSWERS),
  /** 画面で見せた分の、いちばん新しい時刻。 */
  until: z.iso.datetime(),
  /** 画面で見せた、販売を止めた時刻。止めていなければ null。 */
  stoppedAt: z.iso.datetime().nullable(),
});
/**
 * 運営が承認する、振込1回ぶんの中身。この文にパスキーで署名してもらい、振込のプログラムが送る前に確かめる。
 * どこへいくら送るかを決める値は、すべてここに入れる。承認の画面に出すのも、この中身。
 */
export const payoutStatementSchema = z.strictObject({
  payoutId: z.uuid(),
  /** 何回目の依頼か。失敗してやり直すときは、もう一度承認してもらう。 */
  attempt: z.int().positive(),
  developerId: z.uuid(),
  amount: z.int().positive(),
  /** この開発者へ前に送った額と、今回の注文の数。いつもと違う振込に気付けるようにする。 */
  previous: z.int().nonnegative(),
  orders: z.int().nonnegative(),
  /** 返金のあとで、開発者に戻した分と、その注文の数。 */
  restored: z.int().nonnegative(),
  restoredOrders: z.int().nonnegative(),
  /** 額を決めたあとの返金で、足りなくなった分。 */
  shortage: z.int().nonnegative(),
  /** 会社の側の、開発者の番号と、口座の番号。名義と下4桁は、人が見比べるため。 */
  // 承認の画面に、口座ではない文を出されないようにする。
  account: z.string().regex(/^[\w-]{1,100}$/),
  bankId: z.string().regex(/^[\w-]{1,100}$/),
  holder: z.string().regex(/^\P{C}{0,200}$/u),
  last4: z.string().regex(/^\w{0,4}$/),
});
export type PayoutStatement = z.infer<typeof payoutStatementSchema>;

/** 署名する文。項目の順番を決めておき、同じ中身なら、いつも同じ文にする。 */
export const writeStatement = (statement: PayoutStatement): string =>
  JSON.stringify(payoutStatementSchema.parse(statement));

/** 形が違うか、同じ中身の別の書き方なら null。 */
export function readStatement(text: string): PayoutStatement | null {
  try {
    const found = payoutStatementSchema.safeParse(JSON.parse(text));
    return found.success && writeStatement(found.data) === text ? found.data : null;
  } catch {
    return null;
  }
}

/** 上限を超えて待っている返金を、まとめて承認するときの一覧。1回に承認できる数にも限りを付ける。 */
export const REFUNDS_PER_APPROVAL = 100;
export const refundListSchema = z
  .array(
    z.strictObject({
      order: z.uuid(),
      amount: z.int().positive(),
      /** その前に、もう返してある額。一部を返すたびに変わるので、1つの署名で返せるのは1回だけになる。 */
      refunded: z.int().nonnegative(),
      /** 返すと増える、サービスの損。まだ振り込んでいない売上なら0。 */
      loss: z.int().nonnegative(),
    }),
  )
  .min(1)
  .max(REFUNDS_PER_APPROVAL);
export type RefundList = z.infer<typeof refundListSchema>;

/** 一覧のうち、署名する文に入れるハッシュ値のもと。どの注文に、いくら返してある所から、いくら返し、損がいくら増えるか。 */
export const refundListText = (list: RefundList): string =>
  JSON.stringify(list.map(({ order, refunded, amount, loss }) => [order, refunded, amount, loss]));

const refundStatementSchema = z.strictObject({
  kind: z.literal('refunds'),
  count: z.int().positive(),
  /** 返す額の合計と、それで増える損の合計。 */
  total: z.int().positive(),
  loss: z.int().nonnegative(),
  /** refundListText の SHA-256。 */
  list: z.string().regex(/^[0-9a-f]{64}$/),
});

/** 返金の一覧の承認で、署名する文。 */
export function writeRefundStatement(list: RefundList, hash: string): string {
  const sum = (key: 'amount' | 'loss') => list.reduce((total, one) => total + one[key], 0);
  const [total, loss] = [sum('amount'), sum('loss')];
  return JSON.stringify(
    refundStatementSchema.parse({ kind: 'refunds', count: list.length, total, loss, list: hash }),
  );
}

const signedPart = z
  .string()
  .max(2_000)
  .regex(/^[\w-]+$/);
/** 承認の画面から受け取る、文と署名。端末が返したものは、どれも base64url。 */
export const signedStatementSchema = z.strictObject({
  statement: z.string().max(2_000),
  passkeyId: signedPart,
  clientData: signedPart,
  authenticatorData: signedPart,
  signature: signedPart,
});
export type SignedStatement = z.infer<typeof signedStatementSchema>;

/** 返金の一覧と、その文への署名。 */
export const signedRefundsSchema = signedStatementSchema.extend({ list: refundListSchema });
export type SignedRefunds = z.infer<typeof signedRefundsSchema>;
export const approveRefundsInputSchema = reasonInputSchema.extend({ signed: signedRefundsSchema });

/** 振込の承認。先に文を受け取り、承認の画面で署名してから送り返す。 */
export const payoutStatementInputSchema = z.strictObject({
  /** 画面で見せた、口座が替わった時刻。 */
  bankChangedAt: z.iso.datetime().nullable(),
});
export const approvePayoutInputSchema = reasonInputSchema.extend({
  ...payoutStatementInputSchema.shape,
  signed: signedStatementSchema,
});
export const bankAnswerInputSchema = reasonInputSchema.extend({
  answer: z.enum(BANK_CHANGE_ANSWERS),
  /** 画面で見せた時刻。そのあとで変わっていれば、断る。 */
  at: z.iso.datetime(),
});
export const switchInputSchema = reasonInputSchema.extend({ on: z.boolean() });

/** 品を止めるわけと、開発者に伝える直すところ。止めるときだけ使う。 */
const stopShape = {
  because: z.enum(STOP_REASONS).default('operator'),
  advice: oneLine.default(''),
};
const isExplained = ({ because, advice }: { because: StopReason; advice: string }) =>
  because !== 'operator' || advice !== '';
const unexplained = {
  path: ['advice'],
  message: '「そのほか」で止めるときは、開発者に伝える「修正する点」を入力してください',
};

/** 「使えない」を、1つの品について一度に見せて片付ける数。 */
export const MAX_SEEN_REPORTS = 200;
export const reportAnswerInputSchema = reasonInputSchema
  .extend({
    answer: z.enum(REPORT_ANSWERS),
    /** 画面で見せた分の、注文の番号。 */
    seen: z.array(z.uuid()).min(1).max(MAX_SEEN_REPORTS),
    ...stopShape,
  })
  .refine((input) => input.answer !== 'broken' || isExplained(input), unexplained);
export const flagAnswerInputSchema = reasonInputSchema.extend({
  answer: z.enum(FLAG_ANSWERS),
  /** 画面で見せた通報の、いちばん新しい時刻。 */
  until: z.iso.datetime(),
});
export const checkDecisionInputSchema = switchInputSchema
  .extend({
    /** 止めたのが間違いだったので、返金した分の取り分も開発者に戻す。 */
    restore: z.boolean().default(false),
    /** 画面に出した内容の印。決めるまでに変わっていれば、断る。 */
    seen: z.string().max(100),
    ...stopShape,
  })
  .refine((input) => input.on || isExplained(input), unexplained);

export const otherRefundInputSchema = z.strictObject({ method: z.enum(REFUND_METHODS) });

export const salesLimitInputSchema = reasonInputSchema.extend({
  /** null なら外す。 */
  limit: z.int().min(0).max(100_000_000).nullable(),
});

/** 運営が、サービス全体で止められるもの。すべての購入、初めて買う人の購入、開発者の新しい登録。 */
export const STOP_TARGETS = ['purchases', 'newcomers', 'signups'] as const;
export const stopTargetSchema = z.enum(STOP_TARGETS);
export type StopTarget = z.infer<typeof stopTargetSchema>;
export interface ServiceStopView {
  target: StopTarget;
  /** 止めた時刻。動いていれば null。 */
  since: string | null;
}

/** 合計(円)と、その上限。 */
export interface AmountOfLimit {
  sum: number;
  max: number;
}
/** カード会社への申し立てで失うおそれのある額と、今月届いた申し立てと警告の件数。 */
export interface LossView {
  total: AmountOfLimit;
  /** 初めて買う人の分だけの合計と、そのうち今日の分。 */
  newcomers: AmountOfLimit;
  today: AmountOfLimit;
  reports: { count: number; stopNewcomersAfter: number; stopAllAfter: number };
}

/** 売る国の開け閉め。ガチャだけを開けることはできない。 */
export const saleCountryInputSchema = reasonInputSchema
  .extend({
    ...{ sells: z.boolean(), sellsGacha: z.boolean() },
    conditions: z.string().trim().max(500).default(''),
  })
  .refine((input) => input.sells || !input.sellsGacha, {
    ...{
      path: ['sellsGacha'],
      message: 'ガチャを販売する国では、商品も販売するようにしてください',
    },
  });
export type SaleCountryInput = Omit<z.infer<typeof saleCountryInputSchema>, 'reason'>;
export interface SaleCountryView extends SaleCountryInput {
  code: string;
  name: string;
  updatedAt: string;
}

/** 運営が決めるまで進まないもの。 */
export type TodoView = { id: string; at: string } & (
  | {
      /** dispute は申し立ての結果待ち、payment は自動で決められなかった支払い。 */
      kind: 'dispute' | 'payment';
      provider: string;
      reason: string;
      orderId: string | null;
      amount: number | null;
      /** 申し立ての結果がもう出ている。反論はできない。 */
      isDecided: boolean;
      /** 申し立てに反論できる期限。until は、まだ過ぎていないときだけ。 */
      respondBy: string | null;
      until: string | null;
    }
  /** 品は渡したが、返金が要りそうな注文。取り消したあとに払われた、もう持っている品に払われた、など。 */
  | { kind: 'order'; gameName: string; reason: string; amount: number }
  | { kind: 'sales_stopped'; gameName: string; reason: string }
  | {
      kind: 'payout';
      developerName: string;
      amount: number;
      state: 'draft' | 'failed' | 'stuck' | 'earlier';
      /** 先に送る振込。 */
      first: { id: string; amount: number; createdAt: string; isApproved: boolean }[];
    }
  /** 頼んだ返金の結果が、まだ届いていないか、返金の処理が動いていない。 */
  | {
      kind: 'refund';
      amount: number;
      state: 'overdue' | 'stalled' | 'dispute' | 'by_hand' | 'rest';
    }
  /** 上限を超えたので、運営の承認を待っている返金。 */
  | { kind: 'refund_approval'; count: number; amount: number }
  /** 自動では決められなかった品。selling は、いま売っているか。 */
  | {
      kind: 'check';
      gameName: string;
      name: string;
      cause: string;
      /** 自動で止めた理由。 */
      reason: string | null;
      /** 売れないと読んだ文。開発者が書いたもの。 */
      found: string | null;
      /** 使えるかを人が見る景品。多ければ先頭の3つだけ。 */
      prizes: string;
      /** ガチャの景品に、いまの中身で使えると自動で確かめていないものがあるか。 */
      hasUnseenPrize: boolean;
      /** 確認では読ませなかった、ゲームの使うサーバー。 */
      servers: string[];
      /** ここに出した内容の印。決めるときに、いっしょに送る。 */
      seen: string;
      selling: boolean;
      /** 見ないままこの時刻になると、販売が止まる。 */
      until: string | null;
      /** 品がないときには出ない文。ゲームのページに書かれたもの。 */
      evidence: { item: string; bought: string[]; reopened: string[] }[];
      siteUrl: string | null;
      /** この中身で動かないと決めて、返金した分。間違いなら、開発者に取り分を戻せる。 */
      refunded: { count: number; amount: number } | null;
    }
  /** 買った人からの「使えない」のうち、人が決めるもの。同じ品の分をまとめる。verdict は、届いたあとで見直した結果。 */
  | {
      kind: 'report';
      gameName: string;
      name: string;
      people: number;
      amount: number;
      selling: boolean;
      /** 売っていないときの、止めたわけ。 */
      reason: string | null;
      siteUrl: string | null;
      verdict: 'works' | 'broken' | null;
      /** 自動で決めなかったわけ。 */
      causes: string[];
      /** 起きたことごとの人数。 */
      symptoms: { symptom: ReportSymptom; people: number }[];
      /** 書かれた一言。新しい順。 */
      notes: { symptom: ReportSymptom; comment: string }[];
      /** 多すぎるので、出していない一言の数。 */
      hidden: number;
      /** ここに入れた分の、注文の番号。片付けるのは、この分だけ。 */
      seen: string[];
      /** 多すぎるので、片付けたあとに出す数。 */
      later: number;
    }
  /** 振込先の口座を替える申し込みか、手続きにない口座に替わった知らせ。 */
  | {
      kind: 'bank';
      developerName: string;
      state: 'requested' | 'held' | 'reopened';
      /** 本人確認で確かめた名前、申し込みに書かれた名義、いまの口座の名義と、本人に確かめるための銀行名と下4桁。分からなければ null。 */
      verified: string | null;
      asked: string | null;
      holder: string | null;
      account: string | null;
      /** 退会した人。口座は、もう入れ直してもらえない。 */
      hasLeft: boolean;
    }
  /** 振込を保留にした売上。ゲームごとにまとめる。 */
  | {
      kind: 'hold';
      gameName: string;
      reasons: { reason: HoldReason; count: number }[];
      people: number;
      amount: number;
      /** ここに入れた分の、保留にしたいちばん新しい時刻。決めるのは、この時刻までの分だけ。 */
      seenUntil: string;
      /** 販売を止めた時刻。決めるときに送り返す。 */
      stoppedAt: string | null;
    }
  /** ゲームや品の通報。ゲームごとにまとめる。 */
  | {
      kind: 'flag';
      gameName: string;
      people: number;
      selling: boolean;
      siteUrl: string | null;
      /** わけごとの人数。 */
      reasons: { reason: FlagReason; people: number }[];
      /** 選んだわけと、書いた一言。新しい順。memberId は、運営だけに見せる。 */
      notes: { reason: FlagReason; comment: string; product: string | null; memberId: string }[];
      /** この一覧に入っている、いちばん新しい通報の時刻。片付けるときに送り返す。 */
      seenUntil: string;
    }
  /** 運営のアドレスに、何度試しても送れていない知らせ。 */
  | { kind: 'alerts'; count: number }
  /** 返金と振込のプログラムが、毎日動くはずなのに動いていない。at は、最後に確かめた時刻。 */
  | { kind: 'late_run' }
  /** 何度か試しても送れなかったメール。 */
  | { kind: 'mail'; letter: string; memberId: string; canRetry: boolean }
);

/**
 * available はまだ頼んでいない、requested は次の回に決済会社へ頼む、next_day は今日の上限に届いたので次の日、
 * signature は運営の承認が要る、by_hand は損の上限を超えるので決済会社の画面で返す、dispute は申し立ての途中なので頼まない、
 * rest は申し立てで一部が戻ったので残りを決済会社の画面で返す、sent は決済会社の結果を待っている、
 * overdue は結果が遅れていて、もう一度頼める、stalled は2日たっても、まだ頼めていない。
 */
export type RefundState =
  | ('available' | 'requested' | 'next_day' | 'signature' | 'by_hand' | 'dispute' | 'rest')
  | ('sent' | 'overdue' | 'stalled');

/** 上限のために、次の日か、運営の承認を待っている返金。 */
export interface WaitingRefundView {
  order: string;
  amount: number;
  /** その前に、もう返してある額。 */
  refunded: number;
  /** 返すと増える、サービスの損。 */
  loss: number;
  gameName: string;
  name: string;
  requestedAt: string;
}

export interface OperatorOrderView {
  id: string;
  name: string;
  gameName: string;
  amount: number;
  currency: 'JPY';
  /** checking は、カードの枠を押さえて品を渡し、引き落とすかどうかを決める前。 */
  status: OrderStatus | 'checking';
  isTest: boolean;
  /** 返金の進み具合。支払い済みの注文でなければ null。 */
  refund: RefundState | null;
  /** 決済会社に頼んでも返せなかったので、ほかの方法で返したと記録できる。 */
  canRefundOtherwise: boolean;
  /** ほかの方法で返したときの、返し方。 */
  refundMethod: RefundMethod | null;
  /** 支払いの一部だけが買った人に戻ったときの、その額。 */
  returnedAmount: number | null;
  /** 品が動かないとして返金し、開発者の取り分から引いてある。間違いなら戻せる。 */
  canRestore: boolean;
  memberId: string;
  paymentId: string | null;
  /** 接続元の国と、カードを発行した国。 */
  country: string | null;
  cardCountry: string | null;
  refused: RefusedReason | null;
  /** 申し立てでカードが止まっているとき、そのもとになった注文。別の会員の注文のこともある。 */
  cardStoppedBy: string | null;
  createdAt: string;
}

export interface OperatorGameView {
  id: string;
  name: string;
  status: 'active' | 'suspended';
  developerId: string;
  developerName: string;
  seller: SellerView['status'];
  monthlySalesLimit: number | null;
  /** 同じ口座を登録した、ほかの開発者の名前。上限が外れていない人の売上は、合わせて数えている。 */
  sameBank: string[];
  /** 開発者が自分で販売をやめている。 */
  closed: boolean;
  /** 販売を止めていなければ null。 */
  salesStoppedReason: string | null;
}

export interface OperatorMemberView {
  id: string;
  /** 一部を隠してある。 */
  email: string | null;
  status: 'active' | 'suspended';
  purchasesBlocked: boolean;
  deleted: boolean;
  /** この会員が開発者なら、いま売っているゲーム。会員を停止しても、販売は止まらない。 */
  sellingGames: { id: string; name: string }[];
  createdAt: string;
}

/**
 * wait は知らせてから1日待っている、refund は会社の返金がまだ台帳にない、amount は額の計算が合わない、
 * returning は断られた前の分を戻している、earlier は先に送る振込が済んでいない、limit は30日の損の上限に届いた。残りは、もう一度承認が要る。
 */
export type PayoutNote =
  | ('wait' | 'refund' | 'amount' | 'returning' | 'earlier' | 'limit' | 'too_big')
  | ('approval' | 'differs' | 'bank' | 'shortage');

export interface OperatorPayoutView extends PayoutView {
  developerName: string;
  account: SellerView['status'];
  /** 販売を止めているゲームの売上が入っている。 */
  hasStopped: boolean;
  /** changed は、前の振込のあとで口座が替わった。held は、本人の口座か確かめるまで送れない。 */
  bank: 'changed' | 'held' | null;
  /** 口座が替わった時刻。送るときに付けて返すと、見せたあとで替わっていれば断る。 */
  bankChangedAt: string | null;
  /** まだ送っていないか、送れなかったわけ。 */
  note: PayoutNote | null;
}

/** 振込のプログラムが、最後に確かめたときの結果。まだ1回も動いていなければ null。 */
export interface PayoutRunView {
  checkedAt: string;
  /** 記録が合わず、すべての振込を止めている。 */
  isStopped: boolean;
}

/** 商品を1回動かして確かめた記録。運営だけが見る。 */
export interface CheckRunView {
  id: string;
  kind: 'review' | 'files' | 'reports' | 'rest' | 'sample';
  at: string;
  /** null なら、途中で落ちて終わっていない。 */
  result: 'works' | 'broken' | 'unsure' | null;
  /** 見本のゲームも動かず、こちらの故障だった。 */
  isOurs: boolean;
  reason: string | null;
  /** 写真をどうしたか。expired は、残す日数が過ぎて消えた。 */
  pictures:
    ('kept' | 'waiting' | 'not_needed' | 'not_taken' | 'failed' | 'over_limit' | 'expired') | null;
  /** 取れなかったファイル。 */
  lost: string[];
  /** した操作。 */
  steps: string | null;
  /** 品ごとに見えたこと。lines は変わった文の数、area は変わった絵の広さ(0〜1)。 */
  seen: {
    id: string;
    name: string;
    called: boolean;
    missed: number;
    errors: string[];
    bought: { lines: number; area: number };
    reopened: { lines: number; area: number };
  }[];
  shots: CheckShotView[];
}

export interface CheckShotView {
  id: string;
  /** ガチャなら、出した景品の ID。買う前の画面では null。 */
  item: string | null;
  scene: 'before' | 'bought' | 'reopened' | 'returned';
  step: number;
  isMissed: boolean;
}

export interface ProductRunsView {
  name: string;
  gameName: string;
  runs: CheckRunView[];
}

export interface OperatorLogView {
  id: string;
  /** 誰がしたか。name は運営か開発者の名前、鍵なら最後の4文字。 */
  by: { kind: 'operator' | 'developer' | 'key' | 'system'; name: string | null };
  action: string;
  gameName: string | null;
  developerName: string | null;
  target: string | null;
  detail: Record<string, unknown>;
  createdAt: string;
}

/** 開発者の管理画面を開いた人。 */
export interface DeveloperView {
  name: string;
  /** 1回の支払いの最低額(円)。 */
  minimumAmount: number;
  seller: SellerView;
  /** canAddPasskey は、このブラウザからいまパスキーを足せるか。 */
  bank: BankView & { canAddPasskey: boolean };
  /** 運営への問い合わせ先。 */
  contact: string;
}

/** 開発者の管理画面に出す、自分のゲーム。 */
export interface OwnedGameView extends GameView {
  /** 最後にテスト購入が通った時刻。null なら、まだ組み込みを確かめられていない。 */
  testedAt: string | null;
  /** 売っている商品すべてに、「この内容で売る」を押してある。テスト購入をしていなくても、組み込みは済んでいる。 */
  isConfirmed: boolean;
  /** 運営が販売を止めているわけ。止まっていなければ null。 */
  salesStopped: SalesStopCause | null;
  /** ほかの開発者のゲームと同じ住所。隣のゲームから、保存した持ち物などを読まれる。 */
  shared: string[];
}

export interface NotForSale {
  reason: Words;
  /** 作った人なら、ログインするとテスト購入ができる。 */
  ownerCanTest: boolean;
}

/** ゲームの名前だけ。だれが聞いても同じ。 */
export interface GameNameView {
  name: string;
}

/** 購入画面に出す、ゲームの情報。 */
export interface ScreenGameView {
  id: string;
  name: string;
  /** お金の動かないテスト購入になるサイトから開かれた。 */
  isTest: boolean;
  /** テスト購入では、守ったファイルが開かない。鍵を渡すのは、ゲームの開発者だけ。 */
  keepsLocked: boolean;
  /** いま買えない理由。買えるなら null。買ったものを戻すことは、いつでもできる。 */
  notForSale: NotForSale | null;
}

/** 購入画面の開き方。page なら、小窓を使わずにページごと移動する。 */
export type CheckoutMode = 'popup' | 'page';

export interface GameSitesResult extends GameView {
  /** ほかの開発者のゲームと同じ住所。 */
  shared: string[];
  /** 本人のサイトと確かめられなかった理由と、直し方。 */
  problems: { origin: string; message: string }[];
}
export const updateMeInputSchema = z.strictObject({
  /** YYYY-MM-DD。一度入れると、本人は変えられない。 */
  birthDate: z.iso.date(),
});
export type UpdateMeInput = z.infer<typeof updateMeInputSchema>;

/** ゲームのページのオリジン。ブラウザが知らせた値を、購入画面がそのまま渡す。 */
const originSchema = z.string().max(2_000);

export const createOrderInputSchema = z.strictObject({
  gameId: z.uuid(),
  origin: originSchema,
  product: keySchema,
  /** ガチャで引く回数。商品の prices にある回数だけを選べる。 */
  draws: z.int().optional(),
  /** 保存したカードではなく、別のカードで払う。 */
  otherCard: z.boolean().optional(),
  /** 数なら、その額の枠を新しく押さえ、残りで続けて買えるようにする。open なら、もう開いている枠の残りで買う。省くと、品の額だけを押さえる。 */
  hold: z.union([z.literal('open'), z.int().positive()]).optional(),
});
export type CreateOrderInput = z.infer<typeof createOrderInputSchema>;
export const consumeInputSchema = z.strictObject({ count: countSchema.default(1) });
/** 32バイトなら43文字、64バイトなら86文字。 */
const base64url = (bytes: number) =>
  z.string().regex(new RegExp(`^[\\w-]{${Math.ceil((bytes * 4) / 3)}}$`));
/** 端末で作った鍵の、公開してよい半分。 */
export const deviceKeySchema = z.strictObject({
  kty: z.literal('EC'),
  crv: z.literal('P-256'),
  x: base64url(32),
  y: base64url(32),
});
export type DeviceKey = z.infer<typeof deviceKeySchema>;
export const connectInputSchema = z.strictObject({
  gameId: z.uuid(),
  origin: originSchema,
  /** ゲームの端末の鍵。付けると、返すトークンで購入の証明を受け取れる。 */
  key: deviceKeySchema.optional(),
});
/** ファイルを守る品の ID。 */
export const itemKeysInputSchema = z.strictObject({
  items: z.array(keySchema).min(1).max(1_000),
});
export const createProofInputSchema = z.strictObject({
  key: deviceKeySchema,
  /** 品の鍵を入れた箱の、宛て先。端末で作った、箱を開けるための鍵の、公開してよい半分。 */
  boxKey: deviceKeySchema,
  /** holderMessage(トークン, boxKey) への、端末の鍵の署名。証明を延ばすときは、トークンの代わりに証明。 */
  signature: base64url(64),
});
export type CreateProofInput = z.infer<typeof createProofInputSchema>;

export const renewProofInputSchema = createProofInputSchema.extend({
  /** 品を1,000種類持っていても収まる長さ。 */
  proof: z.string().max(900_000),
});
export type RenewProofInput = z.infer<typeof renewProofInputSchema>;
export const idempotencyKeySchema = z.string().min(8).max(200);

export interface ItemLabel {
  id: string;
  name: string;
}

export interface PriceView {
  price: number;
  /** 決済会社の最低額に届いているか。登録したあとで最低額が上がると、false になる。 */
  payable: boolean;
}

export interface GrantProductView extends PriceView {
  id: string;
  name: string;
  currency: 'JPY';
  kind: 'grant';
  grants: (ItemLabel & { count: number })[];
}

export interface GachaProductView {
  id: string;
  name: string;
  currency: 'JPY';
  kind: 'gacha';
  options: (PriceView & { draws: number })[];
  /** 提供割合(%)。抽選に使う表から作るので、表示と抽選はずれない。 */
  odds: (ItemLabel & { percent: number })[];
}

export type ProductView = GrantProductView | GachaProductView;

export type ItemDataValue =
  string | number | boolean | null | ItemDataValue[] | { [name: string]: ItemDataValue };
export type ItemData = Record<string, ItemDataValue>;

/**
 * 性能のファイルの中身。ゲームごとに1つで、だれにでも配る。証明と同じ鍵で署名する。
 * 品ごとに、その品を買った人だけが開ける形(RFC 8188)にしてある。
 */
export interface ItemDataClaims {
  /** ゲーム。 */
  aud: string;
  /** 性能を変えるたびに増える番号。 */
  version: number;
  /** 品の ID ごとの中身。base64url。 */
  items: Record<string, string>;
}

/** いま配っている、性能のファイルの番号。 */
export interface ItemDataVersionView {
  version: number;
}

export interface OwnedItem extends ItemLabel {
  consumable: boolean;
  count: number;
}

/** disputed は、カード会社への申し立てが届き、結果が出るまで品を止めている状態。 */
export type OrderStatus = 'created' | 'paid' | 'disputed' | 'refunded' | 'canceled';

/**
 * カードの枠を押さえたあとで、引き落とさずにやめたわけ。
 * card_country は売っていない国のカード、card_unknown は発行国か番号の分からないカード、card_limit はカードごとの月の上限、
 * card_stopped は申し立てを受けて止めたカード、card_later は止めたカードを見分けられず、どのカードも断っていたこと、
 * sales_full はサービス全体で新しい購入を受けていなかったこと、expired は引き落とす前に期限が切れたこと。
 * 残りは、品を渡したあとでやめたわけ。unusable は品が使えなかった、warned は不正利用の警告か申し立て、left は退会、by_operator は運営の判断。
 */
export type RefusedReason =
  | 'paid_after_cancel'
  | 'already_owned'
  | 'paid_after_stop'
  | 'over_limit'
  | 'card_country'
  | 'card_unknown'
  | 'card_limit'
  | 'card_stopped'
  | 'card_later'
  | 'saved_card'
  | 'sales_full'
  | 'expired'
  | ('unusable' | 'warned' | 'left' | 'by_operator');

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
  /** 引き落とさずにやめたわけ。買った本人にだけ見せ、ゲームと開発者には null にする。 */
  refused: RefusedReason | null;
  /** 手元で試した購入。お金は動いていない。 */
  isTest: boolean;
  createdAt: string;
  /** この注文で付いたアイテム。ガチャは引いた順。支払いが済むまでは空。 */
  received: (ItemLabel & { count: number })[];
}

/** ログインの部品と同じ決まりで見る。違うと、送る回数を正しく数えられない。 */
export const isEmail = (value: string): boolean => z.email().safeParse(value).success;

/** 本人だけに見せる、会員の情報。 */
export interface MeView {
  email: string | null;
  birthDate: string | null;
  createdAt: string;
  /** 開発者として登録しているか。退会すると、販売も止まる。 */
  isDeveloper: boolean;
  /** つないだ SSO。isSettled なら、退会の前の確かめ直しに使える。 */
  linked: { id: string; provider: SignInProvider; since: string; isSettled: boolean }[];
}

export interface ConnectionView {
  /** urls は、本人のサイトと確かめた、ゲームのページ。運営が止めたゲームでは空。 */
  game: { id: string; name: string; urls: string[] };
  /** つないだ日時。連携を外したあとも持ち物が残っているゲームでは null。 */
  connectedAt: string | null;
  /** いま使える持ち物。試しに買ったものは入れない。 */
  items: { name: string; count: number }[];
}

/** 購入履歴。新しい順で、next を before に渡すと続きが返る。 */
export interface HistoryView {
  orders: HistoryItem[];
  next: string | null;
}

export interface HistoryItem {
  id: string;
  game: { id: string; name: string };
  /** 商品の名前。 */
  name: string;
  draws: number | null;
  amount: number;
  currency: 'JPY';
  status: OrderStatus;
  /** 引き落とさずにやめたわけ。 */
  refused: RefusedReason | null;
  /**
   * 「使えない」と知らせられるか。checking は確かめている間、answered は動いていたので使い方を返したあと(まだ使えなければ人に回せる)、
   * person は運営が見ている間、refunding は返金の途中、refund_late はその手続きに2日より長くかかっている間、closed は運営が動いていると決めたあと。
   */
  report:
    | ('available' | 'checking' | 'answered' | 'person' | 'closed')
    | ('refunding' | 'refund_late')
    | null;
  createdAt: string;
}

/** 同じ商品の、前の購入のうち、結果がまだゲームに届いていないもの。received が null なら、支払いを確かめている途中。 */
export interface UndeliveredOrder {
  id: string;
  draws: number | null;
  amount: number;
  currency: 'JPY';
  createdAt: string;
  received: { id: string; name: string; count: number }[] | null;
}

export interface SessionView {
  token: string;
  playerId: string;
  gameId: string;
  /** localhost で試しているとき。買ってもお金は動かず、公開したゲームの持ち物とは分かれる。 */
  isTest: boolean;
  expiresAt: string;
}

/** 買った人の端末に渡す、署名の付いた持ち物の一覧。遊ぶときは、端末の中だけで確かめる。 */
export interface ProofView {
  proof: string;
  /**
   * 持っている品の鍵を入れた箱。宛て先の端末だけが開けられる(JWE)。中身は ItemKeys。
   * 持ち物が変わらずに日付だけを新しくしたときは付けない。端末は、前の箱を使い続ける。
   */
  box?: string;
}

/** 箱の中身。守ったファイルを開く鍵を、品の ID ごとに入れる。 */
export interface ItemKeys {
  /** ゲーム。 */
  aud: string;
  /** そのゲームだけで使う、遊ぶ人の番号。 */
  sub: string;
  keys: Record<string, string>;
}
/** お試しの合い鍵で開くもの。だれでも読めるので、商品の一覧にあることだけを入れる。 */
export interface TrialView {
  game: string;
  /** 登録したサイト。ここでは、合い鍵が正しくてもお試しにしない。 */
  sites: string[];
  products: ProductView[];
  /** 使うと減る品の ID。持っていても、また買える。 */
  consumables: string[];
  /** 販売を止めた商品の ID。ページの売る内容にあっても、売り直さない。 */
  stopped: string[];
}

/** 確認の画面に出す商品。画面に出したものを、そのまま送り返してもらう。 */
export type SaleProduct = {
  id: string;
  name: string;
  /** 買うとどうなるか。前から登録してある商品には、ないことがある。 */
  effect: string | null;
  /** まだ登録していない。名前と値段は、画面で変えられる。 */
  isNew: boolean;
} & (
  | {
      kind: 'grant';
      price: number | null;
      /** 登録してある商品に付く品。新しい商品には、同じ ID の品が1つ付く。 */
      grants: (ItemLabel & { count: number })[];
    }
  | {
      kind: 'gacha';
      /** 新しいガチャの、1回の値段。登録してあるガチャは options に入れる。 */
      price: number | null;
      options: { draws: number; price: number }[];
      prizes: PlanPrize[];
    }
);
/** 「この内容で売る」の画面に出すもの。copy なら、もう一度 AI に直してもらう。 */
export type SaleView = { game: { id: string; name: string } } & (
  | { state: 'ready'; site: string; isNewSite: boolean; products: SaleProduct[] }
  | { state: 'copy'; problem: PlanProblem }
);
/** リンクに入っていたもの。サイトを登録してあれば、どちらも使わない。 */
const saleLinkShape = {
  key: z.string().max(100).nullable().catch(null),
  site: siteUrlSchema.nullable().catch(null),
};
export const saleLinkSchema = z.strictObject(saleLinkShape);
export type SaleLink = z.output<typeof saleLinkSchema>;
export const startSaleSchema = z.strictObject({
  ...saleLinkShape,
  /** 画面に出したサイト。 */
  shownSite: z.string().max(2_000),
  /** 中身は、登録してあるものと、売る内容の決まりとに比べて確かめる。 */
  products: z.array(z.looseObject({ id: keySchema, isNew: z.boolean() })).max(1_000),
});
export type StartSaleInput = z.output<typeof startSaleSchema>;

/** 開発者が AI に渡す説明。 */
export interface GameGuideView {
  /** AI に開いてもらう URL。知っている人だけが読める。 */
  url: string;
  /** URL を開けない AI に、そのまま貼る文。 */
  text: Record<Lang, string>;
}

/** 開発者のブラウザが、ファイルを守るときに使う鍵。品の ID ごと。 */
export interface ItemKeysView {
  keys: Record<string, string>;
}

/**
 * 証明を断るときに、details.proof に入れる。
 * erase は、もう戻らないか、ログインし直すもの。端末から消す。suspend は、再開すれば戻るもの。消さずに、使えない状態にする。
 */
export type ProofRefusal = 'erase' | 'suspend';

/** 証明の中身。時刻は、JWT の決まりのもの(iat、exp)だけが秒で、ほかはミリ秒。 */
export interface ProofClaims {
  /** 中身の形の番号。形を変えるときに増やす。 */
  v: 1;
  iss: string;
  /** ゲーム。 */
  aud: string;
  /** そのゲームだけで使う、遊ぶ人の番号。 */
  sub: string;
  origin: string;
  test: boolean;
  items: OwnedItem[];
  /** ログインした時刻。 */
  since: number;
  /** 持ち物を読んだ時刻。このあとに変わった人だけ、読み直す。 */
  asOf: number;
  /** 支払いの結果を待っている注文があった。 */
  pending: boolean;
  /** この時刻を過ぎて遊んでいたら、再確認する。待っている注文があれば、次に遊ぶときに。 */
  renew: number;
  iat: number;
  exp: number;
  /** これより前の性能のファイルは使わない。性能を登録していないゲームでは付かない。 */
  data?: number | undefined;
  /** 端末の鍵の指紋(RFC 7638)。 */
  cnf: { jkt: string };
}

/** 退会の前に、つないだ SSO で入り直してもらう。 */
export const leaveWithInputSchema = z.object({ provider: z.enum(signInProviders) });
/** 取り消せない操作の前に、メールに届いた番号を入れてもらう。 */
export const recheckInputSchema = z.object({ code: z.string().trim().max(20) });
/** 変えた先にするメールアドレス。 */
export const changeEmailToSchema = z.object({ email: z.string().max(320) });
/** メールアドレスを変える。code は前のアドレスに、newCode は新しいアドレスに届いた番号。 */
export const changeEmailInputSchema = recheckInputSchema.extend({
  newCode: z.string().trim().max(20),
});
/** つないだログイン方法を外す。link は、その方法の番号。 */
export const unlinkInputSchema = recheckInputSchema.extend({ link: z.uuid() });

export interface CheckoutView {
  orderId: string;
  /** none は、画面の移動なしで支払いが進む決済手段。 */
  action:
    | { type: 'stripe'; publishableKey: string; clientSecret: string }
    | { type: 'redirect'; url: string }
    | { type: 'none' };
  /**
   * 保存したカードの扱い。shown は画面に出している。new_browser は初めてのブラウザなので確認コードが要り、
   * spent は今日の回数を使い切った。保存したカードがなければ null。
   */
  savedCard: SavedCardState | null;
}

export type SavedCardState = 'shown' | 'new_browser' | 'spent';

/** 買う前の画面に、どのカードで払うかを出すためのもの。 */
export interface CardChoiceView {
  savedCard: SavedCardState | null;
}

/** 買う前の画面に出す、続けて買える枠。 */
export interface CardHoldView {
  /** このゲームで開いている枠。isHere が false なら、ほかのブラウザで開いたので、ここでは使えない。 */
  open: { size: number; rest: number; usableUntil: string; isHere: boolean } | null;
  /** 新しく選べる額(円)。今月の残りに収まるものだけ。 */
  sizes: number[];
}

export const startCheckoutInputSchema = z.strictObject({
  /** 保存したカードではなく、別のカードで払う。 */
  otherCard: z.boolean().optional(),
});
export type StartCheckoutInput = z.infer<typeof startCheckoutInputSchema>;

/** マイページに出す、保存したカード。card は、決済会社に聞けなければ null。 */
export interface SavedCardView {
  saved: {
    since: string;
    card: { brand: string; last4: string; expiresYear: number; expiresMonth: number } | null;
  } | null;
}

export const errorCodes = [
  'invalid_request',
  'unauthorized',
  'forbidden',
  'not_found',
  'conflict',
  'already_owned',
  'hold_closed',
  'insufficient_items',
  'not_consumable',
  'game_suspended',
  'not_for_sale',
  'consent_required',
  'birth_date_required',
  'origin_not_allowed',
  'purchase_not_allowed',
  'invalid_signature',
  'secret_key_exposed',
  'too_many_requests',
  'busy',
  'mail_not_sent',
  'mails_crowded',
  'internal',
] as const;
export type ErrorCode = (typeof errorCodes)[number];

export interface ErrorBody {
  error: { code: ErrorCode; message: string; details?: unknown };
}

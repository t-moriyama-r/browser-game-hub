/** ゲームの HTML に入れる「売る内容」。AI が書き、開発者が画面で見て決める。SDK のお試しと、サーバーの両方が読む。 */
import type { ProductView } from './index.ts';
import type { Words } from './language.ts';
import { cleanName, TITLE_LENGTH } from './names.ts';

/** 売る内容を入れる script の id。 */
export const PLAN_ID = 'game-shop-plan';
/** 売る内容から一度に足せる、新しい商品の数。 */
export const NEW_PRODUCTS = 2;
/** 「買うとどうなるか」の長さ。 */
export const EFFECT_LENGTH = 60;
/** 新しいガチャで選べる、引く回数。 */
export const PLAN_DRAWS = [5, 10, 30] as const;
const MAX_PRIZES = 50;
/** 登録してある商品も書けるので、足せる数より多く読む。長いページでも、すぐに読み終える数にする。 */
const MAX_PRODUCTS = 200;
/** 1回の支払いの、いちばん高い値段。 */
export const MAX_PRICE = 100_000;

export interface PlanPrize {
  id: string;
  name: string;
  percent: number;
}
export type PlanProduct = {
  id: string;
  name: string;
  /** 買い切りは1つの値段、ガチャは1回の値段。 */
  price: number;
  /** 買うとどうなるか。 */
  effect: string;
} & ({ kind: 'grant' } | { kind: 'gacha'; prizes: PlanPrize[] });

/** 売る内容を使えないわけ。id は、どの商品のことか。 */
export const PLAN_PROBLEMS = {
  no_site: {
    ja: '公開したアドレスが分かりませんでした。公開してから、アドレスをリンクに入れてください',
    en: 'The published address is missing. Publish the game first, then put its address in the link',
  },
  old_link: {
    ja: '確認のリンクが古いか、違っています。いまの説明にあるリンクを使ってください',
    en: 'The link is old or wrong. Use the link in the current guide',
  },
  no_page: {
    ja: '公開したページを開けませんでした。だれでも開けるように公開してください',
    en: 'The published page could not be opened. Publish it so that anyone can open it',
  },
  no_tag: {
    ja: '公開したページの HTML に、このゲームの sdk.js の行がありません。直したものを公開してください',
    en: 'The HTML of the published page has no sdk.js line for this game. Publish the updated files',
  },
  other_game: {
    ja: '公開したページの HTML に、別のゲームの sdk.js の行もあります。このゲームの1行だけにしてください',
    en: 'The HTML also has an sdk.js line for another game. Keep only the line for this game',
  },
  stopped: {
    ja: '売る内容の商品は、販売を止めてあります。売り直すときは、管理画面の商品の一覧で再開してください',
    en: 'The products in the plan were stopped. Resume them in the product list of the console',
  },
  no_plan: {
    ja: `公開したページの HTML に、売る内容（${PLAN_ID}）がありません。sdk.js の行のすぐ下に入れてください`,
    en: `The HTML has no ${PLAN_ID}. Put it right below the sdk.js line`,
  },
  broken_plan: {
    ja: `売る内容（${PLAN_ID}）が、JSON として読めません。見本の形に直してください`,
    en: `${PLAN_ID} is not valid JSON. Follow the sample`,
  },
  bad_product: {
    ja: '売る内容の商品の書き方が、見本の形と違います',
    en: 'A product in the plan does not follow the sample',
  },
  bad_odds: {
    ja: '売る内容のガチャの割合を、合計でちょうど100にしてください',
    en: 'The percentages of a gacha in the plan must add up to exactly 100',
  },
  same_id: {
    ja: '売る内容の ID が重なっているか、もう登録してある品と同じです。別の ID にしてください',
    en: 'An ID in the plan is used twice, or is already taken by a registered item. Use another ID',
  },
  bad_name: {
    ja: '売る内容の名前か説明が、サイトのアドレスの形をしています。「.」でつないだ英字を使わないでください',
    en: 'A name or an effect in the plan looks like a web address. Do not join letters with "."',
  },
  too_many: {
    ja: `まだ登録していない商品は、一度に${NEW_PRODUCTS}つまでです。売る内容から減らしてください`,
    en: `The plan can add up to ${NEW_PRODUCTS} new products at a time. Remove some`,
  },
} satisfies Record<string, Words>;
export type PlanProblemCode = keyof typeof PLAN_PROBLEMS;
/** 公開したページの側で見つかる、直す所。管理画面で商品を変えても、直らない。 */
export const PAGE_PROBLEMS: readonly PlanProblemCode[] = [
  ...(['no_site', 'no_page', 'no_tag', 'other_game'] as const),
];
export interface PlanProblem {
  code: PlanProblemCode;
  id?: string;
}
export type PlanResult = { products: PlanProduct[] } | { problem: PlanProblem };

const KEY = /^[a-z0-9][a-z0-9_-]{0,63}$/;
type Loose = Record<string, unknown>;
const isObject = (value: unknown): value is Loose =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isKey = (value: unknown): value is string => typeof value === 'string' && KEY.test(value);

/** 長さが決まりに合わなければ null。 */
function textOf(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || /[\0\p{Cs}]/u.test(value)) return null;
  const text = cleanName(value);
  return text !== '' && text.length <= max ? text : null;
}

/** HTML に書いてあった文字から、売る内容を読む。 */
export function readPlan(text: string): PlanResult {
  let plan: unknown;
  try {
    plan = JSON.parse(text);
  } catch {
    return { problem: { code: 'broken_plan' } };
  }
  if (!isObject(plan) || plan.v !== 1 || !Array.isArray(plan.products))
    return { problem: { code: 'broken_plan' } };
  return checkPlan(plan.products);
}

/** 商品の一覧が、売る内容の決まりに合うか。 */
export function checkPlan(input: unknown[]): PlanResult {
  if (input.length > MAX_PRODUCTS) return { problem: { code: 'too_many' } };
  const products: PlanProduct[] = [];
  for (const one of input) {
    const product = readProduct(one);
    if ('code' in product) return { problem: product };
    if (products.some(({ id }) => id === product.id))
      return { problem: { code: 'same_id', id: product.id } };
    products.push(product);
  }
  return { products };
}

function readProduct(input: unknown): PlanProduct | PlanProblem {
  if (!isObject(input) || !isKey(input.id)) return { code: 'bad_product' };
  const { id, kind, price } = input;
  const name = textOf(input.name, TITLE_LENGTH);
  const effect = textOf(input.effect, EFFECT_LENGTH);
  const isPrice = Number.isInteger(price) && Number(price) >= 1 && Number(price) <= MAX_PRICE;
  if (name === null || effect === null || !isPrice) return { code: 'bad_product', id };
  const common = { id, name, price: Number(price), effect };
  if (kind === 'grant') return { kind, ...common };
  if (kind !== 'gacha' || !Array.isArray(input.prizes)) return { code: 'bad_product', id };
  if (input.prizes.length === 0 || input.prizes.length > MAX_PRIZES)
    return { code: 'bad_product', id };

  const prizes: PlanPrize[] = [];
  for (const prize of input.prizes as unknown[]) {
    const label = isObject(prize) ? textOf(prize.name, TITLE_LENGTH) : null;
    if (!isObject(prize) || !isKey(prize.id) || label === null) return { code: 'bad_product', id };
    if (prizes.some((known) => known.id === prize.id)) return { code: 'same_id', id: prize.id };
    const rate = Number(prize.percent) * 1_000;
    const isRate =
      typeof prize.percent === 'number' && rate >= 1 && Math.abs(rate - Math.round(rate)) < 1e-6;
    if (!isRate) return { code: 'bad_odds', id };
    prizes.push({ id: prize.id, name: label, percent: prize.percent as number });
  }
  const total = prizes.reduce((sum, { percent }) => sum + Math.round(percent * 1_000), 0);
  return total === 100_000 ? { kind, ...common, prizes } : { code: 'bad_odds', id };
}

/** 新しい商品どうしと、登録してある品とで、ID が重なっていないか。数も見る。 */
export function freshProblem(fresh: PlanProduct[], known: Iterable<string>): PlanProblem | null {
  if (fresh.length > NEW_PRODUCTS) return { code: 'too_many' };
  const taken = new Set(known);
  for (const product of fresh) {
    const ids = product.kind === 'gacha' ? product.prizes.map(({ id }) => id) : [product.id];
    for (const id of ids) {
      if (taken.has(id)) return { code: 'same_id', id };
      taken.add(id);
    }
  }
  return null;
}

/** まだ登録していない商品を、登録したあとと同じ形で見せる。お試しが使う。 */
export function planView(product: PlanProduct): ProductView {
  const { id, name, price } = product;
  const common = { id, name, currency: 'JPY' as const };
  return product.kind === 'grant'
    ? { ...common, kind: 'grant', price, payable: true, grants: [{ id, name, count: 1 }] }
    : {
        ...{ ...common, kind: 'gacha', odds: product.prizes },
        options: PLAN_DRAWS.map((draws) => ({ draws, price: draws * price, payable: true })),
      };
}

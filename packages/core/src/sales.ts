import { isDeepStrictEqual } from 'node:util';
import { and, eq } from 'drizzle-orm';
import {
  checkPlan,
  freshProblem,
  MAX_PRICE,
  PLAN_DRAWS,
  PLAN_PROBLEMS,
  readPlan,
  type PlanProblem,
  type PlanProduct,
  type SaleLink,
  type SaleProduct,
  type SaleView,
  type StartSaleInput,
} from '@game-api/contracts';
import { schema } from '@game-api/db';
import type { DeveloperActor } from './audit.ts';
import { changedSince, type catalogService } from './catalog.ts';
import type { CoreContext } from './context.ts';
import { askFor } from './errands.ts';
import { ServiceError, notFound } from './errors.ts';
import { isConfirmKey } from './guides.ts';
import { requirePages, requireSaleStart } from './limits.ts';
import { problemOf, requireNames } from './names.ts';
import { isLocalhost, originsOf, type originService } from './origins.ts';
import { planTextOf, sdkTagProblem, sdkUrlsOf } from './sdk-tag.ts';

const { games } = schema;

/** この値段を超える案は、値段の欄を空にして、本人に入れてもらう。AI の書き間違いを、そのまま売らないため。 */
const MOST_FOR_GRANT = 100;
const MOST_FOR_DRAW = 10;

type Game = typeof games.$inferSelect;
interface Place {
  url: string;
  /** まだ、本人のサイトと確かめていない。 */
  isNew: boolean;
}

/** 「この内容で売る」の画面。見せた内容のまま保存し、品の確認を始める。 */
export function saleService(
  context: CoreContext,
  {
    putSites,
    saleProducts,
    productKeys,
    requireShown,
    takenItems,
    sellAsShown,
  }: Pick<ReturnType<typeof originService>, 'putSites'> &
    Pick<
      ReturnType<typeof catalogService>,
      'saleProducts' | 'productKeys' | 'requireShown' | 'takenItems' | 'sellAsShown'
    >,
) {
  const { db, fetchPage, providers } = context;
  const sdkUrls = sdkUrlsOf(context);

  async function ownGame({ developerId }: DeveloperActor, gameId: string): Promise<Game> {
    const game = await db.query.games.findFirst({
      where: and(eq(games.id, gameId), eq(games.developerId, developerId)),
    });
    if (!game) throw notFound('ゲーム');
    return game;
  }

  /** 売る場所。登録してあるサイトがあれば、リンクに何が書いてあっても、そちらだけを使う。 */
  async function placeOf(gameId: string, { key, site }: SaleLink): Promise<Place | PlanProblem> {
    // 手元のアドレスを登録していても、売る場所にはならない。
    const rows = (await originsOf(db, gameId)).filter(({ url }) => mayPublishAt(new URL(url)));
    const known = rows.find(({ verifiedAt }) => verifiedAt !== null) ?? rows[0];
    if (known) return { url: known.url, isNew: known.verifiedAt === null };
    if (!(await isConfirmKey(db, context, gameId, key))) return { code: 'old_link' };
    if (site === null || !mayPublishAt(new URL(site))) return { code: 'no_site' };
    return { url: new URL(site).href, isNew: true };
  }

  /** 手元のアドレスは、だれも開けない。サービスも手元で動かして試すときだけ使える。 */
  const mayPublishAt = ({ protocol, origin }: URL) =>
    protocol === 'https:' || (isLocalhost(origin) && isLocalhost(context.issuer));

  /** 公開したページに書いてある、まだ登録していない商品。 */
  async function newProductsAt(
    { id: gameId, developerId }: Game,
    url: string,
    selling: number,
  ): Promise<PlanProduct[] | PlanProblem> {
    await requirePages(context, developerId, [url]);
    const page = await fetchPage(url).catch(() => null);
    if (!page) return { code: 'no_page' };
    const tag = sdkTagProblem(page.html, sdkUrls, gameId);
    if (tag !== null) return { code: tag };
    const text = planTextOf(page.html);
    if (text === null) return selling > 0 ? [] : { code: 'no_plan' };
    const plan = readPlan(text);
    if ('problem' in plan) return plan.problem;
    // 販売を止めた商品も、登録してある。ページに書いてあっても、売り直さない。
    const known = await productKeys(gameId);
    const fresh = plan.products.filter(({ id }) => !known.has(id));
    if (selling + fresh.length === 0)
      return { code: plan.products.length > 0 ? 'stopped' : 'no_plan' };
    return (await problemWith(gameId, fresh)) ?? fresh;
  }

  /** 足してよい商品か。画面に出すときと、押されたときの両方で見る。 */
  async function problemWith(gameId: string, fresh: PlanProduct[]): Promise<PlanProblem | null> {
    for (const product of fresh) {
      const prizes = product.kind === 'gacha' ? product.prizes : [];
      const names = [product.name, product.effect, ...prizes.map(({ name }) => name)];
      if (names.some((name) => problemOf(name) !== null))
        return { code: 'bad_name', id: product.id };
    }
    // 登録してある品の名前を、HTML から変えさせない。
    return freshProblem(fresh, await takenItems(gameId));
  }

  /** 1回の支払いの最低額と上限に収まる値段か。 */
  function requirePrices(fresh: PlanProduct[]): void {
    const minimum = providers[0].minimumAmount;
    const gacha = [Math.ceil(minimum / PLAN_DRAWS[0]), Math.floor(MAX_PRICE / PLAN_DRAWS[2])];
    for (const { kind, price, name } of fresh) {
      const [least = 0, most = 0] = kind === 'gacha' ? gacha : [minimum, MAX_PRICE];
      if (price >= least && price <= most) continue;
      const per = kind === 'gacha' ? { ja: '1回', en: 'per draw, ' } : { ja: '', en: '' };
      throw new ServiceError('invalid_request', {
        ja: `「${name}」の値段は、${per.ja}${least}円から${most}円までにしてください`,
        en: `"${name}": set the price, ${per.en}from JPY ${least} to ${most}`,
      });
    }
  }

  /** 1回の支払いの最低額に届かない案は、届く値段に直して見せる。 */
  function toSale(product: PlanProduct): SaleProduct {
    const { id, name, effect } = product;
    const minimum = providers[0].minimumAmount;
    const common = { id, name, effect, isNew: true };
    if (product.kind === 'grant') {
      const price = product.price > MOST_FOR_GRANT ? null : Math.max(product.price, minimum);
      return { ...common, kind: 'grant', price, grants: [] };
    }
    const least = Math.ceil(minimum / PLAN_DRAWS[0]);
    const price = product.price > MOST_FOR_DRAW ? null : Math.max(product.price, least);
    return { ...common, kind: 'gacha', price, options: [], prizes: product.prizes };
  }

  /** AI に渡す説明に載せるために残す。 */
  async function remember(
    { id }: Game,
    problem: PlanProblem | null,
    known: SaleProduct[],
  ): Promise<void> {
    await db.transaction(async (tx) => {
      const [now] = await tx
        .select({ problem: games.planProblem })
        .from(games)
        .where(eq(games.id, id))
        .for('no key update');
      if (!now || isDeepStrictEqual(now.problem, problem)) return;
      // ページを読む間に商品が変わっていたら、見つけたことはもう当てはまらないかもしれない。
      if (!isDeepStrictEqual(known, await saleProducts(id, tx))) return;
      await tx.update(games).set({ planProblem: problem }).where(eq(games.id, id));
      askFor('guides');
    });
  }

  return {
    /** 確認の画面に出すもの。開いただけでは、何も登録しない。 */
    async previewSale(actor: DeveloperActor, gameId: string, link: SaleLink): Promise<SaleView> {
      const game = await ownGame(actor, gameId);
      const label = { id: game.id, name: game.name };
      const place = await placeOf(gameId, link);
      const known = await saleProducts(gameId);
      const fresh = 'code' in place ? place : await newProductsAt(game, place.url, known.length);
      await remember(game, 'code' in fresh ? fresh : null, known);
      if ('code' in place) return { game: label, state: 'copy', problem: place };
      if ('code' in fresh) return { game: label, state: 'copy', problem: fresh };
      return {
        ...{ game: label, state: 'ready', site: place.url, isNewSite: place.isNew },
        products: [...known, ...fresh.map(toSale)],
      };
    },

    /**
     * 画面に出した内容を、そのまま保存する。ページの売る内容は、もう読まない。
     * 画面を開いたあとにページが書き換わっても、本人が見ていない値段で売り始めないようにする。
     */
    async startSale(
      actor: DeveloperActor,
      gameId: string,
      { products: shown, shownSite, ...link }: StartSaleInput,
    ): Promise<{ salesStopped: boolean }> {
      await ownGame(actor, gameId);
      await requireSaleStart(context, gameId);
      const place = await placeOf(gameId, link);
      if ('code' in place) throw refused(place);
      if (place.url !== shownSite) throw changedSince();
      const plan = checkPlan(shown.filter(({ isNew }) => isNew));
      if ('problem' in plan) throw refused(plan.problem);
      // 名前は画面で変えられるので、代わりに使える名前も返す。
      requireNames(plan.products.map(({ name }) => name));
      const problem = await problemWith(gameId, plan.products);
      if (problem) throw refused(problem);
      requirePrices(plan.products);
      const known = shown.filter(({ isNew }) => !isNew);
      // サイトを登録したあとで断らないように、先に比べておく。
      await requireShown(gameId, known, plan.products);
      if (place.isNew) await putSites(actor, gameId, await sitesWith(gameId, place.url), place.url);
      await sellAsShown(actor, gameId, { known, fresh: plan.products });
      const { salesStoppedAt, listedSite } = await ownGame(actor, gameId);
      return { salesStopped: salesStoppedAt !== null || listedSite !== null };
    },
  };

  async function sitesWith(gameId: string, url: string) {
    const game = await db.query.games.findFirst({ where: eq(games.id, gameId) });
    const rows = await originsOf(db, gameId);
    return {
      sites: [...new Set([...rows.map((row) => row.url), url])],
      ...(game?.listingUrl && { listingUrl: game.listingUrl }),
    };
  }
}

const refused = (problem: PlanProblem) =>
  new ServiceError('conflict', PLAN_PROBLEMS[problem.code], { problem });

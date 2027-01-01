import { and, eq, sql } from 'drizzle-orm';
import {
  checkPlan,
  NEW_PRODUCTS,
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
import type { catalogService } from './catalog.ts';
import type { CoreContext } from './context.ts';
import { ServiceError, notFound } from './errors.ts';
import { isConfirmKey } from './guides.ts';
import { requirePages } from './limits.ts';
import { problemOf } from './names.ts';
import { isLocalhost, originsOf, type originService } from './origins.ts';
import { hasSdkTag, planTextOf, sdkUrlsOf } from './sdk-tag.ts';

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
    requireShown,
    takenItems,
    sellAsShown,
  }: Pick<ReturnType<typeof originService>, 'putSites'> &
    Pick<
      ReturnType<typeof catalogService>,
      'saleProducts' | 'requireShown' | 'takenItems' | 'sellAsShown'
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
    const rows = await originsOf(db, gameId);
    const known = rows.find(({ verifiedAt }) => verifiedAt !== null) ?? rows[0];
    if (known) return { url: known.url, isNew: known.verifiedAt === null };
    if (!(await isConfirmKey(db, context, gameId, key))) return { code: 'old_link' };
    return site !== null && mayPublishAt(site) ? { url: site, isNew: true } : { code: 'no_site' };
  }

  /** 手元のアドレスは、だれも開けない。サービスも手元で動かして試すときだけ使える。 */
  const mayPublishAt = (site: string) =>
    new URL(site).protocol === 'https:' ||
    (isLocalhost(new URL(site).origin) && isLocalhost(context.issuer));

  /** 公開したページに書いてある、まだ登録していない商品。 */
  async function newProductsAt(
    { id: gameId, developerId }: Game,
    url: string,
    known: Set<string>,
  ): Promise<PlanProduct[] | PlanProblem> {
    await requirePages(context, developerId, [url]);
    const page = await fetchPage(url).catch(() => null);
    if (!page) return { code: 'no_page' };
    if (!hasSdkTag(page.html, sdkUrls, gameId)) return { code: 'no_tag' };
    const text = planTextOf(page.html);
    if (text === null) return known.size > 0 ? [] : { code: 'no_plan' };
    const plan = readPlan(text);
    if ('problem' in plan) return plan.problem;
    const fresh = plan.products.filter(({ id }) => !known.has(id));
    if (known.size + fresh.length === 0) return { code: 'no_plan' };
    return (await problemWith(gameId, fresh)) ?? fresh;
  }

  /** 足してよい商品か。画面に出すときと、押されたときの両方で見る。 */
  async function problemWith(gameId: string, fresh: PlanProduct[]): Promise<PlanProblem | null> {
    if (fresh.length > NEW_PRODUCTS) return { code: 'too_many' };
    const taken = await takenItems(gameId);
    for (const product of fresh) {
      const prizes = product.kind === 'gacha' ? product.prizes : [];
      const names = [product.name, product.effect, ...prizes.map(({ name }) => name)];
      if (names.some((name) => problemOf(name) !== null))
        return { code: 'bad_name', id: product.id };
      // 登録してある品の名前を、HTML から変えさせない。
      const ids = product.kind === 'gacha' ? prizes.map(({ id }) => id) : [product.id];
      for (const id of ids) {
        if (taken.has(id)) return { code: 'same_id', id };
        taken.add(id);
      }
    }
    return null;
  }

  /** 1回の支払いの最低額に届かない案は、届く値段に直して見せる。 */
  function toSale(product: PlanProduct): SaleProduct {
    const { id, name, effect } = product;
    const minimum = providers[0].minimumAmount;
    const common = { id, name, effect, isNew: true };
    if (product.kind === 'grant') {
      const price = product.price > MOST_FOR_GRANT ? null : Math.max(product.price, minimum);
      return { ...common, kind: 'grant', price };
    }
    const least = Math.ceil(minimum / PLAN_DRAWS[0]);
    const price = product.price > MOST_FOR_DRAW ? null : Math.max(product.price, least);
    return { ...common, kind: 'gacha', price, options: [], prizes: product.prizes };
  }

  /** AI に渡す説明に載せるために残す。 */
  async function remember(game: Game, problem: PlanProblem | null): Promise<void> {
    await db
      .update(games)
      .set({ planProblem: problem })
      .where(
        and(
          eq(games.id, game.id),
          sql`${games.planProblem} is distinct from ${problem === null ? null : JSON.stringify(problem)}::jsonb`,
        ),
      );
  }

  return {
    /** 確認の画面に出すもの。開いただけでは、何も登録しない。 */
    async previewSale(actor: DeveloperActor, gameId: string, link: SaleLink): Promise<SaleView> {
      const game = await ownGame(actor, gameId);
      const label = { id: game.id, name: game.name };
      const place = await placeOf(gameId, link);
      const known = await saleProducts(gameId);
      const fresh =
        'code' in place
          ? place
          : await newProductsAt(game, place.url, new Set(known.map(({ id }) => id)));
      await remember(game, 'code' in fresh ? fresh : null);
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
      { products: shown, ...link }: StartSaleInput,
    ): Promise<{ salesStopped: boolean }> {
      await ownGame(actor, gameId);
      const place = await placeOf(gameId, link);
      if ('code' in place) throw refused(place);
      const plan = checkPlan(shown.filter(({ isNew }) => isNew));
      const problem = 'problem' in plan ? plan.problem : await problemWith(gameId, plan.products);
      if (problem || 'problem' in plan) throw refused(problem ?? { code: 'bad_product' });
      const known = shown.filter(({ isNew }) => !isNew);
      // サイトを登録したあとで断らないように、先に比べておく。
      await requireShown(gameId, known);
      if (place.isNew) await putSites(actor, gameId, await sitesWith(gameId, place.url), true);
      await sellAsShown(actor, gameId, { known, fresh: plan.products });
      const { salesStoppedAt, listedSite } = await ownGame(actor, gameId);
      return { salesStopped: salesStoppedAt !== null || listedSite !== null };
    },
  };

  async function sitesWith(gameId: string, url: string) {
    const game = await db.query.games.findFirst({ where: eq(games.id, gameId) });
    const rows = await originsOf(db, gameId);
    return {
      sites: rows.length > 0 ? rows.map((row) => row.url) : [url],
      ...(game?.listingUrl && { listingUrl: game.listingUrl }),
    };
  }
}

const refused = (problem: PlanProblem) =>
  new ServiceError('conflict', PLAN_PROBLEMS[problem.code], { problem });

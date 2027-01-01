import { and, eq, inArray, isNull } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type {
  GameGuideView,
  PlanProblem,
  ProductCheckView,
  ProductView,
  TrialView,
} from '@game-api/contracts';
import { schema, type Database, type Transaction } from '@game-api/db';
import { integrationGuide, type GuideInput } from '@game-api/sdk/guide';
import { guideFile, type Repair } from '@game-api/sdk/guide-file';
import { actorOf, record, type DeveloperActor } from './audit.ts';
import type { catalogService } from './catalog.ts';
import type { CoreContext } from './context.ts';
import { requireOwnGame, type developerService } from './developers.ts';
import { askFor } from './errands.ts';
import { notFound } from './errors.ts';
import { isGuideToken, newGuideToken } from './ids.ts';
import type { itemDataService } from './item-data.ts';
import { requireGuideRenewal } from './limits.ts';
import { isLocalhost } from './origins.ts';

const { developers, gameOrigins, games, guideAddresses, items, productChecks, products } = schema;
const trials = alias(guideAddresses, 'trials');
const confirms = alias(guideAddresses, 'confirms');
type GuideKind = (typeof guideAddresses.$inferSelect)['kind'];
const KINDS: readonly GuideKind[] = ['guide', 'trial', 'confirm'];
type Secrets = Parameters<typeof isGuideToken>[0];

/** 開いた AI が、頼んだ人にそのまま伝えられる文。 */
export const RETIRED =
  'この説明は使えなくなりました。管理画面を開き直して、もう一度コピーしてください。\n';
const STOPPED =
  'このゲームは、いま販売が止まっています。管理画面を開いて、止まっているわけを見てください。\n';

/** いま使えるもの。印を作る値を失くす前のものは、もう開けないので入れない。 */
async function current(
  db: Database | Transaction,
  context: Secrets,
  gameId: string,
): Promise<Partial<Record<GuideKind, string>>> {
  const rows = await db
    .select({ kind: guideAddresses.kind, token: guideAddresses.token })
    .from(guideAddresses)
    .where(and(eq(guideAddresses.gameId, gameId), isNull(guideAddresses.retiredAt)));
  const ours = rows.filter(({ token }) => isGuideToken(context, token));
  return Object.fromEntries(ours.map(({ kind, token }) => [kind, token]));
}

/** いまのものを使えなくして、新しく作る。同じゲームの行を、先に押さえておく。 */
async function replace(
  tx: Transaction,
  context: Secrets,
  gameId: string,
  kinds: GuideKind[],
): Promise<void> {
  await tx
    .update(guideAddresses)
    .set({ retiredAt: new Date() })
    .where(
      and(
        ...[eq(guideAddresses.gameId, gameId), inArray(guideAddresses.kind, kinds)],
        isNull(guideAddresses.retiredAt),
      ),
    );
  await tx
    .insert(guideAddresses)
    .values(kinds.map((kind) => ({ token: newGuideToken(context), gameId, kind })));
  askFor('guides');
}

/** 確認の画面のリンクに入っていた合い鍵が、このゲームの、いまのものか。 */
export async function isConfirmKey(
  db: Database | Transaction,
  context: Secrets,
  gameId: string,
  key: string | null,
): Promise<boolean> {
  if (key === null || !isGuideToken(context, key)) return false;
  return (await current(db, context, gameId)).confirm === key;
}

/** 売り始めたら、説明に載せていた合い鍵を新しくする。 */
export const renewKeys = (tx: Transaction, context: Secrets, gameId: string): Promise<void> =>
  replace(tx, context, gameId, ['trial', 'confirm']);

/** いま使っている URL と合い鍵の、推測できない文字。 */
export const liveTokens = async (context: CoreContext, gameId: string): Promise<string[]> =>
  Object.values(await current(context.db, context, gameId));

/** 公開したゲームに、いま使っている URL か合い鍵が書いてあったので、全部を新しくする。 */
export async function renewShown(
  context: CoreContext,
  gameId: string,
  shown: ReadonlySet<string>,
): Promise<void> {
  const { db } = context;
  await db.transaction(async (tx) => {
    const [game] = await tx
      .select({ developerId: games.developerId })
      .from(games)
      .where(eq(games.id, gameId))
      .for('no key update');
    // 見ている間に、もう新しくなっているかもしれない。
    const now = Object.values(await current(tx, context, gameId));
    if (!game || !now.some((token) => shown.has(token))) return;
    await record(tx, { actor: 'system', action: 'game.guide_renewed', ...game, gameId });
    await replace(tx, context, gameId, [...KINDS]);
  });
}

/** 自動の確認の結果のうち、AI に伝えること。 */
function repairsOf(
  product: ProductView,
  check: ProductCheckView | undefined,
  missing: string[],
): Repair[] {
  if (!check) return [];
  const { state, reason, note } = check;
  const repair = (why: string): Repair => ({
    ...{ product: product.id, reason: why, items: [], advice: null, inReview: check.inReview },
  });
  if (state === 'broken' && reason !== null) {
    // 見つかった文は、ゲームから読んだものかもしれないので渡さない。
    const isPrize = reason === 'prize_missing' && product.kind === 'gacha';
    const odds = isPrize ? product.odds.map(({ id }) => id) : [];
    const items = odds.filter((id) => missing.includes(id));
    return [{ ...repair(reason), items, advice: check.advice }];
  }
  const unopened =
    check.unopened.length > 0 || note === 'file_unopened' ? [repair('unopened')] : [];
  if (state === 'hint') return [repair('needs_hint')];
  if (state !== 'passed')
    return note === 'page_unreachable' ? [repair('page_unreachable')] : unopened;
  return [
    ...unopened,
    ...(check.exposed.length > 0 ? [repair('left_open')] : []),
    // 期限が付いている間は、管理画面でも出さない。
    ...(check.mayKeep && !check.until ? [repair('may_keep')] : []),
  ];
}

const itemIdsOf = (product: ProductView) =>
  (product.kind === 'grant' ? product.grants : product.odds).map(({ id }) => id);

/** AI に渡す説明と、その住所。 */
export function guideService(
  context: CoreContext,
  {
    listProducts,
    itemDataNames,
    testedAt,
    viewChecks,
  }: Pick<ReturnType<typeof catalogService>, 'listProducts'> &
    Pick<ReturnType<typeof itemDataService>, 'itemDataNames'> &
    Pick<ReturnType<typeof developerService>, 'testedAt'> & {
      viewChecks: (gameId: string) => Promise<Record<string, ProductCheckView> | null>;
    },
) {
  const { db, issuer: serviceOrigin, providers } = context;

  async function inputOf(game: { id: string; name: string }): Promise<GuideInput> {
    const [products, data] = await Promise.all([listProducts(game.id), itemDataNames(game.id)]);
    return { serviceOrigin, game, products, data };
  }

  /** いま使えるもの。まだなければ、ここで作る。 */
  async function ensure(gameId: string): Promise<Record<GuideKind, string>> {
    const { guide, trial, confirm } = await current(db, context, gameId);
    if (guide && trial && confirm) return { guide, trial, confirm };
    await db.transaction(async (tx) => {
      await lockGame(tx, gameId);
      const now = await current(tx, context, gameId);
      const missing = KINDS.filter((kind) => now[kind] === undefined);
      if (missing.length > 0) await replace(tx, context, gameId, missing);
    });
    return ensure(gameId);
  }

  /** 同時に作っても、1つだけが残るようにする。 */
  const lockGame = async (tx: Transaction, gameId: string): Promise<void> => {
    await tx.select({ id: games.id }).from(games).where(eq(games.id, gameId)).for('no key update');
  };

  /** URL を開いた AI に見せる説明。 */
  async function fileOf(
    game: typeof games.$inferSelect,
    { trial, confirm }: Record<'trial' | 'confirm', string>,
  ): Promise<(madeAt: Date) => string> {
    const [input, tested, sold, sites, checks, found] = await Promise.all([
      ...([inputOf(game), testedAt(game.id)] as const),
      db.query.products.findMany({ where: eq(products.gameId, game.id) }),
      db.query.gameOrigins.findMany({ where: eq(gameOrigins.gameId, game.id) }),
      viewChecks(game.id),
      db
        .select({ key: products.key, missing: productChecks.missing })
        .from(productChecks)
        .innerJoin(products, eq(products.id, productChecks.productId))
        .where(eq(products.gameId, game.id)),
    ]);
    const missing = new Map(found.map((row) => [row.key, row.missing]));
    const rest = {
      ...{ ...input, isTested: tested !== null },
      isConfirmed: sold.some(({ confirmedAt }) => confirmedAt),
      // あとから足した商品は、まだ画面で確かめてもらっていない。
      hasUnconfirmed: sold.some(({ active, confirmedAt }) => active && !confirmedAt),
      hasSite: sites.some(({ origin }) => !isLocalhost(origin)),
      planProblem: game.planProblem as PlanProblem | null,
      repairs: input.products.flatMap((product) =>
        repairsOf(product, checks?.[product.id], missing.get(product.id) ?? []),
      ),
      isWaiting: input.products.some(({ id }) =>
        ['waiting', 'review'].includes(checks?.[id]?.state ?? ''),
      ),
      ...{ trialKey: trial, confirmKey: confirm },
      minimumAmount: providers[0].minimumAmount,
    };
    return (madeAt) => guideFile({ ...rest, madeAt });
  }

  async function view(gameId: string, token: string): Promise<GameGuideView> {
    const game = await db.query.games.findFirst({ where: eq(games.id, gameId) });
    if (!game) throw notFound('ゲーム');
    const input = await inputOf(game);
    const url = `${serviceOrigin}/ai/${token}.txt`;
    if (input.products.length === 0) {
      // 売るものから決めてもらう説明は、1つだけにする。
      const text = (await fileOf(game, await ensure(gameId)))(new Date());
      return { url, text: { ja: text, en: text } };
    }
    return {
      url,
      text: { ja: integrationGuide(input, 'ja'), en: integrationGuide(input, 'en') },
    };
  }

  /** その住所で見せる文。作った日時だけを、あとから入れる。 */
  async function guideOf(token: string): Promise<((madeAt: Date) => string) | null> {
    if (!isGuideToken(context, token)) return null;
    const [found] = await db
      .select({
        ...{ game: games, retiredAt: guideAddresses.retiredAt },
        ...{ closedAt: developers.closedAt, trial: trials.token, confirm: confirms.token },
      })
      .from(guideAddresses)
      .innerJoin(games, eq(games.id, guideAddresses.gameId))
      .innerJoin(developers, eq(developers.id, games.developerId))
      // 一緒に読む。分けて読むと、間に作り直されたときに、新しい合い鍵を前の URL で見せてしまう。
      .leftJoin(
        trials,
        and(...[eq(trials.gameId, games.id), eq(trials.kind, 'trial'), isNull(trials.retiredAt)]),
      )
      .leftJoin(
        confirms,
        and(
          ...[eq(confirms.gameId, games.id), eq(confirms.kind, 'confirm')],
          isNull(confirms.retiredAt),
        ),
      )
      .where(and(eq(guideAddresses.token, token), eq(guideAddresses.kind, 'guide')));
    if (!found) return null;
    const { game, retiredAt, closedAt, trial, confirm } = found;
    if (retiredAt) return () => RETIRED;
    if (closedAt || game.status !== 'active' || game.salesStoppedAt) return () => STOPPED;
    const isOurs = (key: string | null): key is string =>
      key !== null && isGuideToken(context, key);
    // 合い鍵ができる前からある説明には、ここで作る。
    const keys = isOurs(trial) && isOurs(confirm) ? { trial, confirm } : await ensure(game.id);
    return fileOf(game, keys);
  }

  return {
    /** こちらで作った住所か。いまも使えるかどうかは、データベースに聞かないと分からない。 */
    isGuideToken: (token: string) => isGuideToken(context, token),

    /** 開発者が写す URL と文。住所がまだなければ、ここで作る。 */
    async viewGuide(developerId: string, gameId: string): Promise<GameGuideView> {
      await requireOwnGame(db, developerId, gameId);
      return view(gameId, (await ensure(gameId)).guide);
    },

    /** URL が他人に知られたときに、新しくする。前の URL は、すぐに使えなくなる。 */
    async renewGuide(actor: DeveloperActor, gameId: string): Promise<GameGuideView> {
      const { developerId } = actor;
      await requireOwnGame(db, developerId, gameId);
      await requireGuideRenewal(context, gameId);
      await db.transaction(async (tx) => {
        await lockGame(tx, gameId);
        await record(tx, {
          ...{ actor: actorOf(actor), action: 'game.guide_renewed', developerId, gameId },
        });
        await replace(tx, context, gameId, [...KINDS]);
      });
      return view(gameId, (await ensure(gameId)).guide);
    },

    /** 住所を開いた AI に見せる文。知らない住所なら null。 */
    async readGuide(token: string): Promise<string | null> {
      const made = await guideOf(token);
      return made && made(new Date());
    },
    guideOf,

    /** お試しの合い鍵で開くもの。使えない合い鍵なら null。販売を止めた間も、直したゲームを確かめられるように開く。 */
    async readTrial(key: string): Promise<TrialView | null> {
      if (!isGuideToken(context, key)) return null;
      const [found] = await db
        .select({ gameId: games.id })
        .from(guideAddresses)
        .innerJoin(games, eq(games.id, guideAddresses.gameId))
        .innerJoin(developers, eq(developers.id, games.developerId))
        .where(
          and(
            ...[eq(guideAddresses.token, key), eq(guideAddresses.kind, 'trial')],
            ...[isNull(guideAddresses.retiredAt), isNull(developers.closedAt)],
            eq(games.status, 'active'),
          ),
        );
      if (!found) return null;
      const { gameId } = found;
      const [selling, sites, used, stopped] = await Promise.all([
        listProducts(gameId),
        db
          .select({ origin: gameOrigins.origin })
          .from(gameOrigins)
          .where(eq(gameOrigins.gameId, gameId)),
        db
          .select({ id: items.key })
          .from(items)
          .where(and(eq(items.gameId, gameId), eq(items.consumable, true))),
        db
          .select({ id: products.key })
          .from(products)
          .where(and(eq(products.gameId, gameId), eq(products.active, false))),
      ]);
      // 手元は、登録してあっても、いつも試す所。
      const published = sites.map(({ origin }) => origin).filter((origin) => !isLocalhost(origin));
      const given = new Set(selling.flatMap(itemIdsOf));
      const consumables = used.map(({ id }) => id).filter((id) => given.has(id));
      return {
        ...{ game: gameId, sites: published, products: selling, consumables },
        stopped: stopped.map(({ id }) => id),
      };
    },
  };
}

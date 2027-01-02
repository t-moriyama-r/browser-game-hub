import { isDeepStrictEqual } from 'node:util';
import { and, asc, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import {
  PAGE_PROBLEMS,
  PLAN_PROBLEMS,
  type CheckoutMode,
  type PlanProblemCode,
  type CreateGameInput,
  type GameSitesInput,
  type GameSitesResult,
  type GameView,
  type ScreenGameView,
  type OwnedGameView,
} from '@game-api/contracts';
import { cutsPopups } from '@game-api/contracts/opener';
import { schema, type Database, type OperatorAlert, type Transaction } from '@game-api/db';
import { askFor } from './errands.ts';
import { actorOf, record, type DeveloperActor } from './audit.ts';
import { requestCheck } from './check-queue.ts';
import { whyUnproven } from './checks.ts';
import type { CoreContext } from './context.ts';
import { whyNotInCountry } from './countries.ts';
import { ServiceError, notFound, one } from './errors.ts';
import { requirePages } from './limits.ts';
import { sdkTagProblem, sdkUrlsOf } from './sdk-tag.ts';
import { cheapest, findProduct } from './products.ts';
import { whyAllStopped } from './stops.ts';
import { hasLockedItems } from './item-keys.ts';
import { lookUp, markListed } from './site-list.ts';
import { newGameId } from './ids.ts';
import { PAUSED, tellFull, whyFull } from './loss-limit.ts';
import { requireNames } from './names.ts';
import { ownsGame, whyNotForSale } from './sellers.ts';

const { developers, gameOrigins, games, products } = schema;

/** 1回の登録で、同時に開くページの数。 */
const AT_ONCE = 4;
const NOT_VISITED =
  '続けて送られたため、まだ確認していません。時間をおいて、もう一度送信してください';

export function originService(
  context: CoreContext,
  tell: {
    postAlert: (alert: OperatorAlert, tx: Transaction) => Promise<void>;
    alsoTell: (alert: OperatorAlert) => Promise<void>;
  },
) {
  const { db, fetchPage, gamesPerDeveloper } = context;
  const sdkUrls = sdkUrlsOf(context);
  async function viewGame(game: typeof games.$inferSelect): Promise<GameView> {
    const { id, name, status, listingUrl } = game;
    const rows = await originsOf(db, id);
    const sites = rows.map(({ origin, url, verifiedAt }) => ({
      ...{ origin, url, verified: verifiedAt !== null },
    }));
    return { id, name, status, listingUrl, sites };
  }

  /** サービス全体で、新しい購入を受けていないなら、買う人に見せる文。 */
  async function whyNoRoom(sale: {
    userId: string | null;
    amount: number;
  }): Promise<typeof PAUSED | null> {
    const full = await whyFull(db, context, sale);
    if (full === null) return null;
    await tellFull(context, full);
    return PAUSED;
  }

  /** 売っている商品が、どれも「この内容で売る」で確かめてもらったものか。 */
  async function isConfirmed(gameId: string): Promise<boolean> {
    const selling = await db.query.products.findMany({
      where: and(eq(products.gameId, gameId), eq(products.active, true)),
    });
    return selling.length > 0 && selling.every(({ confirmedAt }) => confirmedAt);
  }

  /** ほかの開発者のゲームも確かめ済みの住所。ブラウザは、同じ住所のページどうしの保存を分けない。 */
  async function sharedOrigins({ id, developerId }: typeof games.$inferSelect): Promise<string[]> {
    const own = db
      .select({ origin: gameOrigins.origin })
      .from(gameOrigins)
      .where(eq(gameOrigins.gameId, id));
    const rows = await db
      .selectDistinct({ origin: gameOrigins.origin })
      .from(gameOrigins)
      .innerJoin(games, eq(games.id, gameOrigins.gameId))
      .where(
        and(
          ...[inArray(gameOrigins.origin, own), ne(games.developerId, developerId)],
          isNotNull(gameOrigins.verifiedAt),
        ),
      );
    return rows.map(({ origin }) => origin);
  }

  /** 本人のサイトと確かめる。ページに SDK の行を入れられるのは、そのサイトの持ち主だけ。 */
  async function inspect(
    url: string,
    gameId: string,
  ): Promise<{ problem: string | null; code?: PlanProblemCode; mode: CheckoutMode | null }> {
    const page = await fetchPage(url).catch(() => null);
    if (!page) {
      // 通信の細かい理由は、サーバーの中の様子を探る手がかりになるので返さない。
      const problem = `${url} を開けませんでした。公開されているか、別のサイトへ移動していないかを見てから、もう一度確認してください`;
      return { problem, code: 'no_page', mode: null };
    }
    const mode = cutsPopups(page.openerPolicy) ? 'page' : 'popup';
    const code = sdkTagProblem(page.html, sdkUrls, gameId);
    if (code === null) return { problem: null, mode };
    const problem =
      code === 'other_game'
        ? `${url}: ${PLAN_PROBLEMS.other_game.ja}`
        : `${url} の HTML に <script src="${sdkUrls[0]}" data-game="${gameId}"></script> がありません。この行を入れて公開してから、もう一度確認してください`;
    return { problem, code, mode };
  }

  return {
    async getGame(gameId: string): Promise<GameView> {
      const game = await db.query.games.findFirst({ where: eq(games.id, gameId) });
      if (!game) throw notFound('ゲーム');
      return viewGame(game);
    },

    async createGame(actor: DeveloperActor, { name, url }: CreateGameInput): Promise<GameView> {
      requireNames([name]);
      const { developerId } = actor;
      const origin = url === undefined ? undefined : toOrigin(url);
      const game = await db.transaction(async (tx) => {
        // 同時に登録しても、上限を超えないようにする。
        await tx
          .select()
          .from(developers)
          .where(eq(developers.id, developerId))
          .for('no key update');
        const own = await tx.$count(games, eq(games.developerId, developerId));
        if (own >= gamesPerDeveloper) {
          throw new ServiceError('forbidden', {
            ja: `登録できるゲームは${gamesPerDeveloper}本までです。増やしたいときは運営に連絡してください`,
            en: `You can register up to ${gamesPerDeveloper} games. Contact support if you need more`,
          });
        }
        const created = one(
          await tx
            .insert(games)
            .values({ id: newGameId(context), developerId, name })
            .returning(),
        );
        // ゲームの ID が決まる前なので、SDK の行はまだ無い。確かめるのは putSites の番。
        if (origin && url) await tx.insert(gameOrigins).values({ gameId: created.id, origin, url });
        await record(tx, {
          ...{ actor: actorOf(actor), action: 'game.created', developerId, gameId: created.id },
          detail: { name, origin: origin ?? null },
        });
        return created;
      });
      return viewGame(game);
    },

    /**
     * ゲームを公開しているサイトを、送られた内容に置き換える。外したサイトは、すぐに使えなくなる。
     * 本人のサイトとまだ確かめていないものは、ここで確かめる。直したら、同じ内容をもう一度送ればよい。
     * mustVerify のページが、本人のサイトと確かめられなければ、何も変えずに断る。
     */
    async putSites(
      actor: DeveloperActor,
      gameId: string,
      input: GameSitesInput,
      mustVerify?: string,
    ): Promise<GameSitesResult> {
      const { developerId } = actor;
      const listingUrl = input.listingUrl ?? null;
      const urls = listingUrl === null ? input.sites : [...input.sites, listingUrl];
      const pages = [...new Set(urls)];
      const byOrigin = Map.groupBy(pages, toOrigin);
      const owned = and(eq(games.id, gameId), eq(games.developerId, developerId));
      const game = await db.query.games.findFirst({ where: owned });
      if (!game) throw notFound('ゲーム');

      // 一度確かめたサイトは、一時的に開けないだけで止めない。
      const known = new Map((await originsOf(db, gameId)).map((row) => [row.origin, row]));
      // 登録してあるページだけにする変更は、上限を超えていても、開かずに受ける。やめたサイトをいつでも外せるようにする。
      const isKnown = [...byOrigin].every(([origin, own]) =>
        own.every((url) => url === known.get(origin)?.url || url === game.listingUrl),
      );
      const mayVisit = await requirePages(context, developerId, pages).then(
        () => true,
        (error: unknown) => {
          const isLimit = error instanceof ServiceError && error.code === 'too_many_requests';
          // 確かめるための登録は、開けなければ意味がない。時間をおくように伝える。
          if (isKnown && isLimit && mustVerify === undefined) return false;
          throw error;
        },
      );
      const seen = new Map<string, Awaited<ReturnType<typeof inspect>>>();
      const waiting = mayVisit ? [...pages] : [];
      const visit = async () => {
        for (let url = waiting.shift(); url; url = waiting.shift()) {
          seen.set(url, await inspect(url, gameId));
        }
      };
      await Promise.all(Array.from({ length: AT_ONCE }, visit));
      // 載っていても登録は受け、販売を止めて運営に見てもらう。照らせなければ、次の見回りにすぐ照らす。
      const looked = await lookUp(context, mayVisit ? pages : []);
      const isListed = (url: string) => looked.listed.some((page) => page.url === url);

      const checked = [...byOrigin].map(([origin, own]) => {
        const before = known.get(origin);
        const found = own.flatMap((url) => seen.get(url) ?? []);
        // サイトの設定は後から変わるので、開き方は送られるたびに見直す。1ページでも切れるなら page にする。
        const modes = found.flatMap(({ mode }) => mode ?? []);
        const checkoutMode: CheckoutMode = modes.includes('page')
          ? 'page'
          : modes.length > 0
            ? 'popup'
            : (before?.checkoutMode ?? 'popup');
        const tagged = found.findIndex(({ problem }) => problem === null);
        const verified = tagged >= 0;
        // 残すのは1つのサイトにつき1ページ。載っているページがあればそれを残し、外されるまで再開できないようにする。
        const page = own.find(isListed) ?? own[Math.max(tagged, 0)];
        const url = (mayVisit ? page : before?.url) ?? origin;
        const verifiedAt = before?.verifiedAt ?? (verified ? new Date() : null);
        const problem = mayVisit ? (found[0]?.problem ?? null) : NOT_VISITED;
        const message = verifiedAt ? null : problem;
        return { origin, url, verifiedAt, checkoutMode, message };
      });

      const required = checked.find(
        ({ origin }) => origin === (mustVerify && toOrigin(mustVerify)),
      );
      if (mustVerify !== undefined && !required?.verifiedAt)
        throw new ServiceError('conflict', PLAN_PROBLEMS[seen.get(mustVerify)?.code ?? 'no_tag']);

      let alert: OperatorAlert | null = null;
      const saved = await db.transaction(async (tx) => {
        const [updated] = await tx.update(games).set({ listingUrl }).where(owned).returning();
        if (!updated) throw notFound('ゲーム');
        // どのページにもこのゲームの行があれば、前に公開したページで見つかった直す所は、もう当てはまらない。
        if (seen.size > 0 && [...seen.values()].every(({ problem }) => problem === null))
          await tx
            .update(games)
            .set({ planProblem: null })
            .where(and(owned, inArray(sql`${games.planProblem}->>'code'`, [...PAGE_PROBLEMS])));
        await tx.delete(gameOrigins).where(eq(gameOrigins.gameId, gameId));
        askFor('marks');
        askFor('guides');
        if (checked.length > 0) {
          await tx.insert(gameOrigins).values(
            checked.map(({ origin, url, verifiedAt, checkoutMode }) => ({
              ...{ gameId, origin, url, verifiedAt, checkoutMode },
            })),
          );
        }
        if (mayVisit) alert = await markListed(tx, gameId, looked, game);
        if (alert) await tell.postAlert(alert, tx);
        // 載っていたページを外したのかもしれないので、次の回にすぐ照らす。
        if (!mayVisit && game.listedSite)
          await tx.update(games).set({ sitesCheckedAt: null }).where(eq(games.id, gameId));
        // サイトを確かめるのを待っていた品を、ここから確かめる。
        const fresh = checked.some(({ verifiedAt, origin }) => {
          return verifiedAt !== null && !known.get(origin)?.verifiedAt;
        });
        if (fresh) await requestCheck(tx, context, gameId, 'sale');
        const after = checked.map(({ origin }) => origin).sort();
        if (listingUrl !== game.listingUrl || !isDeepStrictEqual(after, [...known.keys()].sort())) {
          await record(tx, {
            ...{ actor: actorOf(actor), action: 'game.sites_changed', developerId, gameId },
            detail: { before: [...known.keys()], after, listingUrl },
          });
        }
        return updated;
      });
      if (alert) await tell.alsoTell(alert);
      const problems = checked.flatMap(({ origin, message }) =>
        message === null ? [] : [{ origin, message }],
      );
      return { ...(await viewGame(saved)), shared: await sharedOrigins(saved), problems };
    },

    async listGames(developerId: string): Promise<Omit<OwnedGameView, 'testedAt'>[]> {
      const rows = await db.query.games.findMany({
        where: eq(games.developerId, developerId),
        orderBy: asc(games.createdAt),
      });
      return Promise.all(
        rows.map(async (game) => ({
          ...(await viewGame(game)),
          isConfirmed: await isConfirmed(game.id),
          // 先に直してもらうほうを見せる。
          salesStopped: game.listedSite ? 'unsafe_site' : game.salesStoppedBy,
          shared: await sharedOrigins(game),
        })),
      );
    },

    /** 購入画面を出してよいサイトか。商品を指定すると、それがいま買えるかも、会員登録の前に調べる。 */
    async requireSite(
      gameId: string,
      origin: string,
      userId: string | null,
      {
        product: productKey,
        country = null,
      }: { product?: string | undefined; country?: string | null } = {},
    ): Promise<Pick<ScreenGameView, 'isTest' | 'keepsLocked' | 'notForSale'>> {
      // ログインの前は、本人のゲームかどうかがまだ分からない。
      const { isTest } =
        userId === null
          ? await requireOrigin(context, gameId, origin)
          : await requireVisit(context, { gameId, origin, userId });
      const keepsLocked =
        isTest &&
        userId !== null &&
        (await hasLockedItems(db, gameId)) &&
        !(await ownsGame(db, userId, gameId));
      const found = productKey === undefined ? null : await findProduct(db, gameId, productKey);
      if (found && !found.active) {
        const reason = {
          ja: `「${found.version.name}」は、現在販売していません。すでに買った人は、ゲームの「買ったものを戻す」で使えます`,
          en: `"${found.version.name}" is not on sale right now. If you bought it before, use "Restore purchases" in the game`,
        };
        return { isTest, keepsLocked, notForSale: { reason, ownerCanTest: false } };
      }
      if (isTest) return { isTest, keepsLocked, notForSale: null };
      const amount = found ? cheapest(context, found.version.definition) : 0;
      const closed =
        (await whyAllStopped(db, context, userId)) ??
        (await whyNotInCountry(db, country, found?.version.definition.kind)) ??
        (await whyNotForSale(db, gameId, amount)) ??
        (await whyNoRoom({ userId, amount }));
      const reason =
        closed ?? (found ? await whyUnproven(db, context, gameId, found.version.productId) : null);
      return {
        ...{ isTest, keepsLocked },
        notForSale: reason === null ? null : { reason, ownerCanTest: true },
      };
    },

    /** そのサイトで、購入画面をどう開くか。SDK が、ボタンを押される前に調べておく。 */
    async getCheckoutMode(gameId: string, origin: string | undefined): Promise<CheckoutMode> {
      return (await findSite(db, gameId, origin ?? ''))?.checkoutMode ?? 'popup';
    },
  };
}

/**
 * そのサイトから、このゲームの課金を使ってよいかを確かめる。直し方も伝える。
 * localhost は誰の手元か分からないので、登録があっても必ずテスト購入にする。
 */
export async function requireOrigin(
  {
    db,
    chargeOnLocalhost,
  }: Pick<CoreContext, 'chargeOnLocalhost'> & {
    db: Database | Transaction;
  },
  gameId: string,
  origin: string,
): Promise<{ isTest: boolean }> {
  if (isLocalhost(origin)) return { isTest: !chargeOnLocalhost };
  const registered = await findSite(db, gameId, origin);
  if (registered?.verifiedAt) return { isTest: false };
  if (registered) {
    throw new ServiceError('origin_not_allowed', {
      ja: `${origin} は、ゲームの開発者のサイトとまだ確認できていません。SDK を読み込む行を入れて公開してから、サイトの登録をもう一度送ってください`,
      en: `${origin} has not been confirmed as the game developer's site yet. Publish the page with the SDK line in it, then submit the site again`,
    });
  }
  // 登録の一覧は、よそのサイトには見せない。
  throw new ServiceError('origin_not_allowed', {
    ja: `${origin} はこのゲームのサイトとして登録されていません。管理画面でゲームのサイトに追加してください`,
    en: `${origin} is not registered as a site for this game. Add it to the game's sites in the console`,
  });
}

/** 誰が、どこから開いたか。開発者が自分のゲームで買うときは、公開したサイトでもテスト購入にする。 */
export async function requireVisit(
  context: Parameters<typeof requireOrigin>[0],
  { gameId, origin, userId }: { gameId: string; origin: string; userId: string },
): Promise<{ isTest: boolean }> {
  const { isTest } = await requireOrigin(context, gameId, origin);
  return { isTest: isTest || (await ownsGame(context.db, userId, gameId)) };
}

/** 登録したサイト。サイトの住所の形をしていないものは、調べるまでもなく登録にない。 */
async function findSite(db: Database | Transaction, gameId: string, origin: string) {
  if (!URL.canParse(origin) || new URL(origin).origin !== origin) return undefined;
  return db.query.gameOrigins.findFirst({
    where: and(eq(gameOrigins.gameId, gameId), eq(gameOrigins.origin, origin)),
  });
}

export function originsOf(db: Database, gameId: string) {
  return db
    .select()
    .from(gameOrigins)
    .where(eq(gameOrigins.gameId, gameId))
    .orderBy(asc(gameOrigins.origin));
}

function toOrigin(url: string): string {
  const { origin, protocol } = new URL(url);
  // 暗号化されていないページは途中で書き換えられるので、手元での開発だけに使わせる。
  if (protocol !== 'https:' && !isLocalhost(origin)) {
    throw new ServiceError('invalid_request', {
      ja: `${origin} は https で公開してください`,
      en: `${origin} must be published over https`,
    });
  }
  return origin;
}

export function isLocalhost(origin: string): boolean {
  if (!URL.canParse(origin)) return false;
  const { hostname, protocol } = new URL(origin);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
  return protocol === 'http:' && (local || hostname.endsWith('.localhost'));
}

import { and, asc, eq } from 'drizzle-orm';
import type {
  CreateGameInput,
  GameSitesInput,
  GameSitesResult,
  GameView,
} from '@game-api/contracts';
import { schema, type Database } from '@game-api/db';
import type { CoreContext } from './context.ts';
import { ServiceError, notFound, one } from './errors.ts';
import { hasSdkTag } from './sdk-tag.ts';

const { gameOrigins, games } = schema;

export function originService({ db, issuer, fetchPage }: CoreContext) {
  async function viewGame(game: typeof games.$inferSelect): Promise<GameView> {
    const { id, name, status, listingUrl } = game;
    const rows = await originsOf(db, id);
    const sites = rows.map(({ origin, verifiedAt }) => ({ origin, verified: verifiedAt !== null }));
    return { id, name, status, listingUrl, sites };
  }

  /** 本人のサイトと確かめる。ページに SDK の行を入れられるのは、そのサイトの持ち主だけ。 */
  async function findProblem(url: string, gameId: string): Promise<string | null> {
    let html: string;
    try {
      html = await fetchPage(url);
    } catch {
      // 通信の細かい理由は、サーバーの中の様子を探る手がかりになるので返さない。
      return `${url} を開けませんでした。公開されているか、別のサイトへ移動していないかを確かめて、もう一度登録を送ってください`;
    }
    const sdkUrl = `${issuer}/sdk.js`;
    if (hasSdkTag(html, sdkUrl, gameId)) return null;
    return `${url} の HTML に <script src="${sdkUrl}" data-game="${gameId}"></script> がありません。この行を入れて公開してから、もう一度登録を送ってください`;
  }

  return {
    async getGame(gameId: string): Promise<GameView> {
      const game = await db.query.games.findFirst({ where: eq(games.id, gameId) });
      if (!game) throw notFound('ゲーム');
      return viewGame(game);
    },

    async createGame(developerId: string, { name, url }: CreateGameInput): Promise<GameView> {
      const origin = url === undefined ? undefined : toOrigin(url);
      const game = await db.transaction(async (tx) => {
        const created = one(await tx.insert(games).values({ developerId, name }).returning());
        // ゲームの ID が決まる前なので、SDK の行はまだ無い。確かめるのは putSites の番。
        if (origin) await tx.insert(gameOrigins).values({ gameId: created.id, origin });
        return created;
      });
      return viewGame(game);
    },

    /**
     * ゲームを公開しているサイトを、送られた内容に置き換える。外したサイトは、すぐに使えなくなる。
     * 本人のサイトとまだ確かめていないものは、ここで確かめる。直したら、同じ内容をもう一度送ればよい。
     */
    async putSites(
      developerId: string,
      gameId: string,
      input: GameSitesInput,
    ): Promise<GameSitesResult> {
      const listingUrl = input.listingUrl ?? null;
      const urls = listingUrl === null ? input.sites : [...input.sites, listingUrl];
      const byOrigin = Map.groupBy(new Set(urls), toOrigin);
      const owned = and(eq(games.id, gameId), eq(games.developerId, developerId));
      if (!(await db.query.games.findFirst({ where: owned }))) throw notFound('ゲーム');

      // 一度確かめたサイトは、一時的に開けないだけで止めない。
      const known = new Map(
        (await originsOf(db, gameId)).map((row) => [row.origin, row.verifiedAt]),
      );
      const checked = await Promise.all(
        [...byOrigin].map(async ([origin, pages]) => {
          const verifiedAt = known.get(origin);
          if (verifiedAt) return { origin, verifiedAt, message: null };
          const found = await Promise.all(pages.map((url) => findProblem(url, gameId)));
          const message = found.includes(null) ? null : (found[0] ?? null);
          return { origin, verifiedAt: message === null ? new Date() : null, message };
        }),
      );

      const game = await db.transaction(async (tx) => {
        const [updated] = await tx.update(games).set({ listingUrl }).where(owned).returning();
        if (!updated) throw notFound('ゲーム');
        await tx.delete(gameOrigins).where(eq(gameOrigins.gameId, gameId));
        if (checked.length > 0) {
          await tx
            .insert(gameOrigins)
            .values(checked.map(({ origin, verifiedAt }) => ({ gameId, origin, verifiedAt })));
        }
        return updated;
      });
      const problems = checked.flatMap(({ origin, message }) =>
        message === null ? [] : [{ origin, message }],
      );
      return { ...(await viewGame(game)), problems };
    },
  };
}

/** そのサイトから、このゲームの課金を使ってよいかを確かめる。直し方も伝える。 */
export async function requireOrigin(
  { db, allowLocalhost }: Pick<CoreContext, 'db' | 'allowLocalhost'>,
  gameId: string,
  origin: string,
): Promise<void> {
  if (allowLocalhost && isLocalhost(origin)) return;
  const registered = await db.query.gameOrigins.findFirst({
    where: and(eq(gameOrigins.gameId, gameId), eq(gameOrigins.origin, origin)),
  });
  if (registered?.verifiedAt) return;
  if (registered) {
    throw new ServiceError(
      'origin_not_allowed',
      `${origin} は、ゲームの開発者のサイトとまだ確かめられていません。SDK を読み込む行を入れて公開してから、サイトの登録をもう一度送ってください`,
    );
  }
  // 登録の一覧は、よそのサイトには見せない。
  throw new ServiceError(
    'origin_not_allowed',
    `${origin} はこのゲームのサイトとして登録されていません。管理画面でゲームのサイトに追加してください`,
  );
}

function originsOf(db: Database, gameId: string) {
  return db
    .select({ origin: gameOrigins.origin, verifiedAt: gameOrigins.verifiedAt })
    .from(gameOrigins)
    .where(eq(gameOrigins.gameId, gameId))
    .orderBy(asc(gameOrigins.origin));
}

function toOrigin(url: string): string {
  const { origin, protocol } = new URL(url);
  // 暗号化されていないページは途中で書き換えられるので、手元での開発だけに使わせる。
  if (protocol !== 'https:' && !isLocalhost(origin)) {
    throw new ServiceError('invalid_request', `${origin} は https で公開してください`);
  }
  return origin;
}

function isLocalhost(origin: string): boolean {
  if (!URL.canParse(origin)) return false;
  const { hostname, protocol } = new URL(origin);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
  return protocol === 'http:' && (local || hostname.endsWith('.localhost'));
}

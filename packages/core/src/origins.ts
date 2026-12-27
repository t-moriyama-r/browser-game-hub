import { and, asc, eq } from 'drizzle-orm';
import type { CreateGameInput, GameSitesInput, GameView } from '@game-api/contracts';
import { schema, type Database, type Transaction } from '@game-api/db';
import type { CoreContext } from './context.ts';
import { ServiceError, notFound, one } from './errors.ts';

const { gameOrigins, games } = schema;

export function originService({ db }: CoreContext) {
  async function viewGame(game: typeof games.$inferSelect): Promise<GameView> {
    const { id, name, status, listingUrl } = game;
    return { id, name, status, listingUrl, origins: await originsOf(db, id) };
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
        if (origin) await tx.insert(gameOrigins).values({ gameId: created.id, origin });
        return created;
      });
      return viewGame(game);
    },

    /** ゲームを公開しているサイトを、送られた内容に置き換える。外したサイトは、すぐに使えなくなる。 */
    async putSites(developerId: string, gameId: string, input: GameSitesInput): Promise<GameView> {
      const listingUrl = input.listingUrl ?? null;
      const urls = listingUrl === null ? input.sites : [...input.sites, listingUrl];
      const origins = [...new Set(urls.map(toOrigin))];
      const game = await db.transaction(async (tx) => {
        const [updated] = await tx
          .update(games)
          .set({ listingUrl })
          .where(and(eq(games.id, gameId), eq(games.developerId, developerId)))
          .returning();
        if (!updated) throw notFound('ゲーム');
        await tx.delete(gameOrigins).where(eq(gameOrigins.gameId, gameId));
        if (origins.length > 0) {
          await tx.insert(gameOrigins).values(origins.map((origin) => ({ gameId, origin })));
        }
        return updated;
      });
      return viewGame(game);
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
  if (registered) return;
  // 登録の一覧は、よそのサイトには見せない。
  throw new ServiceError(
    'origin_not_allowed',
    `${origin} はこのゲームのサイトとして登録されていません。管理画面でゲームのサイトに追加してください`,
  );
}

async function originsOf(db: Database | Transaction, gameId: string): Promise<string[]> {
  const rows = await db
    .select({ origin: gameOrigins.origin })
    .from(gameOrigins)
    .where(eq(gameOrigins.gameId, gameId))
    .orderBy(asc(gameOrigins.origin));
  return rows.map((r) => r.origin);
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

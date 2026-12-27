import { and, desc, eq, isNull, lt, or, sql } from 'drizzle-orm';
import type {
  ConnectionView,
  HistoryView,
  MeView,
  PlayerView,
  UpdateMeInput,
} from '@game-api/contracts';
import { schema, type Database, type Transaction } from '@game-api/db';
import type { CoreContext } from './context.ts';
import { ServiceError, notFound } from './errors.ts';
import { requireActiveGame } from './players.ts';

const {
  games,
  orders,
  players,
  products,
  productVersions,
  userAccounts,
  users,
  userSessions,
  verifications,
} = schema;

type User = typeof users.$inferSelect;

const HISTORY_PAGE = 50;

export function memberService({ db }: CoreContext) {
  return {
    /** ログインの部品が確かめた番号でも、停止や退会のあとなら断る。 */
    requireMember: (userId: string) => requireMember(db, userId),

    async getMe(userId: string): Promise<MeView> {
      return viewMe(await requireMember(db, userId));
    },

    async updateMe(userId: string, { name, birthDate }: UpdateMeInput): Promise<MeView> {
      const user = await db.transaction(async (tx) => {
        const current = await lockMember(tx, userId);
        if (birthDate !== undefined && birthDate !== current.birthDate) {
          // 年齢の確認を、後から書き換えて通れないようにする。
          if (current.birthDate) {
            throw new ServiceError('conflict', '生年月日は変えられません。間違えたときは運営へ');
          }
          if (birthDate < '1900-01-01' || birthDate > today()) {
            throw new ServiceError('invalid_request', '生年月日が正しくありません');
          }
        }
        const changes = {
          ...(name === undefined ? {} : { name }),
          ...(birthDate === undefined ? {} : { birthDate }),
          updatedAt: new Date(),
        };
        await tx.update(users).set(changes).where(eq(users.id, userId));
        return { ...current, ...changes };
      });
      return viewMe(user);
    },

    /**
     * 退会。名前、メール、生年月日、ログインの方法を消す。
     * 注文、コイン、台帳は、誰のものか分からない番号だけで残すので、お金の記録は合ったままになる。
     */
    async deleteMe(userId: string): Promise<void> {
      await db.transaction(async (tx) => {
        const { email } = await lockMember(tx, userId);
        const now = new Date();
        await tx
          .update(users)
          .set({
            ...{ name: '', email: null, emailVerified: false, birthDate: null },
            ...{ deletedAt: now, updatedAt: now },
          })
          .where(eq(users.id, userId));
        await tx.delete(userAccounts).where(eq(userAccounts.userId, userId));
        await tx.delete(userSessions).where(eq(userSessions.userId, userId));
        if (email) {
          // 番号の控えは「種類-otp-メールアドレス」という名前で残っている。
          await tx
            .delete(verifications)
            .where(
              sql`right(${verifications.identifier}, length(${email}::text)) = ${email}::text`,
            );
        }
        await tx
          .update(players)
          .set({ disconnectedAt: now })
          .where(and(eq(players.userId, userId), isNull(players.disconnectedAt)));
        await tx
          .update(orders)
          .set({ status: 'canceled' })
          .where(and(eq(orders.userId, userId), eq(orders.status, 'created')));
      });
    },

    /** 運営による会員の停止と再開。止めると、ログインもゲームのトークンもすぐに使えなくなる。 */
    async setMemberStatus(userId: string, status: 'active' | 'suspended'): Promise<void> {
      await db.transaction(async (tx) => {
        const updated = await tx
          .update(users)
          .set({ status })
          .where(and(eq(users.id, userId), isNull(users.deletedAt)))
          .returning({ id: users.id });
        if (updated.length === 0) throw notFound('会員');
        if (status === 'suspended') {
          await tx.delete(userSessions).where(eq(userSessions.userId, userId));
        }
      });
    },

    /** 運営による購入だけの停止と再開。 */
    async setPurchasesBlocked(userId: string, blocked: boolean): Promise<void> {
      const updated = await db
        .update(users)
        .set({ purchasesBlockedAt: blocked ? new Date() : null })
        .where(and(eq(users.id, userId), isNull(users.deletedAt)))
        .returning({ id: users.id });
      if (updated.length === 0) throw notFound('会員');
    },

    /** 本人が「つないで続ける」を押した記録。ここから、ニックネームと専用の番号をゲームに渡せる。 */
    async connect(userId: string, gameId: string): Promise<void> {
      const { name } = await requireMember(db, userId);
      if (!name) throw new ServiceError('nickname_required', 'ニックネームを決めてください');
      await requireActiveGame(db, gameId);
      await db
        .insert(players)
        .values({ gameId, userId })
        .onConflictDoUpdate({
          target: [players.gameId, players.userId],
          set: { consentedAt: new Date(), disconnectedAt: null },
          setWhere: sql`${players.disconnectedAt} is not null`,
        });
    },

    /** ゲームとの連携を外す。持ち物は残り、つなぎ直すと同じ番号で元に戻る。 */
    async disconnect(userId: string, gameId: string): Promise<void> {
      const updated = await db
        .update(players)
        .set({ disconnectedAt: new Date() })
        .where(
          and(
            eq(players.userId, userId),
            eq(players.gameId, gameId),
            isNull(players.disconnectedAt),
          ),
        )
        .returning({ id: players.id });
      if (updated.length === 0) throw notFound('つないだゲーム');
    },

    async listConnections(userId: string): Promise<ConnectionView[]> {
      const rows = await db
        .select({ id: games.id, name: games.name, consentedAt: players.consentedAt })
        .from(players)
        .innerJoin(games, eq(games.id, players.gameId))
        .where(and(eq(players.userId, userId), isNull(players.disconnectedAt)))
        .orderBy(desc(players.consentedAt));
      return rows.map(({ id, name, consentedAt }) => ({
        game: { id, name },
        connectedAt: consentedAt.toISOString(),
      }));
    },

    /** ゲームに渡してよいもののすべて。メール、生年月日、ほかのゲームのことは入れない。 */
    async getPlayer(playerId: string): Promise<PlayerView> {
      const [player] = await db
        .select({ id: players.id, name: users.name })
        .from(players)
        .innerJoin(users, eq(users.id, players.userId))
        .where(eq(players.id, playerId));
      if (!player) throw notFound('プレイヤー');
      return player;
    },

    /** 全ゲームの購入履歴。before には、前のページの next を渡す。 */
    async listHistory(userId: string, before?: string): Promise<HistoryView> {
      const rows = await db
        .select({ order: orders, version: productVersions, game: games })
        .from(orders)
        .leftJoin(productVersions, eq(productVersions.id, orders.productVersionId))
        .leftJoin(products, eq(products.id, productVersions.productId))
        .leftJoin(games, eq(games.id, products.gameId))
        .where(and(eq(orders.userId, userId), before ? olderThan(before) : undefined))
        .orderBy(desc(orders.createdAt), desc(orders.id))
        .limit(HISTORY_PAGE + 1);
      const page = rows.slice(0, HISTORY_PAGE);
      return {
        orders: page.map(({ order, version, game }) => ({
          ...{ id: order.id, kind: order.kind, game: game && { id: game.id, name: game.name } },
          name: version?.name ?? `コイン ${order.coins}枚`,
          ...{ draws: order.draws, amount: order.amount, currency: order.currency },
          ...{ payWith: order.payWith, coins: order.coins, status: order.status },
          createdAt: order.createdAt.toISOString(),
        })),
        next: rows.length > HISTORY_PAGE ? (page.at(-1)?.order.id ?? null) : null,
      };
    },
  };
}

/** 同じ時刻の注文があっても、抜けも重なりもしないように、番号まで含めて比べる。 */
function olderThan(orderId: string) {
  const at = sql`(select o.created_at from ${orders} o where o.id = ${orderId})`;
  return or(lt(orders.createdAt, at), and(eq(orders.createdAt, at), lt(orders.id, orderId)));
}

export async function requireMember(db: Database | Transaction, userId: string): Promise<User> {
  return checkMember(await db.query.users.findFirst({ where: eq(users.id, userId) }));
}

/** 買ってよい会員か。ゲームや商品に関係なく、会員1人ずつに決まることをまとめて見る。 */
export async function requireBuyer(
  db: Database | Transaction,
  { minimumAge }: Pick<CoreContext, 'minimumAge'>,
  userId: string,
): Promise<void> {
  const { purchasesBlockedAt, birthDate } = await requireMember(db, userId);
  // 申し立ての結果が出るまでは買えない。勝てば、そのまま買えるように戻る。
  const disputed = await db.query.orders.findFirst({
    columns: { id: true },
    where: and(eq(orders.userId, userId), eq(orders.status, 'disputed')),
  });
  if (purchasesBlockedAt || disputed) {
    throw new ServiceError(
      'purchase_not_allowed',
      'このアカウントでの購入を止めています。運営へお問い合わせください',
    );
  }
  if (minimumAge === null) return;
  if (!birthDate) throw new ServiceError('birth_date_required', '生年月日を入れてください');
  if (ageOn(today(), birthDate) < minimumAge) {
    throw new ServiceError('purchase_not_allowed', `購入できるのは${minimumAge}歳からです`);
  }
}

async function lockMember(tx: Transaction, userId: string): Promise<User> {
  const [user] = await tx.select().from(users).where(eq(users.id, userId)).for('no key update');
  return checkMember(user);
}

function checkMember(user: User | undefined): User {
  if (!user || user.deletedAt) throw new ServiceError('unauthorized', 'ログインしてください');
  if (user.status !== 'active') {
    throw new ServiceError('forbidden', 'このアカウントは停止しています');
  }
  return user;
}

const viewMe = ({ name, email, birthDate, createdAt }: User): MeView => ({
  ...{ name: name || null, email, birthDate },
  createdAt: createdAt.toISOString(),
});

/** 日本の今日の日付(YYYY-MM-DD)。 */
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date());

function ageOn(date: string, birthDate: string): number {
  const years = Number(date.slice(0, 4)) - Number(birthDate.slice(0, 4));
  return date.slice(5) < birthDate.slice(5) ? years - 1 : years;
}

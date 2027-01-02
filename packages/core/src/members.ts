import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  ne,
  or,
  sql,
  type SQL,
  notInArray,
} from 'drizzle-orm';
import {
  isSettled,
  type ConnectionView,
  type HistoryItem,
  type HistoryView,
  type MeView,
  type SignInProvider,
  type UpdateMeInput,
} from '@game-api/contracts';
import {
  retryDeadlock,
  isTaken,
  BY_CODE,
  schema,
  takeLimit,
  type Database,
  type Limit,
  type Transaction,
} from '@game-api/db';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import { monthStart, today } from './calendar.ts';
import { canReport } from './reports.ts';
import { mayBePaid } from './checkouts.ts';
import type { CoreContext } from './context.ts';
import { ServiceError, notFound } from './errors.ts';
import { closeForLeaver, endElsewhere } from './card-holds.ts';
import { DELIVERED, isBoughtSince, statusFor } from './order-state.ts';
import { usableGrant } from './items.ts';
import { postEmailChange, postSignInChange } from './mails.ts';
import { requireVisit } from './origins.ts';
import { requireActiveGame } from './players.ts';
import { isSlowRefund } from './refunds.ts';
import { dropSavedCard, forgetCardBrowsers } from './saved-cards.ts';
import { closeDeveloper } from './sellers.ts';
import { askFor, askToCloseCheckouts } from './errands.ts';

const {
  developerPasskeys,
  developers,
  developerTokens,
  gameOrigins,
  games,
  itemGrants,
  itemReports,
  items,
  mails,
  orders,
  payoutAccounts,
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
/** SSO だけで入った人が、すべての端末でログアウトできる回数。どの方法で入っても、合わせて数える。 */
const SIGN_OUTS_BY_SSO: Limit = { max: 5, seconds: 24 * 60 * 60 };

export function memberService(context: CoreContext) {
  const { db } = context;
  return {
    /** ログインの部品が確かめた番号でも、停止や退会のあとなら断る。 */
    requireMember: (userId: string) => requireMember(db, userId),

    async getMe(userId: string): Promise<MeView> {
      return viewMe(db, await requireMember(db, userId));
    },

    /** 生年月日は一度だけ入れられる。年齢の確認を、後から書き換えて通れないようにする。 */
    async updateMe(userId: string, { birthDate }: UpdateMeInput): Promise<MeView> {
      const user = await db.transaction(async (tx) => {
        const current = await lockMember(tx, userId);
        if (birthDate === current.birthDate) return current;
        if (current.birthDate) {
          throw new ServiceError('conflict', {
            ja: '生年月日は変更できません。間違えたときは運営にお問い合わせください',
            en: 'Your date of birth cannot be changed. If it is wrong, please contact support',
          });
        }
        if (birthDate < '1900-01-01' || birthDate > today()) {
          throw new ServiceError('invalid_request', {
            ja: '生年月日が正しくありません',
            en: 'The date of birth is not valid',
          });
        }
        await tx
          .update(users)
          .set({ birthDate, updatedAt: new Date() })
          .where(eq(users.id, userId));
        return { ...current, birthDate };
      });
      return viewMe(db, user);
    },

    /**
     * 退会。メール、生年月日、ログインの方法を消す。
     * 注文と台帳は、誰のものか分からない番号だけで残すので、お金の記録は合ったままになる。
     * recheck は、本人かどうかの確かめ直し。断るわけを返すと、間違えた回数だけを残して、何も消さない。
     */
    async deleteMe(
      userId: string,
      recheck?: (tx: Transaction, email: string | null) => Promise<ServiceError | null>,
    ): Promise<void> {
      // 支払いや返金の知らせは、注文、会員の順に押さえる。ここは逆の順なので、待ち合ったらやり直す。
      // 知らせの側が止められたときは、列からもう一度動く。
      const refused = await retryDeadlock(db, async (tx) => {
        const dropCodes = await holdCodes(tx, userId);
        const member = await lockMember(tx, userId);
        const reason = await recheck?.(tx, member.email);
        if (reason) return reason;
        await dropCodes();
        const now = new Date();
        await tx.delete(userAccounts).where(eq(userAccounts.userId, userId));
        await tx.delete(userSessions).where(eq(userSessions.userId, userId));
        // 開発者なら販売もやめる。もうログインできないので、本人には止められなくなる。
        // もう販売をやめている人の行も、ここで押さえる。パスキーの登録と重なると、消し残りが出る。
        const [developer] = await tx
          .select({ id: developers.id })
          .from(developers)
          .where(eq(developers.userId, userId))
          .for('no key update');
        if (developer) {
          await closeDeveloper(tx, { developerId: developer.id }, true);
          const mine = eq(payoutAccounts.developerId, developer.id);
          await tx.update(payoutAccounts).set({ bankHolder: null }).where(mine);
          // 知らない口座に替わっている分は、運営が見るまで止めておく。
          await tx
            .update(payoutAccounts)
            .set({ bankChange: null, bankChangeSince: null })
            .where(and(mine, notInArray(payoutAccounts.bankChange, ['held', 'reopened'])));
          for (const table of [developerPasskeys, developerTokens])
            await tx.delete(table).where(eq(table.developerId, developer.id));
        }
        // 会員の行は、開発者の分のあとで押さえる。口座の知らせやパスキーの登録と、逆の順にしない。
        await tx
          .update(users)
          .set({
            ...{ email: null, emailVerified: false, birthDate: null },
            ...{ deletedAt: now, updatedAt: now },
          })
          .where(eq(users.id, userId));
        await dropSavedCard(tx, userId);
        await tx
          .update(mails)
          .set({ sendTo: null })
          .where(and(eq(mails.userId, userId), isNotNull(mails.sendTo)));
        const mine = eq(orders.userId, userId);
        await tx
          .update(orders)
          .set({ status: 'canceled' })
          .where(and(mine, eq(orders.status, 'created')));
        await closeForLeaver(tx, userId);
        await forgetBrowserMarks(tx, userId);
        // 決まっていない顧客が残っていれば、退会した人の分として外す。
        askFor('saved_cards');
        askToCloseCheckouts();
        await tx
          .update(players)
          .set({ disconnectedAt: now })
          .where(and(eq(players.userId, userId), isNull(players.disconnectedAt)));
        askFor('marks');
        return null;
      });
      if (refused) throw refused;
    },

    /** 運営による会員の停止と再開。止めると、ログインもゲームのトークンもすぐに使えなくなる。 */
    async setMemberStatus(
      userId: string,
      status: 'active' | 'suspended',
      by: OperatorAction,
    ): Promise<void> {
      await db.transaction(async (tx) => {
        const updated = await tx
          .update(users)
          .set({ status })
          .where(and(eq(users.id, userId), isNull(users.deletedAt)))
          .returning({ id: users.id });
        if (updated.length === 0) throw notFound('会員');
        askFor('marks');
        if (status === 'suspended') {
          await tx.delete(userSessions).where(eq(userSessions.userId, userId));
        }
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'member.status_changed', subjectId: userId },
          detail: { status, reason: by.reason },
        });
      });
    },

    /** 運営による購入だけの停止と再開。 */
    async setPurchasesBlocked(userId: string, blocked: boolean, by: OperatorAction): Promise<void> {
      await db.transaction(async (tx) => {
        const updated = await tx
          .update(users)
          .set({ purchasesBlockedAt: blocked ? new Date() : null })
          .where(and(eq(users.id, userId), isNull(users.deletedAt)))
          .returning({ id: users.id });
        if (updated.length === 0) throw notFound('会員');
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'member.purchases_blocked', subjectId: userId },
          detail: { blocked, reason: by.reason },
        });
      });
    },

    /**
     * つないだログイン方法を外す。相手のサービスは開かず、その場で切り離す。
     * その方法で入った人を残さないように、session のほかのログインと、ゲームに渡したトークンも切る。
     */
    async unlink(
      userId: string,
      {
        link,
        session,
        browser = null,
      }: { link: string; session: string | null; browser?: string | null },
      recheck: (tx: Transaction, email: string | null) => Promise<ServiceError | null>,
    ): Promise<void> {
      const refused = await db.transaction(async (tx) => {
        const member = await lockMember(tx, userId);
        const mine = and(eq(userAccounts.id, link), eq(userAccounts.userId, userId));
        const [found] = await tx.select().from(userAccounts).where(mine);
        if (!found) return notFound('ログイン方法');
        const reason = await recheck(tx, member.email);
        if (reason) return reason;
        await tx.delete(userAccounts).where(mine);
        await signOut(tx, userId, session);
        await forgetCardBrowsers(tx, userId, browser);
        await postSignInChange(tx, 'unlinked', userId, found.provider as SignInProvider);
        return null;
      });
      if (refused) throw refused;
    },

    /**
     * 登録したメールアドレスを、recheck が確かめたアドレスに変える。つないだログイン方法は残す。
     * 前のアドレスを知る人を残さないように、外すときと同じものを切り、残したカードも消す。元には戻せない。
     */
    async changeEmail(
      userId: string,
      session: string | null,
      recheck: (
        tx: Transaction,
        email: string | null,
      ) => Promise<{ to: string } | { refused: ServiceError }>,
    ): Promise<void> {
      const work = retryDeadlock(db, async (tx) => {
        const dropCodes = await holdCodes(tx, userId);
        const { email: before } = await lockMember(tx, userId);
        const found = await recheck(tx, before);
        if ('refused' in found) return found.refused;
        const { to } = found;
        // 番号が2つとも合うまでは、ほかの会員が使っていることを言わない。
        if ((await tx.$count(users, eq(users.email, to))) > 0) return emailTaken();
        await dropCodes();
        // アドレスを書き換えると、会員の行を強く押さえる。退会と同じく、開発者の行を先に押さえる。
        await tx
          .select({ id: developers.id })
          .from(developers)
          .where(eq(developers.userId, userId))
          .for('no key update');
        await tx
          .update(users)
          .set({ email: to, emailVerified: true, mailBlockedAt: null, updatedAt: new Date() })
          .where(eq(users.id, userId));
        await signOut(tx, userId, session);
        await dropSavedCard(tx, userId);
        // 払い終える途中のカードも残さない。注文、枠の順に押さえる。
        await forgetBrowserMarks(tx, userId);
        await endElsewhere(tx, userId, null);
        if (before !== null) await postEmailChange(tx, userId, before);
        return null;
      });
      const refused = await work.catch((error: unknown) => {
        // 同じときに、ほかの会員がこのアドレスになった。
        if (isTaken(error)) return emailTaken();
        throw error;
      });
      if (refused) throw refused;
    },

    /** すべての端末でログアウトする。ゲームに渡したトークンも、残らず使えなくなる。連携と持ち物はそのまま。 */
    async signOutEverywhere(
      userId: string,
      /** 押した人のログイン。SSO だけで入った人の分は、数える。 */
      by: { id?: string; openedBy: string | null } = { openedBy: BY_CODE },
      /** 押したブラウザの、残したカードの印。 */
      browser: string | null = null,
    ): Promise<void> {
      // 限りがないと、だれかがつないだ SSO から押し続けられて、本人がその SSO を外す間もなくなる。
      if (
        by.openedBy !== BY_CODE &&
        !(await takeLimit(db, `sign-outs:${userId}`, SIGN_OUTS_BY_SSO))
      )
        throw new ServiceError('too_many_requests', {
          ja: 'ログアウトの回数が上限に達しました。ログアウトし、メールの確認コードでログインし直すと、もう一度できます',
          en: 'You have signed out on all devices too many times. Sign out and sign in again with a code sent to your email, and you can do it again',
        });
      await db.transaction(async (tx) => {
        await lockMember(tx, userId);
        // 会員の行を待つ間に、先に押した分で消えていることがある。続けると、同時に押した数だけ、新しい印がもらえる。
        const isIn =
          by.id === undefined || (await tx.$count(userSessions, eq(userSessions.id, by.id)));
        if (!isIn)
          throw new ServiceError('unauthorized', {
            ja: 'ログインしてください',
            en: 'Please sign in',
          });
        await signOut(tx, userId);
        await forgetCardBrowsers(tx, userId, browser);
      });
    },

    /** 返金していない、本当の購入があるか。返金を受け付けたものは、数えない。 */
    async hasBought(userId: string, tx: Database | Transaction = db): Promise<boolean> {
      const bought = await tx.query.orders.findFirst({
        columns: { id: true },
        where: and(
          ...[eq(orders.userId, userId), inArray(orders.status, DELIVERED)],
          eq(orders.isTest, false),
          isNull(orders.refundRequestedAt),
        ),
      });
      return bought !== undefined;
    },

    /** 本人が「つないで続ける」を押した記録。ここから、このゲーム専用の番号をゲームに渡せる。 */
    async connect(userId: string, gameId: string, origin: string): Promise<void> {
      await requireMember(db, userId);
      await requireActiveGame(db, gameId);
      const { isTest } = await requireVisit(context, { gameId, origin, userId });
      await db
        .insert(players)
        .values({ gameId, userId, isTest })
        .onConflictDoUpdate({
          target: [players.gameId, players.userId, players.isTest],
          set: { consentedAt: new Date(), disconnectedAt: null },
          setWhere: sql`${players.disconnectedAt} is not null`,
        });
    },

    /** ゲームとの連携を外す。持ち物は残り、つなぎ直すと同じ番号で元に戻る。 */
    async disconnect(userId: string, gameId: string): Promise<void> {
      const updated = await db
        .update(players)
        .set({ disconnectedAt: new Date(), tokensValidFrom: nextMoment() })
        .where(
          and(
            eq(players.userId, userId),
            eq(players.gameId, gameId),
            isNull(players.disconnectedAt),
          ),
        )
        .returning({ id: players.id });
      if (updated.length === 0) throw notFound('連携中のゲーム');
      askFor('marks');
    },

    /** つないだゲームと、使える持ち物。連携を外しても、持ち物が残っていれば、使えなくなる前に見せられるように出す。 */
    async listConnections(userId: string): Promise<ConnectionView[]> {
      const mine = await db
        .select({ player: players, name: games.name })
        .from(players)
        .innerJoin(games, eq(games.id, players.gameId))
        .where(eq(players.userId, userId))
        .orderBy(desc(players.consentedAt));
      const owned = await db
        .select({
          ...{ gameId: players.gameId, name: items.name },
          count: sql`sum(${itemGrants.remaining})`.mapWith(Number),
        })
        .from(itemGrants)
        .innerJoin(items, eq(items.id, itemGrants.itemId))
        .innerJoin(players, eq(players.id, itemGrants.playerId))
        .where(and(eq(players.userId, userId), eq(players.isTest, false), usableGrant))
        .groupBy(players.gameId, items.id)
        .orderBy(asc(items.key));
      const byGame = Map.groupBy(owned, ({ gameId }) => gameId);
      const ids = mine.map(({ player }) => player.gameId);
      // 運営が止めたゲームと、危険なサイトの一覧に載ったゲームのページには、案内しない。
      const pages = await db
        .select(getTableColumns(gameOrigins))
        .from(gameOrigins)
        .innerJoin(games, and(eq(games.id, gameOrigins.gameId), eq(games.status, 'active')))
        .where(
          and(
            ...[inArray(gameOrigins.gameId, ids), isNotNull(gameOrigins.verifiedAt)],
            isNull(games.listedSite),
          ),
        )
        .orderBy(asc(gameOrigins.createdAt));
      const urlsOf = Map.groupBy(pages, ({ gameId }) => gameId);
      // 開発者には、試すときと公開したときの2つの連携がある。外すと両方とも外れるので、1つに見せる。
      return [...Map.groupBy(mine, ({ player }) => player.gameId)].flatMap(([id, rows]) => {
        const connected = rows.find(({ player }) => player.disconnectedAt === null);
        const own = (byGame.get(id) ?? []).map(({ name, count }) => ({ name, count }));
        if (!connected && own.length === 0) return [];
        return {
          game: {
            ...{ id, name: rows[0]?.name ?? '' },
            urls: (urlsOf.get(id) ?? []).map(({ url }) => url),
          },
          connectedAt: connected?.player.consentedAt.toISOString() ?? null,
          items: own,
        };
      });
    },

    /** 全ゲームの購入履歴。before には、前のページの next を渡す。お金の動かないテスト購入は出さない。 */
    async listHistory(userId: string, before?: string): Promise<HistoryView> {
      const rows = await db
        .select({ order: orders, version: productVersions, game: games, report: itemReports })
        .from(orders)
        .leftJoin(itemReports, eq(itemReports.orderId, orders.id))
        .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
        .innerJoin(products, eq(products.id, productVersions.productId))
        .innerJoin(games, eq(games.id, products.gameId))
        .where(
          and(
            ...[eq(orders.userId, userId), eq(orders.isTest, false)],
            before ? olderThan(before) : undefined,
          ),
        )
        .orderBy(desc(orders.createdAt), desc(orders.id))
        .limit(HISTORY_PAGE + 1);
      const page = rows.slice(0, HISTORY_PAGE);
      return {
        orders: page.map(({ order, version, game, report }) => ({
          ...{ id: order.id, name: version.name, game: { id: game.id, name: game.name } },
          ...{ draws: order.draws, amount: order.amount, currency: order.currency },
          ...{ status: statusFor(order), refused: order.refusedReason },
          report:
            DELIVERED.includes(order.status) && (context.checks || order.refundRequestedAt)
              ? reportState(order, report?.status ?? null)
              : null,
          createdAt: order.createdAt.toISOString(),
        })),
        next: rows.length > HISTORY_PAGE ? (page.at(-1)?.order.id ?? null) : null,
      };
    },
  };
}

const emailTaken = () =>
  new ServiceError('conflict', {
    ja: 'このアドレスは使えません。別のアドレスを入れてください',
    en: 'This address cannot be used. Please enter a different one',
  });

/**
 * この会員のアドレスに送った確認コードの控えを押さえ、消す関数を返す。控えには、入れたアドレスが入っている。
 * 番号を確かめる処理は控え、会員の順に押さえるので、会員の行を押さえる前に呼び、押さえたあとで消す。
 */
async function holdCodes(tx: Transaction, userId: string): Promise<() => Promise<void>> {
  const { email } = await requireMember(tx, userId);
  const written = JSON.stringify({ email }).slice(1, -1);
  const isMine = (...kinds: string[]) =>
    and(
      or(...kinds.map((kind) => like(verifications.identifier, `${kind}:%`))),
      sql`strpos(${verifications.value}, ${written}) > 0`,
    );
  const held = await tx
    .select({ id: verifications.id })
    .from(verifications)
    .where(isMine('login', 'linking'))
    .orderBy(verifications.id)
    .for('update');
  return async () => {
    // 会員のあとに押さえると、番号を確かめる処理と待ち合う。ここまでに増えた控えは消さず、期限の片付けに任せる。
    const ids = held.map(({ id }) => id);
    await tx
      .delete(verifications)
      .where(
        or(inArray(verifications.id, ids), isMine('leaving', 'unlinking', 'card', 'changing')),
      );
  };
}

/** 注文に付けた、ブラウザの印を消す。印のない注文のカードは、残すと選んでいても残さない。 */
const forgetBrowserMarks = (tx: Transaction, userId: string) =>
  tx
    .update(orders)
    .set({ browserMark: null })
    .where(and(eq(orders.userId, userId), isNotNull(orders.browserMark)));

/** kept のほかのログインと、ゲームに渡したトークンを切り、どのブラウザも初めて使うものにする。 */
async function signOut(tx: Transaction, userId: string, kept: string | null = null) {
  const others = kept === null ? undefined : ne(userSessions.id, kept);
  await tx.delete(userSessions).where(and(eq(userSessions.userId, userId), others));
  await tx.update(users).set({ devicesForgottenAt: new Date() }).where(eq(users.id, userId));
  await tx.update(players).set({ tokensValidFrom: nextMoment() }).where(eq(players.userId, userId));
  askFor('marks');
}

/** 購入履歴に出す、「使えない」の状態。 */
function reportState(
  order: typeof orders.$inferSelect,
  status: (typeof itemReports.$inferSelect)['status'] | null,
): HistoryItem['report'] {
  if (order.refundRequestedAt) return isSlowRefund(order) ? 'refund_late' : 'refunding';
  if (status === 'refunded') return 'refunding';
  return status ?? (canReport(order) ? 'available' : null);
}

/** 同じ時刻の注文があっても、抜けも重なりもしないように、番号まで含めて比べる。 */
function olderThan(orderId: string) {
  const at = sql`(select o.created_at from ${orders} o where o.id = ${orderId})`;
  return or(lt(orders.createdAt, at), and(eq(orders.createdAt, at), lt(orders.id, orderId)));
}

export async function requireMember(db: Database | Transaction, userId: string): Promise<User> {
  return checkMember(await db.query.users.findFirst({ where: eq(users.id, userId) }));
}

/**
 * 買ってよい会員か。ゲームや商品に関係なく、会員1人ずつに決まることをまとめて見る。
 * charge は、これから払う注文。
 */
export async function requireBuyer(
  db: Database | Transaction,
  { minimumAge, monthlyLimit }: Pick<CoreContext, 'minimumAge' | 'monthlyLimit'>,
  userId: string,
  charge: { amount: number; orderId?: string },
): Promise<void> {
  const { birthDate } = await requireUnblocked(db, userId);
  if (minimumAge !== null) {
    if (!birthDate)
      throw new ServiceError('birth_date_required', {
        ja: '生年月日を入力してください',
        en: 'Please enter your date of birth',
      });
    if (ageOn(today(), birthDate) < minimumAge) {
      throw new ServiceError('purchase_not_allowed', {
        ja: `購入できるのは${minimumAge}歳以上の方です`,
        en: `You must be at least ${minimumAge} years old to buy`,
      });
    }
  }
  if (monthlyLimit === null) return;
  const spent = await spentThisMonth(
    db,
    userId,
    or(isBoughtSince(monthStart()), mayBePaid(charge.orderId)),
  );
  if (spent + charge.amount > monthlyLimit) {
    throw new MonthlyLimitError(monthlyLimit, spent, charge.amount);
  }
}

/** 1か月に使える上限を超える。開いたままの画面を閉じれば、買えることがある。 */
export class MonthlyLimitError extends ServiceError {
  /** 買おうとした額。 */
  readonly amount: number;

  constructor(monthlyLimit: number, spent: number, amount: number) {
    super(
      'purchase_not_allowed',
      {
        ja: `1か月に使える上限(${monthlyLimit.toLocaleString('ja-JP')}円)を超えるため、購入できません。今月はこれまでに${spent.toLocaleString('ja-JP')}円です`,
        en: `This would go over the monthly spending limit (JPY ${monthlyLimit.toLocaleString('en')}), so you cannot buy it. You have spent JPY ${spent.toLocaleString('en')} this month`,
      },
      { monthlyLimit, spent },
    );
    this.amount = amount;
  }
}

/** 購入を止められていない会員。 */
export async function requireUnblocked(db: Database | Transaction, userId: string): Promise<User> {
  const user = await requireMember(db, userId);
  // 申し立ての結果が出るまでは買えない。勝てば、そのまま買えるように戻る。
  const disputed = await db.query.orders.findFirst({
    columns: { id: true },
    where: and(eq(orders.userId, userId), eq(orders.status, 'disputed')),
  });
  if (user.purchasesBlockedAt || disputed) {
    throw new ServiceError('purchase_not_allowed', {
      ja: 'このアカウントでの購入を停止しています。運営にお問い合わせください',
      en: 'Purchases on this account are paused. Please contact support',
    });
  }
  return user;
}

/** 払い終えた注文だけで、月の上限を超えるか。amount は、まだ数えていない1件の額。 */
export async function isOverMonthlyLimit(
  tx: Database | Transaction,
  { monthlyLimit }: Pick<CoreContext, 'monthlyLimit'>,
  { userId, amount }: { userId: string; amount: number },
): Promise<boolean> {
  if (monthlyLimit === null) return false;
  return (await spentThisMonth(tx, userId, isBoughtSince(monthStart()))) + amount > monthlyLimit;
}

/** 今月、あといくら使えるか。払っている途中の画面の分も引く。 */
export async function leftThisMonth(
  db: Database,
  { monthlyLimit }: Pick<CoreContext, 'monthlyLimit'>,
  userId: string,
): Promise<number> {
  if (monthlyLimit === null) return Infinity;
  return (
    monthlyLimit - (await spentThisMonth(db, userId, or(isBoughtSince(monthStart()), mayBePaid())))
  );
}

/** 日本の暦の今月に使った額。返金した分は入れない。まだ払っていない注文を入れるかは、呼び出し側が選ぶ。 */
async function spentThisMonth(
  db: Database | Transaction,
  userId: string,
  counted: SQL | undefined,
): Promise<number> {
  const [row] = await db
    .select({ total: sql`coalesce(sum(${orders.amount}), 0)`.mapWith(Number) })
    .from(orders)
    .where(and(eq(orders.userId, userId), eq(orders.isTest, false), counted));
  return row?.total ?? 0;
}

/** いまより前に作られたトークンを、同じミリ秒のものまで含めて断るための時刻。 */
const nextMoment = () => new Date(Date.now() + 1);

/** 同じ会員への操作を順番に行う。購入の合計を数える間に、別の購入が割り込まないようにもする。 */
export async function lockMember(tx: Transaction, userId: string): Promise<User> {
  const [user] = await tx.select().from(users).where(eq(users.id, userId)).for('no key update');
  return checkMember(user);
}

function checkMember(user: User | undefined): User {
  if (!user || user.deletedAt)
    throw new ServiceError('unauthorized', { ja: 'ログインしてください', en: 'Please sign in' });
  if (user.status !== 'active') {
    throw new ServiceError('forbidden', {
      ja: 'このアカウントは停止しています',
      en: 'This account is suspended',
    });
  }
  return user;
}

async function viewMe(db: Database, { id, email, birthDate, createdAt }: User): Promise<MeView> {
  const isDeveloper = (await db.$count(developers, eq(developers.userId, id))) > 0;
  const linked = await db
    .select()
    .from(userAccounts)
    .where(eq(userAccounts.userId, id))
    .orderBy(asc(userAccounts.createdAt));
  return {
    ...{ email, birthDate, isDeveloper },
    createdAt: createdAt.toISOString(),
    linked: linked.map((one) => ({
      ...{ id: one.id, provider: one.provider as SignInProvider },
      since: one.createdAt.toISOString(),
      isSettled: isSettled(one.createdAt),
    })),
  };
}

function ageOn(date: string, birthDate: string): number {
  const years = Number(date.slice(0, 4)) - Number(birthDate.slice(0, 4));
  return date.slice(5) < birthDate.slice(5) ? years - 1 : years;
}

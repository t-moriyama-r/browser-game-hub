import { createHash, randomBytes } from 'node:crypto';
import { and, asc, desc, eq, isNull, max, notInArray } from 'drizzle-orm';
import type { DeveloperView, SecretKeyView } from '@game-api/contracts';
import {
  recordConsent,
  schema,
  type AuditAction,
  type Database,
  type Transaction,
} from '@game-api/db';
import {
  actorOf,
  operatorActor,
  record,
  type DeveloperActor,
  type OperatorAction,
} from './audit.ts';
import type { CoreContext } from './context.ts';
import { postToDeveloper } from './mails.ts';
import { askFor } from './errands.ts';
import { ServiceError, notFound, one } from './errors.ts';
import { isStamped, stamp } from './ids.ts';
import { requireSignupsOpen } from './stops.ts';

const { apiKeys, auditLogs, developers, games, orders, players } = schema;

export const SECRET_KEY_PREFIX = 'game_sk_';
const SECRET_BYTES = 32;

const hashSecret = (secret: string) => createHash('sha256').update(secret).digest('hex');

/**
 * 開発者には見せない操作。
 * 通報があったことは、通報した人を守るために知らせない。確認の写真は、あることも、見た時刻も知らせない。
 */
const UNSEEN: AuditAction[] = [
  ...(['game.flags_settled', 'check_run.viewed', 'check_run.picture_removed'] as const),
];

export function developerService(context: CoreContext) {
  const { db, providers, sellerRules, termsVersion } = context;
  /** 形の違う鍵と、こちらで作っていない鍵は、データベースで探すまでもない。 */
  const isSecretKey = (value: string) => {
    const bytes = Buffer.from(value.slice(SECRET_KEY_PREFIX.length), 'base64url');
    return (
      value === `${SECRET_KEY_PREFIX}${bytes.toString('base64url')}` &&
      bytes.length === SECRET_BYTES &&
      isStamped(context, 'secret-key', bytes)
    );
  };
  const findKey = async (secretKey: string) => {
    if (!isSecretKey(secretKey)) return undefined;
    return db.query.apiKeys.findFirst({
      where: and(eq(apiKeys.secretHash, hashSecret(secretKey)), isNull(apiKeys.revokedAt)),
    });
  };

  return {
    isSecretKey,

    /** 会員なら誰でも、自分で開発者になれる。もう登録していれば、同じ開発者を返す。 */
    async registerDeveloper(userId: string, name: string): Promise<{ id: string; name: string }> {
      const monthlySalesLimit = sellerRules.monthlySalesSteps[0] ?? null;
      const mine = () => db.query.developers.findFirst({ where: eq(developers.userId, userId) });
      // もう登録している人には、止めていても、いつもどおりに答える。
      if (!(await mine())) await requireSignupsOpen(db);
      await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(developers)
          .values({ userId, name, monthlySalesLimit })
          .onConflictDoNothing()
          .returning({ id: developers.id });
        // 登録の画面を見たのは、いま登録した人だけ。前から登録している人の分は書かない。
        if (created) await recordConsent(tx, { userId, role: 'developer', version: termsVersion });
      });
      const developer = await mine();
      if (!developer) throw new Error('developer was not created');
      return { id: developer.id, name: developer.name };
    },

    /** 管理画面を開いた会員が、どの開発者か。 */
    async requireDeveloper(
      userId: string,
    ): Promise<DeveloperActor & Omit<DeveloperView, 'seller' | 'bank' | 'contact'>> {
      const developer = await db.query.developers.findFirst({
        where: eq(developers.userId, userId),
      });
      if (!developer)
        throw new ServiceError('forbidden', {
          ja: '先に、開発者として登録してください',
          en: 'Please register as a developer first',
        });
      return {
        ...{ developerId: developer.id, name: developer.name },
        minimumAmount: providers[0].minimumAmount,
      };
    },

    /**
     * 開発者のサーバーから呼ぶための秘密鍵を作る。鍵を見せられるのは、この1回だけ。
     * ゲームに課金を付けるだけなら要らないので、頼まれたときにだけ作る。
     */
    async createSecretKey(
      actor: DeveloperActor,
      gameId: string,
    ): Promise<SecretKeyView & { secretKey: string }> {
      const { developerId } = actor;
      // 乱数が 208 ビットあるので、総当たりに備えた遅いハッシュは要らない。
      const bytes = stamp(context, 'secret-key', randomBytes(SECRET_BYTES));
      const secretKey = `${SECRET_KEY_PREFIX}${bytes.toString('base64url')}`;
      const key = await db.transaction(async (tx) => {
        await requireOwnGame(tx, developerId, gameId);
        const values = { developerId, gameId, hint: secretKey.slice(-4) };
        const created = one(
          await tx
            .insert(apiKeys)
            .values({ ...values, secretHash: hashSecret(secretKey) })
            .returning(),
        );
        await record(tx, {
          ...{ actor: actorOf(actor), action: 'key.created', developerId, gameId },
          detail: { keyId: created.id, hint: created.hint },
        });
        return created;
      });
      return { ...viewKey(key), secretKey };
    },

    async listSecretKeys(developerId: string, gameId: string): Promise<SecretKeyView[]> {
      await requireOwnGame(db, developerId, gameId);
      const rows = await db
        .select()
        .from(apiKeys)
        .where(eq(apiKeys.gameId, gameId))
        .orderBy(desc(apiKeys.createdAt), asc(apiKeys.id));
      return rows.map(viewKey);
    },

    /** 秘密鍵を止める。すぐに効き、元には戻せない。作り直すときは、新しい鍵に替えてから止める。 */
    async revokeSecretKey(actor: DeveloperActor, gameId: string, keyId: string): Promise<void> {
      const { developerId } = actor;
      await db.transaction(async (tx) => {
        await requireOwnGame(tx, developerId, gameId);
        const own = and(eq(apiKeys.id, keyId), eq(apiKeys.gameId, gameId));
        const [key] = await tx.select().from(apiKeys).where(own).for('update');
        if (!key) throw notFound('秘密鍵');
        if (key.revokedAt) return;
        await tx.update(apiKeys).set({ revokedAt: new Date() }).where(own);
        await record(tx, {
          ...{ actor: actorOf(actor), action: 'key.revoked', developerId, gameId },
          detail: { keyId, hint: key.hint },
        });
      });
    },

    /** 秘密鍵で操作できるのは、その鍵のゲームだけ。 */
    async authenticateSecretKey(
      secretKey: string,
    ): Promise<Required<DeveloperActor> & { gameId: string }> {
      const key = await findKey(secretKey);
      if (!key)
        throw new ServiceError('unauthorized', {
          ja: '秘密鍵が正しくありません',
          en: 'The secret key is not correct',
        });
      return { developerId: key.developerId, keyId: key.id, gameId: key.gameId };
    },

    /**
     * ブラウザから秘密鍵が送られてきた。ゲームに書かれた鍵は誰でも読めるので、正しくても必ず断る。
     * 黙って断るだけだと、鍵が漏れていることに誰も気づかないので、記録して開発者に知らせる。
     */
    async rejectExposedKey(secretKey: string): Promise<never> {
      const key = await findKey(secretKey);
      if (key && !key.exposedAt) {
        const { id: keyId, developerId, gameId, hint } = key;
        await db.transaction(async (tx) => {
          const marked = await tx
            .update(apiKeys)
            .set({ exposedAt: new Date() })
            .where(and(eq(apiKeys.id, keyId), isNull(apiKeys.exposedAt)))
            .returning();
          if (marked.length === 0) return;
          await record(tx, {
            ...{ actor: `key:${keyId}`, action: 'key.exposed', developerId, gameId },
            detail: { hint },
          });
          await postToDeveloper(
            tx,
            gameId,
            (gameName) => ({ kind: 'key_exposed', gameName, hint }),
            `key_exposed:${keyId}`,
          );
        });
      }
      throw new ServiceError('secret_key_exposed', {
        ja: '秘密鍵がゲームの中に書かれています。誰でも読めるので、ゲームから消し、管理画面でこの鍵を止めて作り直してください。課金を付けるだけなら、秘密鍵は要りません',
        en: 'The secret key is written inside the game, where anyone can read it. Remove it from the game, then revoke this key in the console and create a new one. You do not need a secret key just to sell items',
      });
    },

    /** 商品やサイトをいつ誰が変えたか。鍵が漏れたときに、変えられた所をたどる。 */
    async listAuditLogs(developerId: string, gameId: string) {
      await requireOwnGame(db, developerId, gameId);
      const rows = await db
        .select()
        .from(auditLogs)
        .where(and(eq(auditLogs.gameId, gameId), notInArray(auditLogs.action, UNSEEN)))
        .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
        .limit(200);
      return rows.map(({ actor, action, detail, createdAt }) => ({
        action,
        // 運営の誰が、どういう理由でしたかは、開発者には見せない。
        ...(actor.startsWith('operator:')
          ? { actor: 'operator', detail: { ...detail, reason: undefined } }
          : { actor, detail }),
        createdAt: createdAt.toISOString(),
      }));
    },

    /** 最後にテスト購入が通った時刻。組み込みができたかどうかを、コードを読まずに確かめられる。 */
    async testedAt(gameId: string): Promise<string | null> {
      const { paidAt } = one(
        await db
          .select({ paidAt: max(orders.paidAt) })
          .from(orders)
          .innerJoin(players, eq(players.id, orders.playerId))
          // 試すときの人は、買った人と別の行になる。注文から探すと、売れているゲームほど遅くなる。
          .where(
            and(eq(players.gameId, gameId), eq(players.isTest, true), eq(orders.isTest, true)),
          ),
      );
      return paidAt?.toISOString() ?? null;
    },

    /** 運営による公開の停止と再開。止めている間は、新しい注文も支払いも始められない。 */
    async setGameStatus(
      gameId: string,
      status: 'active' | 'suspended',
      by: OperatorAction,
    ): Promise<void> {
      await db.transaction(async (tx) => {
        const [game] = await tx
          .update(games)
          .set({ status })
          .where(eq(games.id, gameId))
          .returning();
        if (!game) throw notFound('ゲーム');
        askFor('marks');
        askFor('guides');
        const { developerId } = game;
        await record(tx, {
          ...{ actor: operatorActor(by), action: 'game.status_changed', developerId, gameId },
          detail: { status, reason: by.reason },
        });
      });
    },
  };
}

/** 他人のゲームは、あるかどうかも教えない。 */
export async function requireOwnGame(
  db: Database | Transaction,
  developerId: string,
  gameId: string,
): Promise<void> {
  const game = await db.query.games.findFirst({
    columns: { id: true },
    where: and(eq(games.id, gameId), eq(games.developerId, developerId)),
  });
  if (!game) throw notFound('ゲーム');
}

const viewKey = (key: typeof apiKeys.$inferSelect): SecretKeyView => ({
  ...{ id: key.id, hint: key.hint, createdAt: key.createdAt.toISOString() },
  exposedAt: key.exposedAt?.toISOString() ?? null,
  revokedAt: key.revokedAt?.toISOString() ?? null,
});

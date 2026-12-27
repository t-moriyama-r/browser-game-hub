import { createHash, randomBytes } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { schema } from '@hub/db';
import type { CoreContext } from './context.ts';
import { HubError, notFound, one } from './errors.ts';

const { apiKeys, developers, games } = schema;

const hashSecret = (secret: string) => createHash('sha256').update(secret).digest('hex');

export function developerService({ db }: CoreContext) {
  return {
    /** 開発者の登録方法(招待制かどうかなど)は未定なので、API には出さず運営の操作だけにする。 */
    createDeveloper(name: string): Promise<{ id: string; secretKey: string }> {
      return db.transaction(async (tx) => {
        const { id } = one(await tx.insert(developers).values({ name }).returning());
        // 乱数が 256 ビットあるので、総当たりに備えた遅いハッシュは要らない。
        const secretKey = `hubsk_${randomBytes(32).toString('base64url')}`;
        await tx.insert(apiKeys).values({ developerId: id, secretHash: hashSecret(secretKey) });
        return { id, secretKey };
      });
    },

    async authenticateSecretKey(secretKey: string): Promise<{ developerId: string }> {
      const key = await db.query.apiKeys.findFirst({
        where: and(eq(apiKeys.secretHash, hashSecret(secretKey)), isNull(apiKeys.revokedAt)),
      });
      if (!key) throw new HubError('unauthorized', '秘密鍵が正しくありません');
      return { developerId: key.developerId };
    },

    async createGame(developerId: string, input: { name: string }) {
      const game = one(
        await db.insert(games).values({ developerId, name: input.name }).returning(),
      );
      return { id: game.id, name: game.name, status: game.status };
    },

    /** 運営による公開の停止と再開。止めている間は、新しい注文も支払いも始められない。 */
    async setGameStatus(gameId: string, status: 'active' | 'suspended'): Promise<void> {
      const updated = await db
        .update(games)
        .set({ status })
        .where(eq(games.id, gameId))
        .returning({ id: games.id });
      if (updated.length === 0) throw notFound('ゲーム');
    },
  };
}

import { eq } from 'drizzle-orm';
import {
  STOP_TARGETS,
  type ServiceStopView,
  type StopTarget,
  type Words,
} from '@game-api/contracts';
import { schema, type Database, type Transaction } from '@game-api/db';
import { operatorActor, record, type OperatorAction } from './audit.ts';
import type { CoreContext } from './context.ts';
import { ServiceError } from './errors.ts';

const { serviceStops } = schema;

/**
 * サービス全体の停止。決済や抽選に間違いが見つかったとき、サーバーは動かしたまま、売るのだけを止める。
 * 持ち物の確認、返金、振込は止めない。
 */
export function stopService({ db }: Pick<CoreContext, 'db'>) {
  return {
    async listServiceStops(): Promise<ServiceStopView[]> {
      const rows = await db.select().from(serviceStops);
      return STOP_TARGETS.map((target) => ({
        target,
        since: rows.find((row) => row.target === target)?.since.toISOString() ?? null,
      }));
    },

    /** on が true なら動かし、false なら止める。もうその状態なら、何もせず、記録も残さない。 */
    async switchService(target: StopTarget, on: boolean, by: OperatorAction): Promise<void> {
      await db.transaction(async (tx) => {
        const changed = on
          ? await tx.delete(serviceStops).where(eq(serviceStops.target, target)).returning()
          : await tx.insert(serviceStops).values({ target }).onConflictDoNothing().returning();
        if (changed.length === 0) return;
        await record(tx, {
          ...{ actor: operatorActor(by), action: on ? 'service.resumed' : 'service.stopped' },
          detail: { target, reason: by.reason },
        });
      });
    },
  };
}

async function isStoppedAll(db: Database | Transaction, target: StopTarget): Promise<boolean> {
  const row = await db.query.serviceStops.findFirst({ where: eq(serviceStops.target, target) });
  return row !== undefined;
}

/** すべての購入を止めているなら、買う人に見せる文。 */
export const whyAllStopped = async (db: Database | Transaction): Promise<Words | null> =>
  (await isStoppedAll(db, 'purchases'))
    ? {
        ja: '現在、すべての購入を止めています。しばらくしてから、もう一度お試しください。すでに買ったものは、そのまま使えます',
        en: 'All purchases are paused right now. Please try again later. Anything you bought before still works',
      }
    : null;

export async function requirePurchasesOpen(db: Database | Transaction): Promise<void> {
  const reason = await whyAllStopped(db);
  if (reason) throw new ServiceError('not_for_sale', reason);
}

export async function requireSignupsOpen(db: Database | Transaction): Promise<void> {
  if (!(await isStoppedAll(db, 'signups'))) return;
  throw new ServiceError('forbidden', {
    ja: 'いま、開発者の新しい登録を止めています。しばらくしてから、もう一度お試しください',
    en: 'New developer registration is paused right now. Please try again later',
  });
}

import { schema, type AuditAction, type Database, type Transaction } from '@game-api/db';
import { askToCloseCheckouts } from './errands.ts';

const { auditLogs } = schema;

/** 開発者の操作の主。管理画面なら keyId はなく、秘密鍵で呼ばれたなら、どの鍵かを残す。 */
export interface DeveloperActor {
  developerId: string;
  keyId?: string;
}

export type AuditEntry = Omit<typeof auditLogs.$inferInsert, 'id' | 'createdAt' | 'action'> & {
  action: AuditAction;
};

export const actorOf = ({ developerId, keyId }: DeveloperActor) =>
  keyId ? `key:${keyId}` : `developer:${developerId}`;

/** 運営の操作。誰が、なぜしたかがなければ、実行できない。 */
export interface OperatorAction {
  operatorId: string;
  reason: string;
}

export const operatorActor = ({ operatorId }: Pick<OperatorAction, 'operatorId'>) =>
  `operator:${operatorId}`;

/** 売っていた品が、買えなくなることのある操作。開いたままの支払いの画面を、閉じに行く。 */
const MAY_STOP_SALES: AuditAction[] = [
  ...(['service.stopped', 'country.sales_changed', 'member.purchases_blocked'] as const),
  ...(['member.status_changed', 'game.status_changed', 'game.catalog_changed'] as const),
  ...(['game.sales_stopped', 'developer.payout_account_changed', 'developer.closed'] as const),
  ...(['product.check_stopped', 'product.check_cleared'] as const),
];

/** 操作と同じトランザクションで書くので、記録のない変更も、起きていない変更の記録も残らない。 */
export async function record(db: Database | Transaction, entry: AuditEntry): Promise<void> {
  await db.insert(auditLogs).values(entry);
  if (MAY_STOP_SALES.includes(entry.action)) askToCloseCheckouts();
}

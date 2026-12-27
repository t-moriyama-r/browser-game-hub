import { schema, type AuditAction, type Database, type Transaction } from '@game-api/db';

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

/** 操作と同じトランザクションで書くので、記録のない変更も、起きていない変更の記録も残らない。 */
export async function record(db: Database | Transaction, entry: AuditEntry): Promise<void> {
  await db.insert(auditLogs).values(entry);
}

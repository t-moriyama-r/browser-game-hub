import { createHash } from 'node:crypto';
import { expect } from 'vitest';
import { readApprovers, type Approver } from '@game-api/auth/approvals';
import type { SignedStatement } from '@game-api/contracts';
import { Passkey } from './passkey.ts';

/** 振込の承認の画面を置く住所。 */
export const APPROVE_ORIGIN = 'https://approve.test';

/** 運営の人が、承認の画面で、その文に署名する。 */
export function signStatement(
  statement: string,
  passkey: Passkey,
  origin = APPROVE_ORIGIN,
  rpId = new URL(origin).hostname,
): SignedStatement {
  const challenge = createHash('sha256').update(statement).digest('base64url');
  const { id, response } = Passkey.toJSON(passkey.get({ challenge, rpId }, origin));
  const { clientDataJSON = '', authenticatorData = '', signature = '' } = response;
  return { statement, passkeyId: id, clientData: clientDataJSON, authenticatorData, signature };
}

/** 振込のプログラムの設定に書いた、承認してよい人。 */
export function approversOf(...passkeys: Passkey[]): Approver[] {
  const found = readApprovers(passkeys.map((passkey) => passkey.approverLine).join(','));
  expect(found).toHaveLength(passkeys.length);
  return found ?? [];
}

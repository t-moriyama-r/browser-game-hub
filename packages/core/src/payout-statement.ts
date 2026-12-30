import { createHash } from 'node:crypto';

/** 承認の文の代わりに、パスキーに署名してもらう値。 */
export const statementChallenge = (text: string): string =>
  createHash('sha256').update(text).digest('base64url');

/** 振込の依頼ごとの番号。頼み直すと変わる。 */
export const requestKey = ({ id, attempt }: { id: string; attempt: number }) =>
  `payout-${id}-${attempt}`;

import { createHmac } from 'node:crypto';
import { takeLimit, type Limit } from '@game-api/db';
import type { CoreContext } from './context.ts';
import { ServiceError } from './errors.ts';

const MINUTE = 60;
const DAY = 24 * 60 * MINUTE;

/**
 * 購入の回数の上限。普通に遊ぶ人は届かず、盗んだカードを次々に試すような使い方を止める値。
 * 支払いの開始は、決済会社の画面を新しく作るときだけを数える。
 */
export interface PurchaseLimits {
  ordersPerMember: Limit[];
  ordersPerIp: Limit[];
  checkoutsPerMember: Limit[];
  checkoutsPerIp: Limit[];
  checkoutsPerGame: Limit[];
}

export const defaultLimits: PurchaseLimits = {
  ordersPerMember: [{ max: 60, seconds: 10 * MINUTE }],
  // 学校や会社、携帯の回線では、多くの人が同じ接続元になる。
  ordersPerIp: [{ max: 600, seconds: 10 * MINUTE }],
  checkoutsPerMember: [
    { max: 20, seconds: 10 * MINUTE },
    { max: 100, seconds: DAY },
  ],
  checkoutsPerIp: [{ max: 200, seconds: 10 * MINUTE }],
  checkoutsPerGame: [{ max: 2_000, seconds: 10 * MINUTE }],
};

/** 数えるのは処理の前。失敗した依頼も回数に入れる。 */
export async function requireUnderLimit(
  { db, limits, signingKey }: Pick<CoreContext, 'db' | 'limits' | 'signingKey'>,
  kind: 'orders' | 'checkouts',
  {
    userId,
    gameId,
    ip,
  }: { userId: string; gameId?: string | null; ip?: string | null | undefined },
): Promise<void> {
  // 接続元は番号の種類が少なく、鍵なしのハッシュでは元に戻せてしまう。
  const hashedIp = () =>
    createHmac('sha256', signingKey.export({ format: 'der', type: 'pkcs8' }))
      .update(`ip:${ip}`)
      .digest('base64url');
  const targets: [string, Limit[]][] = [
    [`member:${userId}`, limits[`${kind}PerMember`]],
    ...(ip ? [[`ip:${hashedIp()}`, limits[`${kind}PerIp`]] as [string, Limit[]]] : []),
    ...(gameId && kind === 'checkouts'
      ? [[`game:${gameId}`, limits.checkoutsPerGame] as [string, Limit[]]]
      : []),
  ];
  for (const [who, rules] of targets) {
    for (const rule of rules) {
      if (await takeLimit(db, `${kind}:${rule.seconds}:${who}`, rule)) continue;
      throw new ServiceError(
        'too_many_requests',
        '購入の操作が多すぎます。時間をおいて、もう一度試してください',
      );
    }
  }
}

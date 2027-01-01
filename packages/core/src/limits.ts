import { createHmac } from 'node:crypto';
import type { Words } from '@game-api/contracts';
import { takeLimit, type Limit } from '@game-api/db';
import type { CoreContext } from './context.ts';
import { ServiceError } from './errors.ts';

const MINUTE = 60;
const DAY = 24 * 60 * MINUTE;

/**
 * 回数の上限。普通に使う人は届かず、盗んだカードを次々に試すような使い方を止める値。
 * 支払いの開始は、決済会社の画面を新しく作るときだけを数える。
 */
export interface UsageLimits {
  ordersPerMember: Limit[];
  ordersPerIp: Limit[];
  checkoutsPerMember: Limit[];
  checkoutsPerIp: Limit[];
  checkoutsPerGame: Limit[];
  /** 開発者のサイトを確かめるために開くページの数。相手のサイトごとにも数え、迷惑をかけないようにする。 */
  pagesPerDeveloper: Limit[];
  pagesPerHost: Limit[];
  /** 開発者が、品の確かめ直しを頼む回数。 */
  rechecksPerGame: Limit[];
  /** 開発者が、AI に渡す説明の URL を作り直す回数。 */
  guideRenewalsPerGame: Limit[];
  /** 開発者が「この内容で売る」を押す回数。 */
  saleStartsPerGame: Limit[];
  /** 開発者の操作で、振込の会社に口座を聞く回数。 */
  bankChecksPerDeveloper: Limit[];
  /** 開発者が、振込先の口座を替えたいと運営に申し込む回数。 */
  bankRequestsPerDeveloper: Limit[];
  /** 会員が、ゲームや品を通報する回数。 */
  flagsPerMember: Limit[];
  flagsPerIp: Limit[];
}

export const defaultLimits: UsageLimits = {
  ordersPerMember: [{ max: 60, seconds: 10 * MINUTE }],
  // 学校や会社、携帯の回線では、多くの人が同じ接続元になる。
  ordersPerIp: [{ max: 600, seconds: 10 * MINUTE }],
  checkoutsPerMember: [
    { max: 20, seconds: 10 * MINUTE },
    { max: 100, seconds: DAY },
  ],
  checkoutsPerIp: [{ max: 200, seconds: 10 * MINUTE }],
  checkoutsPerGame: [{ max: 2_000, seconds: 10 * MINUTE }],
  // 1回の登録で開くのは、多くても21ページ。
  pagesPerDeveloper: [
    { max: 100, seconds: 10 * MINUTE },
    { max: 500, seconds: DAY },
  ],
  // ゲームの置き場所のサイトは、多くの開発者が一緒に使う。
  pagesPerHost: [{ max: 200, seconds: 10 * MINUTE }],
  rechecksPerGame: [{ max: 10, seconds: 10 * MINUTE }],
  guideRenewalsPerGame: [{ max: 10, seconds: DAY }],
  saleStartsPerGame: [{ max: 20, seconds: DAY }],
  bankChecksPerDeveloper: [{ max: 60, seconds: 10 * MINUTE }],
  bankRequestsPerDeveloper: [{ max: 5, seconds: DAY }],
  flagsPerMember: [
    { max: 5, seconds: 10 * MINUTE },
    { max: 20, seconds: DAY },
  ],
  flagsPerIp: [{ max: 60, seconds: 10 * MINUTE }],
};

/** 接続元は番号の種類が少なく、鍵なしのハッシュでは元に戻せてしまう。 */
const hashIp = ({ signingKey }: Pick<CoreContext, 'signingKey'>, ip: string) =>
  createHmac('sha256', signingKey.export({ format: 'der', type: 'pkcs8' }))
    .update(`ip:${ip}`)
    .digest('base64url');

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
  const targets: [string, Limit[]][] = [
    [`member:${userId}`, limits[`${kind}PerMember`]],
    ...(ip
      ? [[`ip:${hashIp({ signingKey }, ip)}`, limits[`${kind}PerIp`]] as [string, Limit[]]]
      : []),
    ...(gameId && kind === 'checkouts'
      ? [[`game:${gameId}`, limits.checkoutsPerGame] as [string, Limit[]]]
      : []),
  ];
  for (const [who, rules] of targets) {
    await take(db, `${kind}:`, who, rules, 1, { ja: '購入の操作', en: 'purchase attempts' });
  }
}

/** ページを開く前に、開発者と、相手のサイトの分を数える。通信しない、開発者の手元のページは数えない。 */
export async function requirePages(
  { db, limits }: Pick<CoreContext, 'db' | 'limits'>,
  developerId: string,
  urls: string[],
): Promise<void> {
  const what = { ja: 'サイトの確認', en: 'site checks' };
  const hosts = Map.groupBy(urls, (url) => new URL(url).hostname.replace(/\.$/, ''));
  hosts.delete('localhost');
  const total = [...hosts.values()].flat().length;
  if (total === 0) return;
  await take(db, 'pages:', `developer:${developerId}`, limits.pagesPerDeveloper, total, what);
  for (const [host, pages] of hosts) {
    await take(db, 'pages:', `host:${host}`, limits.pagesPerHost, pages.length, what);
  }
}

/** 品の確かめ直しと、確かめ方の書き直しを、合わせて数える。 */
export const requireRecheck = (
  { db, limits }: Pick<CoreContext, 'db' | 'limits'>,
  gameId: string,
): Promise<void> =>
  take(db, 'rechecks:', `game:${gameId}`, limits.rechecksPerGame, 1, {
    ...{ ja: '再確認', en: 'rechecks' },
  });

export const requireGuideRenewal = (
  { db, limits }: Pick<CoreContext, 'db' | 'limits'>,
  gameId: string,
): Promise<void> =>
  take(db, 'guide_renewals:', `game:${gameId}`, limits.guideRenewalsPerGame, 1, {
    ...{ ja: 'URLの作り直し', en: 'new guide URLs' },
  });

export const requireSaleStart = (
  { db, limits }: Pick<CoreContext, 'db' | 'limits'>,
  gameId: string,
): Promise<void> =>
  take(db, 'sale_starts:', `game:${gameId}`, limits.saleStartsPerGame, 1, {
    ...{ ja: '「この内容で売る」', en: 'starting sales' },
  });

export const requireBankCheck = (
  { db, limits }: Pick<CoreContext, 'db' | 'limits'>,
  developerId: string,
): Promise<void> =>
  take(db, 'bank_checks:', `developer:${developerId}`, limits.bankChecksPerDeveloper, 1, {
    ...{ ja: '振込先の操作', en: 'bank account actions' },
  });

/** 取り消しては申し込み、口座が替わった知らせを埋もれさせることが、できないようにする。 */
export const requireBankRequest = (
  { db, limits }: Pick<CoreContext, 'db' | 'limits'>,
  developerId: string,
): Promise<void> =>
  take(db, 'bank_requests:', `developer:${developerId}`, limits.bankRequestsPerDeveloper, 1, {
    ...{ ja: '申し込み', en: 'requests' },
  });

export async function requireFlagLimit(
  context: Pick<CoreContext, 'db' | 'limits' | 'signingKey'>,
  { userId, ip }: { userId: string; ip?: string | null | undefined },
): Promise<void> {
  const { db, limits } = context;
  const what = { ja: '通報', en: 'reports' };
  await take(db, 'flags:', `member:${userId}`, limits.flagsPerMember, 1, what);
  if (ip) await take(db, 'flags:', `ip:${hashIp(context, ip)}`, limits.flagsPerIp, 1, what);
}

async function take(
  db: CoreContext['db'],
  kind: string,
  who: string,
  rules: Limit[],
  cost: number,
  what: Words,
): Promise<void> {
  for (const rule of rules) {
    if (await takeLimit(db, `${kind}${rule.seconds}:${who}`, rule, cost)) continue;
    throw new ServiceError('too_many_requests', {
      ja: `${what.ja}が多すぎます。時間をおいて、もう一度お試しください`,
      en: `Too many ${what.en}. Please wait a while and try again`,
    });
  }
}

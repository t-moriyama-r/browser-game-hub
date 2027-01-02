import { z } from 'zod';
import { MOST_TRIALS } from '@game-api/checks';
import { defaultCodeLimits, type CodeLimits } from '@game-api/auth';
import {
  defaultLimits,
  LEAST_MAILS_PER_DAY,
  type CheckOptions,
  type CoreOptions,
  type LossRule,
  type SellerRules,
  type UsageLimits,
} from '@game-api/core';

type CheckRules = Omit<CheckOptions, 'reviewer' | 'runner' | 'fetchFile' | 'includeLocalhost'>;

/** お金と不正対策の値。知られると避けられるものが多いので、本番の値は、リポジトリに置かず設定から渡す。 */
export type ServiceRules = Pick<
  CoreOptions,
  'payoutRules' | 'payoutHolds' | 'minimumAge' | 'monthlyLimit' | 'mailsPerDay'
> & {
  /** 1日に、振り込み済みの注文がこの額(円)より多く返金されたら、運営に知らせる。 */
  payoutReturnsPerDay: number;
} & Required<Pick<CoreOptions, 'autoRefundMax' | 'gamesPerDeveloper' | 'cardRule' | 'holdRule'>> & {
    checks: CheckRules;
    /** 省ける値も、書かせる。書き忘れると、公開している値で動いてしまう。 */
    sellerRules: Required<SellerRules>;
    lossRule: LossRule;
    limits: UsageLimits;
    /** 確認コードを送る回数。 */
    codes: CodeLimits;
  };

/** 手元と、お金の動かない試しの環境で使う値。どれも仮の値で、本番の値とは違う。 */
export const practiceRules: ServiceRules = {
  sellerRules: {
    monthlySalesSteps: [30_000, 60_000, 120_000],
    stopSalesAfterReports: 2,
    idleMinutes: 10,
    openPercent: 20,
  },
  lossRule: {
    ...{ total: 1_000_000, newcomers: 600_000, newcomersPerDay: 250_000, knownAfterDays: 14 },
    // カード会社が申し立てを受ける長さと、Stripe の料金。どちらも公開されている。
    ...{ days: 120, disputeFee: 1_500, feeAfterRefund: false },
    ...{ stopNewcomersAfter: 10, stopAllAfter: 20 },
  },
  // どちらも仮の値。国外の実費は、Wise に確かめるまで国内と同じにしておく。
  payoutRules: {
    servicePercent: 20,
    // Stripe の国内のカードの料率。返金しても戻らない。
    paymentFeePercent: 3.6,
    terms: {
      JP: { minimum: 5_000, cost: { fixed: 450, percent: 0.25 } },
      other: { minimum: 10_000, cost: { fixed: 450, percent: 0.25 } },
    },
  },
  payoutHolds: [
    { per: 'game', minutes: 10, sales: 20, amount: 10_000 },
    { per: 'member', minutes: 10, sales: 5, amount: 5_000 },
  ],
  payoutReturnsPerDay: 10_000,
  checks: {
    gatherMs: 60_000,
    ...{
      perDay: 5,
      opensPerDay: 300,
      idleDays: 30,
      monthlyBudget: 1_000,
      reporters: 2,
      falseReports: 3,
    },
    // 動かないと確かめた品を、人を待たずに返す範囲。
    refunds: { perOrder: 1_500, perMember: { count: 3, days: 30 }, perGame: 10, perDay: 10_000 },
    sales: { everyMs: 60_000 },
    reviewWithin: { changed: 3 * 24 * 60 * 60_000, reported: 24 * 60 * 60_000 },
    fileWaits: {
      ...{ again: 10 * 60_000, stopped: [60 * 60_000, 6 * 60 * 60_000, 24 * 60 * 60_000] },
      ...{ notice: 24 * 60 * 60_000, unseen: 3 * 24 * 60 * 60_000 },
    },
    runWaits: { fresh: 60 * 60_000, every: 6 * 60 * 60_000, again: 10 * 60_000 },
  },
  autoRefundMax: 1_500,
  gamesPerDeveloper: 5,
  minimumAge: 18,
  monthlyLimit: 10_000,
  cardRule: { monthlyLimit: 15_000, stopDays: 90, savedPerDay: 10 },
  // どちらも、買う人の画面に出る。
  holdRule: { sizes: [500, 1_000, 2_000], spareDays: { long: 4, short: 3 } },
  limits: defaultLimits,
  codes: defaultCodeLimits,
  mailsPerDay: 50_000,
};

/** 知られると避けられるもの。練習用の値は公開しているので、本番では、どの数も違う値にする。 */
const SECRET_RULES = [
  'sellerRules',
  'lossRule',
  'payoutHolds',
  'payoutReturnsPerDay',
  'checks',
  'autoRefundMax',
  'cardRule',
  'limits',
] as const;
/** 知られても困らないもの。数え直すまでの長さと、画面や手引きに出している期限と額。 */
const OPEN_RULES =
  /^(sellerRules\.monthlySalesSteps\.0|lossRule\.(days|disputeFee)|checks\.(gatherMs|reviewWithin\..+|fileWaits\..+|runWaits\..+|sales\..+)|limits\..+\.seconds)$/;

/** 数だけを、場所の名前と一緒に取り出す。 */
function numbersIn(value: unknown, path: string): [path: string, value: number][] {
  if (typeof value === 'number') return [[path, value]];
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, inner]) => numbersIn(inner, `${path}.${key}`));
}

/** 練習用と同じままの数の場所。並び順を変えても見つかるように、並んだものは、番号の代わりに種類で比べる。 */
export function publicValues(rules: ServiceRules): string[] {
  const secret = (from: ServiceRules) =>
    SECRET_RULES.flatMap((key) => numbersIn(from[key], key))
      .filter(([path]) => !OPEN_RULES.test(path))
      .map(([path, value]) => {
        const place = path.replace(/\.(\d+)(?=\.|$)/g, (_, index: string) =>
          path.startsWith('payoutHolds') ? `.${from.payoutHolds[Number(index)]?.per ?? ''}` : '',
        );
        return { path, same: `${place}=${value}` };
      });
  const open = new Set(secret(practiceRules).map(({ same }) => same));
  return secret(rules).flatMap(({ path, same }) => (open.has(same) ? path : []));
}

const count = z.int().positive();
const yen = z.int().nonnegative();
const percent = z.number().min(0).max(100);
const terms = z.strictObject({
  minimum: count,
  cost: z.strictObject({ fixed: yen, percent }),
});
const limit = z.array(z.strictObject({ max: count, seconds: count })).min(1);

export const rulesSchema: z.ZodType<ServiceRules> = z.strictObject({
  sellerRules: z.strictObject({
    monthlySalesSteps: z
      .array(count.max(100_000_000))
      .min(1)
      .refine((steps) => steps.every((step, i) => i === 0 || step > (steps[i - 1] ?? 0)), {
        message: '小さい順に並べてください',
      }),
    stopSalesAfterReports: count,
    // 短すぎると、カード会社の本人確認の途中の人を閉め出す。支払いの画面は45分で切れる。
    idleMinutes: count.min(5).max(45),
    // 0 だと、1つも開けない。
    openPercent: percent.positive(),
  }),
  lossRule: z
    .strictObject({
      ...{ total: count, newcomers: count, newcomersPerDay: count, knownAfterDays: count },
      ...{ days: count, disputeFee: yen, feeAfterRefund: z.boolean() },
      ...{ stopNewcomersAfter: count, stopAllAfter: count },
    })
    // 大きい順に並んでいないと、書き間違えた上限が効かない。
    .refine(
      (rule) =>
        rule.total >= rule.newcomers &&
        rule.newcomers >= rule.newcomersPerDay &&
        rule.stopAllAfter >= rule.stopNewcomersAfter,
    ),
  payoutRules: z.strictObject({
    servicePercent: percent,
    paymentFeePercent: percent,
    terms: z.object({ other: terms }).catchall(terms),
  }),
  payoutHolds: z
    .array(
      z.strictObject({
        per: z.enum(['game', 'member']),
        ...{ minutes: count, sales: count, amount: count },
      }),
    )
    .min(1),
  payoutReturnsPerDay: yen,
  checks: z.strictObject({
    ...{ perDay: count, gatherMs: count, idleDays: count, reporters: count, falseReports: count },
    // 景品20種類のガチャを1回で確かめる分より小さいと、いつまでも始まらない。
    opensPerDay: count.min(MOST_TRIALS),
    // 上限がないと、AI の費用がいくらでも膨らむ。
    monthlyBudget: count,
    refunds: z
      .strictObject({
        ...{ perOrder: count, perGame: count, perDay: count },
        perMember: z.strictObject({ count, days: count }),
      })
      .nullable(),
    sales: z.strictObject({ everyMs: count }),
    reviewWithin: z.strictObject({ changed: count, reported: count }),
    fileWaits: z.strictObject({
      ...{ again: count, stopped: z.array(count).min(1), notice: count, unseen: count },
    }),
    runWaits: z.strictObject({ fresh: count, every: count, again: count }),
  }),
  autoRefundMax: yen,
  gamesPerDeveloper: count,
  minimumAge: count.nullable(),
  monthlyLimit: count.nullable(),
  cardRule: z.strictObject({
    ...{ monthlyLimit: count.nullable(), stopDays: count },
    // null なら、カードを残せるようにしない。省くと動かないので、決め忘れない。
    savedPerDay: count.nullable(),
  }),
  holdRule: z
    .strictObject({
      sizes: z
        .array(count)
        .min(1)
        .refine((sizes) => sizes.every((size, i) => i === 0 || size > (sizes[i - 1] ?? 0)), {
          message: '小さい順に並べてください',
        }),
      // カードの枠の期限より前に締めないと、引き落とせない。
      spareDays: z.strictObject({ long: count, short: count.max(6) }),
    })
    .nullable(),
  limits: z.strictObject(
    Object.fromEntries(Object.keys(defaultLimits).map((name) => [name, limit])),
  ) as unknown as z.ZodType<UsageLimits>,
  codes: z.strictObject({
    ...{ marksPerEmail: count, marksPerIp: count },
    ...{ rechecksPerMethod: count, rechecksPerEmail: count, rechecksPerIp: count },
    linksPerEmail: count,
  }),
  mailsPerDay: count.min(LEAST_MAILS_PER_DAY),
});

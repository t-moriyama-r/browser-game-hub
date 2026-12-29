import { z } from 'zod';
import {
  defaultLimits,
  type CheckOptions,
  type CoreOptions,
  type UsageLimits,
} from '@game-api/core';

type CheckRules = Omit<CheckOptions, 'reviewer' | 'runner' | 'fetchFile' | 'includeLocalhost'>;

/** お金と不正対策の値。知られると避けられるものが多いので、本番の値は、リポジトリに置かず設定から渡す。 */
export type ServiceRules = Pick<
  CoreOptions,
  'sellerRules' | 'payoutRules' | 'payoutHolds' | 'minimumAge' | 'monthlyLimit'
> &
  Required<Pick<CoreOptions, 'autoRefundMax' | 'gamesPerDeveloper'>> & {
    checks: CheckRules;
    limits: UsageLimits;
  };

/** 手元と、お金の動かない試しの環境で使う値。どれも仮の値で、本番の値とは違う。 */
export const practiceRules: ServiceRules = {
  sellerRules: { newDeveloperMonthlySales: 30_000, stopSalesAfterReports: 2 },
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
  checks: {
    gatherMs: 60_000,
    ...{ perDay: 5, idleDays: 30, monthlyBudget: 1_000, reporters: 2, falseReports: 3 },
    // 動かないと確かめた品を、人を待たずに返す範囲。
    refunds: { perOrder: 1_500, perMember: { count: 3, days: 30 }, perGame: 10, perDay: 10_000 },
    reviewWithin: { changed: 3 * 24 * 60 * 60_000, reported: 24 * 60 * 60_000 },
  },
  autoRefundMax: 1_500,
  gamesPerDeveloper: 5,
  minimumAge: 18,
  monthlyLimit: 10_000,
  limits: defaultLimits,
};

/** 知られると避けられるもの。練習用と同じ値は公開されているので、本番では使わない。 */
export const SECRET_RULES = [
  ...(['sellerRules', 'payoutHolds', 'checks', 'autoRefundMax', 'limits'] as const),
];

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
    newDeveloperMonthlySales: yen.nullable(),
    stopSalesAfterReports: count,
  }),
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
  checks: z.strictObject({
    ...{ perDay: count, gatherMs: count, idleDays: count, reporters: count, falseReports: count },
    // 上限がないと、AI の費用がいくらでも膨らむ。
    monthlyBudget: count,
    refunds: z
      .strictObject({
        ...{ perOrder: count, perGame: count, perDay: count },
        perMember: z.strictObject({ count, days: count }),
      })
      .nullable(),
    reviewWithin: z.strictObject({ changed: count, reported: count }),
  }),
  autoRefundMax: yen,
  gamesPerDeveloper: count,
  minimumAge: count.nullable(),
  monthlyLimit: count.nullable(),
  limits: z.strictObject(
    Object.fromEntries(Object.keys(defaultLimits).map((name) => [name, limit])),
  ) as unknown as z.ZodType<UsageLimits>,
});

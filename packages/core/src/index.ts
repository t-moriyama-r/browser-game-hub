import { randomInt } from 'node:crypto';
import { catalogService } from './catalog.ts';
import { checkService } from './checks.ts';
import { coinService } from './coins.ts';
import type { CoreContext, CoreOptions } from './context.ts';
import { developerService } from './developers.ts';
import { itemService } from './items.ts';
import { ledgerService } from './ledger.ts';
import { defaultLimits } from './limits.ts';
import { mailService } from './mails.ts';
import { memberService } from './members.ts';
import { isLocalhost, originService } from './origins.ts';
import { operationService } from './operations.ts';
import { orderService } from './orders.ts';
import { createPageFetcher } from './page-fetcher.ts';
import { paymentService } from './payments.ts';
import { payoutService } from './payouts.ts';
import { playerService } from './players.ts';
import { reportService } from './reports.ts';
import { sellerService } from './sellers.ts';

export type {
  AutoRefundRules,
  CheckOptions,
  CoinSettings,
  CoreOptions,
  OperatorAlert,
  PayoutRules,
  PayoutTerms,
  PurchaseAttempt,
  PurchaseDecision,
  PurchaseGuard,
  SellerRules,
} from './context.ts';
export type { OrderViewer } from './orders.ts';
export { MailRejectedError, type Mailer } from './mails.ts';
export type { Support } from './mail-text.ts';
export type { Payout } from './payouts.ts';
export type { WebhookResult } from './payments.ts';
export type { DeveloperActor, OperatorAction } from './audit.ts';
export type { AuditAction, MailLetter } from '@game-api/db';
export type { FetchPage } from './page-fetcher.ts';
export { SECRET_KEY_PREFIX } from './developers.ts';
export { ServiceError } from './errors.ts';
export { defaultLimits, type PurchaseLimits } from './limits.ts';
export { createFileFetcher, createPageFetcher, isPublicAddress } from './page-fetcher.ts';
export { generateSigningKey } from './players.ts';

/** 課金の土台。HTTP のことは知らないので、API、管理画面、ワーカーのどこからでも使える。 */
export function createCore(options: CoreOptions) {
  const context: CoreContext = {
    ...{ random: (max) => randomInt(max), sessionDays: 30, fetchPage: createPageFetcher() },
    ...{ sessionMaxDays: 90, chargeOnLocalhost: false, limits: defaultLimits },
    gamesPerDeveloper: 5,
    onOperatorAlert: () => Promise.resolve(),
    autoRefundMax: 1_500,
    ...options,
  };
  if (context.chargeOnLocalhost && !isLocalhost(context.issuer)) {
    throw new Error('chargeOnLocalhost は、サービスを localhost で動かすときだけ使えます');
  }
  if (context.checks?.includeLocalhost && !isLocalhost(context.issuer)) {
    throw new Error('includeLocalhost は、サービスを localhost で動かすときだけ使えます');
  }
  if (context.checks?.refunds && context.providers.some(({ isTest }) => !isTest)) {
    throw new Error('自動の返金は、まだ練習用の環境だけで使えます');
  }
  const purchases = orderService(context);
  const reports = reportService(context, purchases);
  return {
    /** 運営への問い合わせ先。 */
    contact: context.support.contact,
    ...developerService(context),
    ...sellerService(context),
    ...payoutService(context),
    ...operationService(context),
    ...catalogService(context),
    ...originService(context),
    ...playerService(context),
    ...memberService(context),
    ...purchases,
    ...checkService(context, reports),
    ...reports,
    ...coinService(context),
    ...paymentService(context),
    ...itemService(context),
    ...ledgerService(context),
    ...mailService(context),
  };
}

export type Core = ReturnType<typeof createCore>;

import { randomInt } from 'node:crypto';
import { catalogService } from './catalog.ts';
import { coinService } from './coins.ts';
import type { CoreContext, CoreOptions } from './context.ts';
import { developerService } from './developers.ts';
import { itemService } from './items.ts';
import { ledgerService } from './ledger.ts';
import { defaultLimits } from './limits.ts';
import { memberService } from './members.ts';
import { isLocalhost, originService } from './origins.ts';
import { orderService } from './orders.ts';
import { createPageFetcher } from './page-fetcher.ts';
import { paymentService } from './payments.ts';
import { playerService } from './players.ts';

export type {
  CoinSettings,
  CoreOptions,
  DeveloperAlert,
  PurchaseAttempt,
  PurchaseDecision,
  PurchaseGuard,
} from './context.ts';
export type { OrderViewer } from './orders.ts';
export type { WebhookResult } from './payments.ts';
export type { DeveloperActor } from './audit.ts';
export type { FetchPage } from './page-fetcher.ts';
export { SECRET_KEY_PREFIX } from './developers.ts';
export { ServiceError } from './errors.ts';
export { defaultLimits, type PurchaseLimits } from './limits.ts';
export { createPageFetcher, isPublicAddress } from './page-fetcher.ts';
export { generateSigningKey } from './players.ts';

/** 課金の土台。HTTP のことは知らないので、API、管理画面、ワーカーのどこからでも使える。 */
export function createCore(options: CoreOptions) {
  const context: CoreContext = {
    ...{ random: (max) => randomInt(max), sessionDays: 30, fetchPage: createPageFetcher() },
    ...{ sessionMaxDays: 90, chargeOnLocalhost: false, limits: defaultLimits },
    gamesPerDeveloper: 5,
    onDeveloperAlert: () => Promise.resolve(),
    autoRefundMax: 1_500,
    ...options,
  };
  if (context.chargeOnLocalhost && !isLocalhost(context.issuer)) {
    throw new Error('chargeOnLocalhost は、サービスを localhost で動かすときだけ使えます');
  }
  return {
    ...developerService(context),
    ...catalogService(context),
    ...originService(context),
    ...playerService(context),
    ...memberService(context),
    ...orderService(context),
    ...coinService(context),
    ...paymentService(context),
    ...itemService(context),
    ...ledgerService(context),
  };
}

export type Core = ReturnType<typeof createCore>;

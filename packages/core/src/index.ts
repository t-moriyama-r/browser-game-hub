import { randomInt } from 'node:crypto';
import { catalogService } from './catalog.ts';
import { coinService } from './coins.ts';
import type { CoreContext, CoreOptions } from './context.ts';
import { developerService } from './developers.ts';
import { itemService } from './items.ts';
import { ledgerService } from './ledger.ts';
import { memberService } from './members.ts';
import { originService } from './origins.ts';
import { orderService } from './orders.ts';
import { createPageFetcher } from './page-fetcher.ts';
import { paymentService } from './payments.ts';
import { playerService } from './players.ts';

export type {
  CoinSettings,
  CoreOptions,
  PurchaseAttempt,
  PurchaseDecision,
  PurchaseGuard,
} from './context.ts';
export type { OrderViewer } from './orders.ts';
export type { WebhookResult } from './payments.ts';
export { ServiceError } from './errors.ts';
export { createPageFetcher, isPublicAddress } from './page-fetcher.ts';
export { generateSigningKey } from './players.ts';

/** 課金の土台。HTTP のことは知らないので、API、管理画面、ワーカーのどこからでも使える。 */
export function createCore(options: CoreOptions) {
  const context: CoreContext = {
    ...{ random: (max) => randomInt(max), sessionDays: 30, fetchPage: createPageFetcher() },
    autoRefundMax: 1_500,
    ...options,
  };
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

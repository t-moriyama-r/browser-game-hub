import { randomInt } from 'node:crypto';
import { catalogService } from './catalog.ts';
import type { CoreContext, CoreOptions } from './context.ts';
import { developerService } from './developers.ts';
import { itemService } from './items.ts';
import { ledgerService } from './ledger.ts';
import { orderService } from './orders.ts';
import { paymentService } from './payments.ts';
import { playerService } from './players.ts';

export type { CoreOptions, PurchaseAttempt, PurchaseDecision, PurchaseGuard } from './context.ts';
export type { OrderViewer } from './orders.ts';
export type { WebhookResult } from './payments.ts';
export { HubError } from './errors.ts';
export { generateSigningKey } from './players.ts';

/** 課金の土台。HTTP のことは知らないので、API、管理画面、ワーカーのどこからでも使える。 */
export function createCore(options: CoreOptions) {
  const context: CoreContext = { random: (max) => randomInt(max), ...options };
  return {
    ...developerService(context),
    ...catalogService(context),
    ...playerService(context),
    ...orderService(context),
    ...paymentService(context),
    ...itemService(context),
    ...ledgerService(context),
  };
}

export type Core = ReturnType<typeof createCore>;

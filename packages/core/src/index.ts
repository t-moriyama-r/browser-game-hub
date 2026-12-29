import { flagService } from './flags.ts';
import { randomInt } from 'node:crypto';
import type { OperatorAlert, Transaction } from '@game-api/db';
import { catalogService } from './catalog.ts';
import { checkoutService } from './checkouts.ts';
import { checkService } from './checks.ts';
import type { CoreContext, CoreOptions, StepOptions } from './context.ts';
import { countryService } from './countries.ts';
import { stopService } from './stops.ts';
import { developerService } from './developers.ts';
import { holdService } from './holds.ts';
import { itemService } from './items.ts';
import { ledgerAuditService } from './ledger-audit.ts';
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
import { alertService } from './alerts.ts';
import { postgresQueue, type WorkOptions } from './queue.ts';
import { reportService } from './reports.ts';
import { sellerService } from './sellers.ts';
import { webhookService } from './webhooks.ts';

export type {
  AutoRefundRules,
  CheckOptions,
  CoreOptions,
  HoldRule,
  PayoutRules,
  PayoutTerms,
  PurchaseAttempt,
  PurchaseDecision,
  PurchaseGuard,
  SellerRules,
} from './context.ts';
export type { OperatorAlert } from '@game-api/db';
export type { OrderViewer } from './orders.ts';
export { MailRejectedError, type Mailer } from './mails.ts';
export { writeLoginCode, type Support } from './mail-text.ts';
export { payoutPeriod, type Payout } from './payouts.ts';
export { today } from './calendar.ts';
export type { WebhookResult } from './payments.ts';
export type { JobQueue, QueuedJob } from './queue.ts';
export type { DeveloperActor, OperatorAction } from './audit.ts';
export type { AuditAction, MailLetter } from '@game-api/db';
export type { FetchPage } from './page-fetcher.ts';
export { SECRET_KEY_PREFIX } from './developers.ts';
export { ServiceError } from './errors.ts';
export { defaultLimits, type UsageLimits } from './limits.ts';
export { createFileFetcher, createPageFetcher, isPublicAddress } from './page-fetcher.ts';
export { generateSigningKey } from './players.ts';

/** 課金の土台。HTTP のことは知らないので、API、管理画面、ワーカーのどこからでも使える。 */
export function createCore(options: CoreOptions) {
  const context: CoreContext = {
    ...{ random: (max) => randomInt(max), sessionDays: 30, fetchPage: createPageFetcher() },
    ...{ sessionMaxDays: 90, chargeOnLocalhost: false, limits: defaultLimits },
    gamesPerDeveloper: 5,
    formerOrigins: [],
    queue: null,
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
  if (!context.operatorEmail && context.providers.some(({ isTest }) => !isTest)) {
    // 見る人がいないまま、期限が来て正しい品が止まるのを防ぐ。
    throw new Error('本物のお金を動かすときは、運営への知らせを受け取るアドレスを入れてください');
  }
  if (!context.support.contact.trim() && context.providers.some(({ isTest }) => !isTest)) {
    throw new Error('本物のお金を動かすときは、メールに載せる問い合わせ先を入れてください');
  }
  const alerts = alertService(context);
  const alsoTell = context.onOperatorAlert;
  context.onOperatorAlert = async (alert) => {
    await alerts.postAlert(alert);
    await alsoTell(alert);
  };
  const mails = mailService(context);
  const purchases = orderService(context);
  const reports = reportService(context);
  const tell = {
    postAlert: (alert: OperatorAlert, tx: Transaction) => alerts.postAlert(alert, tx),
    alsoTell,
  };
  const holds = holdService(context, tell);
  const { applyPaymentEvent, reportTrouble, ...payments } = paymentService(context, tell);
  const { applyPayoutEvent, ...payouts } = payoutService(context, holds);
  const ownQueue = postgresQueue(context.db);
  const webhooks = webhookService(context, {
    ...{ queue: context.queue ?? ownQueue, applyPaymentEvent, applyPayoutEvent, reportTrouble },
  });
  return {
    /** 運営への問い合わせ先。 */
    contact: context.support.contact,
    ...developerService(context),
    ...sellerService(context),
    ...holds,
    ...payouts,
    ...operationService(context),
    ...catalogService(context),
    ...originService(context),
    ...playerService(context),
    ...memberService(context),
    ...purchases,
    ...checkoutService(context),
    ...countryService(context),
    ...stopService(context),
    ...checkService(context, reports),
    ...reports,
    ...payments,
    ...webhooks,
    ...flagService(context, tell),
    ...itemService(context),
    ...ledgerService(context),
    ...ledgerAuditService(context),
    /** 同じデータベースの列にあるものを片付ける。signal が止まるまで待ち続け、once なら空になったら戻る。 */
    workQueue: (options?: WorkOptions): Promise<number> => ownQueue.work(webhooks.runJob, options),
    retryFailedJobs: () => ownQueue.retryFailed(),
    forgetFailedJobs: () => ownQueue.forgetFailed(),
    /** 送る時刻が来たメールを、すべて送る。運営への知らせも、ここで送る。 */
    async deliverMails(options: StepOptions = {}): Promise<number> {
      await alerts.deliverAlerts();
      return mails.deliverMails(options);
    },
  };
}

export type Core = ReturnType<typeof createCore>;

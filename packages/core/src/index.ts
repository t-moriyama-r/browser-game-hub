import { flagService } from './flags.ts';
import { randomInt } from 'node:crypto';
import type { OperatorAlert, Transaction } from '@game-api/db';
import { catalogService } from './catalog.ts';
import { cardHoldService } from './card-holds.ts';
import { cardService } from './cards.ts';
import { checkoutService } from './checkouts.ts';
import { checkPictureService } from './check-pictures.ts';
import { pictureHoldService } from './picture-holds.ts';
import { checkService } from './checks.ts';
import type { CoreContext, CoreOptions, StepOptions } from './context.ts';
import { countryService } from './countries.ts';
import { lossService } from './loss-limit.ts';
import { stopService } from './stops.ts';
import { developerService } from './developers.ts';
import { withErrands } from './errands.ts';
import { guideFileService, thenGuides } from './guide-files.ts';
import { guideService } from './guides.ts';
import { holdService } from './holds.ts';
import { defaultItemDataLimits, itemDataService } from './item-data.ts';
import { itemKeyService } from './item-keys.ts';
import { itemService } from './items.ts';
import { ledgerAuditService } from './ledger-audit.ts';
import { ledgerService } from './ledger.ts';
import { lostSecretService } from './lost-secret.ts';
import { defaultLimits } from './limits.ts';
import { mailShareService } from './mail-share.ts';
import { mailService } from './mails.ts';
import { memberService } from './members.ts';
import { isLocalhost, originService } from './origins.ts';
import { saleService } from './sales.ts';
import { siteListService } from './site-list.ts';
import { operationService } from './operations.ts';
import { orderService } from './orders.ts';
import { createPageFetcher } from './page-fetcher.ts';
import { paymentService } from './payments.ts';
import { bankService } from './banks.ts';
import { payoutService } from './payouts.ts';
import { refundApprovalService } from './refund-approvals.ts';
import { isGameId } from './ids.ts';
import { copyMarks } from './marks.ts';
import { playerService } from './players.ts';
import { proofService } from './proofs.ts';
import { alertService } from './alerts.ts';
import { ERRANDS, postgresQueue, type WorkOptions } from './queue.ts';
import { reportService } from './reports.ts';
import { savedCardService } from './saved-cards.ts';
import { holdPurchaseService } from './hold-purchase.ts';
import { sellerService } from './sellers.ts';
import { webhookService } from './webhooks.ts';

export type {
  AutoRefundRules,
  CheckOptions,
  PictureArchive,
  PictureHolds,
  PictureStore,
  CoreOptions,
  HoldRule,
  HoldSizeRule,
  LossRule,
  PayoutRules,
  PayoutTerms,
  PurchaseAttempt,
  PurchaseDecision,
  PurchaseGuard,
  SellerRules,
} from './context.ts';
export type { OperatorAlert } from '@game-api/db';
export type { OrderViewer } from './orders.ts';
export { MailRejectedError, type Mail, type Mailer } from './mails.ts';
export { writeLoginCode, type Support } from './mail-text.ts';
export { payoutPeriod, type Payout } from './payouts.ts';
export { refundStatementOf } from './refund-approvals.ts';
export { requestKey, statementChallenge } from './payout-statement.ts';
export {
  readPayoutWork,
  writePayoutRun,
  writeRefunds,
  type ApprovedPayout,
  type LedgerRow,
  type PayoutNews,
  type PayoutWork,
  type RefundNews,
  type RefundRequest,
} from './payout-work.ts';
export { today } from './calendar.ts';
export { closingPayout, developerShare, paymentFee, termsFor } from './settlement.ts';
export type { WebhookResult } from './payments.ts';
export { ERRANDS, retrySeconds } from './queue.ts';
export type { ErrandKind, JobKind, JobQueue, QueuedJob, WorkOptions } from './queue.ts';
export type { DeveloperActor, OperatorAction } from './audit.ts';
export type { AuditAction, MailLetter, RefundWait } from '@game-api/db';
export type { FetchPage } from './page-fetcher.ts';
export { defaultItemDataLimits, type ItemDataLimits } from './item-data.ts';
export { SECRET_KEY_PREFIX } from './developers.ts';
export { newGameId, readFormerGames } from './ids.ts';
export type { LostSecret, Recovered } from './lost-secret.ts';
export { ServiceError } from './errors.ts';
export { LEAST_MAILS_PER_DAY } from './mail-share.ts';
export { defaultLimits, type UsageLimits } from './limits.ts';
export { createFileFetcher, createPageFetcher, isPublicAddress } from './page-fetcher.ts';
export { generateSigningKey } from './players.ts';
export { generateProofKey } from './proofs.ts';
export type { ChangeMarks, Mark } from './marks.ts';
export type { GuideFiles } from './guide-files.ts';

/** 課金の土台。HTTP のことは知らないので、API、管理画面、ワーカーのどこからでも使える。 */
export function createCore(options: CoreOptions) {
  const context: CoreContext = {
    ...{ random: (max) => randomInt(max), sessionDays: 30, fetchPage: createPageFetcher() },
    ...{ chargeOnLocalhost: false, limits: defaultLimits },
    gamesPerDeveloper: 5,
    formerOrigins: [],
    siteList: null,
    lossRule: null,
    ...{ queue: null, marks: null, guideFiles: null, otherProofKeys: [], proofDays: 7 },
    ...{ formerItemSecrets: [], formerGames: new Set<string>() },
    itemDataLimits: defaultItemDataLimits,
    onOperatorAlert: () => Promise.resolve(),
    autoRefundMax: 1_500,
    cardRule: { monthlyLimit: null, stopDays: 365, savedPerDay: null },
    holdRule: null,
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
  if (!context.siteList && context.providers.some(({ isTest }) => !isTest)) {
    throw new Error('本物のお金を動かすときは、危険なサイトの一覧を渡してください');
  }
  if (!context.lossRule && context.providers.some(({ isTest }) => !isTest)) {
    throw new Error('本物のお金を動かすときは、申し立てで失うおそれのある額の上限を渡してください');
  }
  const alerts = alertService(context);
  const alsoTell = context.onOperatorAlert;
  context.onOperatorAlert = async (alert) => {
    await alerts.postAlert(alert);
    await alsoTell(alert);
  };
  const mailShare = mailShareService(context);
  const mails = mailService(context, mailShare);
  const purchases = orderService(context);
  const reports = thenGuides(reportService(context), ['reportOrder', 'settleReports']);
  const tell = {
    postAlert: (alert: OperatorAlert, tx: Transaction) => alerts.postAlert(alert, tx),
    alsoTell,
  };
  const holds = holdService(context, tell);
  const { applyPaymentEvent, reportTrouble, ...payments } = paymentService(context, tell);
  const { applyPayoutEvent, ...payouts } = payoutService(context, holds, tell);
  const ownQueue = postgresQueue(context.db);
  const queue = context.queue ?? ownQueue;
  const checkouts = checkoutService(context);
  const cardHolds = cardHoldService(context, tell);
  const cards = cardService(context);
  const savedCards = savedCardService(context);
  const { opensHolds, ...holdPurchases } = holdPurchaseService(context);
  const items = itemService(context);
  const banks = bankService(context);
  const { playerJwk, ...players } = playerService(context);
  const { boxFor, keysOf, lockedKeys, settledItems, canRead, isSettled, seal, ...itemKeys } =
    itemKeyService(context);
  // 自動の確認の結果が変わると、直し方を説明に載せ直す。
  const checks = thenGuides(
    checkService(context, { ...reports, lockedKeys, settledItems, isSettled }),
    [
      ...(['runChecks', 'watchPages', 'recheckProduct', 'setCheckHint'] as const),
      ...(['dismissKeepNotice', 'objectToCheck', 'decideCheck', 'repeatCheck'] as const),
    ],
  );
  const { proofJwks, signItemData, ...proofs } = proofService(context, { ...items, boxFor });
  const catalog = catalogService(context);
  const origins = originService(context, tell);
  const itemData = itemDataService(context, { keysOf, signItemData });
  /** 送る時刻が来たメールを、すべて送る。運営への知らせも、ここで送る。 */
  const deliverMails = async (options: StepOptions = {}): Promise<number> => {
    await alerts.deliverAlerts();
    return mails.deliverMails(options);
  };
  const webhooks = webhookService(context, {
    ...{ queue, applyPaymentEvent, applyPayoutEvent, reportTrouble },
    errands: {
      mails: deliverMails,
      checks: (step) => checks.runChecks(step),
      checkouts: async (step) => {
        try {
          await cardHolds.settleCardHolds(step);
        } finally {
          await checkouts.closeStoppedCheckouts();
        }
      },
      marks: (step) => copyMarks(context.db, context.marks, step),
      cards: (step) => cards.identifyCards(step),
      saved_cards: (step) => savedCards.settleSavedCards(step),
      guides: (step) => guideFiles.writeGuides(step),
    },
  });
  const developers = developerService(context);
  const guides = guideService(context, { ...catalog, ...itemData, ...developers, ...checks });
  const guideFiles = guideFileService(context, guides);
  const core = withErrands(
    queue,
    {
      /** 運営への問い合わせ先。 */
      contact: context.support.contact,
      ...developers,
      /** こちらで作ったゲームの番号か。データベースには聞かない。 */
      isGameId: (value: string) => isGameId(context, value),
      ...sellerService(context),
      ...banks,
      ...holds,
      ...payouts,
      ...refundApprovalService(context),
      ...operationService(context, banks),
      ...checkPictureService(context),
      ...pictureHoldService(context),
      ...catalog,
      ...origins,
      ...saleService(context, { ...catalog, ...origins }),
      ...siteListService(context, tell),
      ...players,
      ...proofs,
      ...itemKeys,
      ...lostSecretService(context, { canRead, seal, postAlert: tell.postAlert }),
      ...itemData,
      ...guides,
      /** 開発者のサーバーが、トークンを自分で確かめるための公開鍵。 */
      jwks: async () => ({ keys: [await playerJwk()] }),
      /** 証明を確かめるための公開鍵。トークンの分と混ぜると、証明をログインの代わりに通すサーバーが出る。 */
      proofKeys: async () => ({ keys: await proofJwks() }),
      ...memberService(context),
      ...purchases,
      ...checkouts,
      ...cardHolds,
      ...countryService(context),
      ...cards,
      ...savedCards,
      ...holdPurchases,
      /** 買うブラウザを見分ける印を、渡しておくか。 */
      marksBrowsers: savedCards.savesCards || opensHolds,
      ...stopService(context),
      ...lossService(context),
      ...checks,
      ...reports,
      ...payments,
      ...webhooks,
      ...flagService(context, tell),
      ...items,
      ...ledgerService(context),
      ...ledgerAuditService(context),
      retryFailedJobs: () => ownQueue.retryFailed(),
      forgetFailedJobs: () => ownQueue.forgetFailed(),
      deliverMails,
      mailShare,
      postNewLogin: mails.postNewLogin,
      postLinked: mails.postLinked,
      /**
       * 頼まれたときに動く仕事のすべてに、見に行くように頼む。列に入れそこねた分も、時間がたって決まる分も、これで動く。
       * 日に何度か動かす。入れられなければ、例外を投げる。止めたカードは、同じ見回りの tidyCards が見分けるので頼まない。
       */
      askErrands: async (): Promise<void> => {
        const at = new Date().toISOString();
        await Promise.all(
          ERRANDS.filter((kind) => kind !== 'cards').map((kind) => queue.send({ kind, at })),
        );
      },
    },
    context.marks ? [] : ['marks'],
  );
  return {
    ...core,
    /** 同じデータベースの列にあるものを片付ける。signal が止まるまで待ち続け、once なら空になったら戻る。 */
    workQueue: (options?: WorkOptions): Promise<number> => ownQueue.work(core.runJob, options),
  };
}

export type Core = ReturnType<typeof createCore>;

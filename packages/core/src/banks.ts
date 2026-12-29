import { and, eq, gte, isNotNull, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { BankChangeAnswer, BankView, StartSellingView } from '@game-api/contracts';
import { schema, type Database, type OperatorAlert, type Transaction } from '@game-api/db';
import type { PayoutAccount, PayoutProvider } from '@game-api/payments';
import {
  actorOf,
  operatorActor,
  record,
  type DeveloperActor,
  type OperatorAction,
} from './audit.ts';
import { monthStart } from './calendar.ts';
import type { CoreContext } from './context.ts';
import { ServiceError, notFound } from './errors.ts';
import { requireBankCheck, requireBankRequest } from './limits.ts';
import { post } from './mails.ts';

const {
  developerBanks,
  developerPasskeys,
  developers,
  developerTokens,
  orders,
  payoutAccounts,
  users,
} = schema;

type Account = typeof payoutAccounts.$inferSelect;

const DAY_MS = 24 * 60 * 60 * 1000;
/** 手続きが済んでから、口座が替わったと分かるまで待つ長さ。過ぎたら、手続きをやり直してもらう。 */
const LIFE_MS = { confirmed: DAY_MS, allowed: 7 * DAY_MS };

/** いまの手続き。期限が過ぎたものは、なかったことにする。 */
export function bankChangeOf({
  bankChange: state,
  bankChangeSince: since,
}: Pick<Account, 'bankChange' | 'bankChangeSince'>): Account['bankChange'] {
  if (state !== 'confirmed' && state !== 'allowed') return state;
  return since && Date.now() - since.getTime() < LIFE_MS[state] ? state : null;
}

/** 口座が本人のものと確かめられるまで、振り込まない。 */
export const isBankHeld = (account: Pick<Account, 'bankChange' | 'bankChangeSince'>) =>
  ['requested', 'allowed', 'held', 'reopened'].includes(bankChangeOf(account) ?? '');

const NO_CHANGE = { bankChange: null, bankHolder: null, bankChangeSince: null };

/** パスキーで確かめて始めた手続きを、取り消す。 */
export const dropConfirmed = (db: Pick<Database, 'update'>, developerId: string) =>
  db
    .update(payoutAccounts)
    .set(NO_CHANGE)
    .where(
      and(eq(payoutAccounts.developerId, developerId), eq(payoutAccounts.bankChange, 'confirmed')),
    );

/**
 * 口座が替わったときに、残す内容。パスキーで確かめていなければ、運営が見るまで振り込まない。
 * 口座の名義は入れた人が書くだけなので、申し込みと同じでも、本人の口座とは決めない。
 */
function afterChange(account: Account) {
  const state = bankChangeOf(account);
  if (state === 'confirmed') return NO_CHANGE;
  const isAsked = state === 'allowed' || state === 'held' || state === 'reopened';
  return {
    ...{ bankChange: 'held' as const, bankChangeSince: new Date() },
    bankHolder: isAsked ? account.bankHolder : null,
  };
}

/**
 * 振込先の状態と口座を、振込の会社に聞いて控える。知らない口座なら null。
 * updatedAt には、聞いた時刻を入れる。もっとあとに聞いた返事がもう入っていれば、古いほうは捨てる。
 * 知らせの順番が入れ替わっても、同時に片付けても、最後はいまの状態になる。
 * 返事を待つ間は、データベースの接続も行も押さえない。
 */
export async function refreshAccount(
  { db, onOperatorAlert }: Pick<CoreContext, 'db' | 'onOperatorAlert'>,
  provider: PayoutProvider,
  reference: string,
  actor: string,
): Promise<{ hasNewBank: boolean } | null> {
  const { name } = provider;
  const mine = and(eq(payoutAccounts.provider, name), eq(payoutAccounts.reference, reference));
  // 機械ごとの時計のずれで順番を間違えないように、データベースの時計を使う。
  const [known] = await db
    .select({ now: sql`now()`.mapWith(orders.createdAt) })
    .from(payoutAccounts)
    .where(mine);
  if (!known) return null;
  const { status, bank } = await provider.getAccount(reference);
  const alerts: OperatorAlert[] = [];
  const hasNewBank = await db.transaction(async (tx) => {
    const [account] = await tx
      .select()
      .from(payoutAccounts)
      .where(and(mine, lte(payoutAccounts.updatedAt, known.now)))
      .for('update');
    if (!account) return false;
    const { developerId } = account;
    const isFirst = bank !== null && account.bankSince === null;
    const isNew = account.bankSince !== null && account.bankId !== (bank?.id ?? null);
    // 口座を消しただけのときは、次の口座が入るまで、手続きを続ける。
    // 期限が過ぎた手続きは、書かれた名義と一緒に消す。
    const isExpired = account.bankChange !== null && bankChangeOf(account) === null;
    const change = isNew && bank ? afterChange(account) : null;
    await tx
      .update(payoutAccounts)
      .set({
        ...{ status, updatedAt: known.now, bankId: bank?.id ?? null },
        ...(isFirst ? { bankSince: known.now } : {}),
        ...(isNew ? { bankChangedAt: new Date() } : {}),
        ...(change ?? (isExpired ? NO_CHANGE : {})),
      })
      .where(mine);
    await keepBank(tx, { developerId, provider: name, fingerprint: bank?.fingerprint ?? null });
    await record(tx, {
      ...{ actor, action: 'developer.payout_account_changed', developerId },
      detail: { provider: name, status },
    });
    if (!change || !bank) return isNew;
    const held = change.bankChange === 'held';
    await record(tx, { actor, action: 'developer.bank_changed', developerId, detail: { held } });
    const developer = await tx.query.developers.findFirst({
      where: eq(developers.id, developerId),
    });
    if (developer)
      await post(
        tx,
        developer.userId,
        { kind: 'bank_changed', held },
        `bank:${bank.id}:${Date.now()}`,
      );
    if (held) {
      const state = change.bankHolder ? 'entered' : 'held';
      alerts.push({ kind: 'bank_change', developerId, state });
    }
    return true;
  });
  for (const alert of alerts) await onOperatorAlert(alert);
  return { hasNewBank };
}

/** いまの口座の番号を控える。前の口座は、替わった時刻を付けて残す。 */
async function keepBank(
  tx: Transaction,
  {
    developerId,
    provider,
    fingerprint,
  }: Omit<typeof developerBanks.$inferSelect, 'leftAt' | 'fingerprint'> & {
    fingerprint: string | null;
  },
): Promise<void> {
  await tx
    .update(developerBanks)
    .set({ leftAt: sql`now()` })
    .where(
      and(
        ...[eq(developerBanks.developerId, developerId), isNull(developerBanks.leftAt)],
        fingerprint === null
          ? undefined
          : or(ne(developerBanks.provider, provider), ne(developerBanks.fingerprint, fingerprint)),
      ),
    );
  if (fingerprint === null) return;
  const { developerId: owner, provider: company, fingerprint: number } = developerBanks;
  await tx
    .insert(developerBanks)
    .values({ developerId, provider, fingerprint })
    .onConflictDoUpdate({ target: [owner, company, number], set: { leftAt: null } });
}

/** いま使っているか、今月の間に使っていた口座。 */
export const usedThisMonth = (leftAt: AnyPgColumn = developerBanks.leftAt) =>
  or(isNull(leftAt), gte(leftAt, monthStart()));

export type BankNames = ReturnType<typeof bankService>['bankNames'];

/** 振込先の口座を替える手続き。メールを取られただけでは、替えられないようにする。 */
export function bankService(context: CoreContext) {
  const { db, payoutProviders, onOperatorAlert } = context;

  const find = async (developerId: string) =>
    db.query.payoutAccounts.findFirst({ where: eq(payoutAccounts.developerId, developerId) });

  /** まだ1回も口座を聞いていなければ、聞いてから返す。 */
  const known = async (actor: DeveloperActor) => {
    const account = await find(actor.developerId);
    const provider = payoutProviders.find(({ name }) => name === account?.provider);
    if (!account || account.bankSince || !provider) return account;
    await refreshAccount(context, provider, account.reference, actorOf(actor));
    return find(actor.developerId);
  };

  const refuse = () =>
    new ServiceError('conflict', {
      ja: '振込先の手続きが進んでいます。画面を読み込み直してください',
      en: 'The bank account change has moved on. Reload the page',
    });

  /** 口座が入っている人の行を押さえてから、手続きを変える。 */
  async function update(
    developerId: string,
    from: Account['bankChange'][],
    changes: Partial<Account>,
    entry: Omit<Parameters<typeof record>[1], 'developerId'>,
    {
      letter,
      at,
      dropsPasskeys = false,
    }: {
      letter?: 'requested' | 'allowed' | 'reopened' | 'denied' | 'released';
      at?: string;
      /** パスキーをなくした人の分を、拾った人が使えないようにする。 */
      dropsPasskeys?: boolean;
    } = {},
  ): Promise<void> {
    await db.transaction(async (tx) => {
      // パスキーを足すのと、消すのが重ならないようにする。
      await tx
        .select({ id: developers.id })
        .from(developers)
        .where(eq(developers.id, developerId))
        .for('no key update');
      const [account] = await tx
        .select()
        .from(payoutAccounts)
        .where(
          and(eq(payoutAccounts.developerId, developerId), isNotNull(payoutAccounts.bankSince)),
        )
        .for('update');
      if (!account) throw notFound('振込先');
      if (!from.includes(bankChangeOf(account))) throw refuse();
      // 見せたあとで、また別の口座に替わっていれば、見ていない口座を認めることになる。
      if (at && account.bankChangeSince?.toISOString() !== at) throw refuse();
      if (letter === 'released' && !account.bankId) {
        throw new ServiceError('conflict', {
          ja: 'いまは口座が入っていません。口座が入ってから決めてください',
          en: 'There is no bank account right now. Decide after one is added',
        });
      }
      await tx
        .update(payoutAccounts)
        .set(changes)
        .where(eq(payoutAccounts.developerId, developerId));
      // 消してから、合言葉を消す。逆の順だと、同時に確かめた人の合言葉が残る。
      if (dropsPasskeys)
        for (const table of [developerPasskeys, developerTokens])
          await tx.delete(table).where(eq(table.developerId, developerId));
      await record(tx, { ...entry, developerId });
      const developer = await tx.query.developers.findFirst({
        where: eq(developers.id, developerId),
      });
      const owner =
        developer && (await tx.query.users.findFirst({ where: eq(users.id, developer.userId) }));
      if (letter === 'reopened' && owner?.deletedAt) {
        throw new ServiceError('conflict', {
          ja: '退会した人なので、口座を入れ直してもらえません',
          en: 'This member has left, so they cannot enter a bank account again',
        });
      }
      if (letter && developer)
        await post(
          tx,
          developer.userId,
          { kind: 'bank_change', state: letter },
          `bank_change:${developerId}:${letter}:${Date.now()}`,
        );
    });
  }

  return {
    /** 先月までに使わなくなった口座の番号を消す。 */
    async forgetBanks(): Promise<void> {
      await db.delete(developerBanks).where(lt(developerBanks.leftAt, monthStart()));
    },

    async viewBank(developerId: string): Promise<BankView & { since: Date | null }> {
      const account = await find(developerId);
      const change = account ? bankChangeOf(account) : null;
      const passkeys = await db.$count(
        developerPasskeys,
        eq(developerPasskeys.developerId, developerId),
      );
      return {
        // 前から使っている人の口座は、まだ聞いていないだけのことがある。
        ...{ registered: Boolean(account?.bankSince) || account?.status === 'ready', passkeys },
        change: change === 'confirmed' ? null : change,
        since: account?.bankSince ?? null,
      };
    },

    /** 口座を替える入力欄を開く。isConfirmed は、いまパスキーで本人と確かめたところか。 */
    async startBankChange(
      actor: DeveloperActor,
      { isConfirmed }: { isConfirmed: boolean },
    ): Promise<StartSellingView['action']> {
      const { developerId } = actor;
      await requireBankCheck(context, developerId);
      const account = await known(actor);
      if (!account?.bankSince) throw notFound('振込先');
      const state = bankChangeOf(account);
      const isOpened = state === 'allowed' || state === 'reopened';
      if (!isConfirmed && !isOpened) {
        throw new ServiceError('forbidden', {
          ja: '振込先を替えるには、パスキーで確かめてください',
          en: 'Confirm with your passkey to change your bank account',
        });
      }
      const provider = payoutProviders.find(({ name }) => name === account.provider);
      if (!provider) throw notFound('振込の会社');
      // 運営が見ている間は、パスキーで確かめて替えても、運営が見るまで止めたままにする。
      if (isConfirmed && state !== 'held' && !isOpened) {
        await update(
          developerId,
          [null, 'confirmed'],
          { ...NO_CHANGE, bankChange: 'confirmed', bankChangeSince: new Date() },
          {
            actor: actorOf(actor),
            action: 'developer.bank_change_allowed',
            detail: { by: 'passkey' },
          },
        );
      }
      const action = await provider.startBankChange(account.reference);
      // 入力欄のない会社では、もう済んでいる。
      if (action.type === 'none')
        await refreshAccount(context, provider, account.reference, actorOf(actor));
      return action;
    },

    /** 入力欄を閉じたあとで、口座が替わったかを会社に聞く。通知を待たずに、手続きを終えられる。 */
    async checkBankChange(actor: DeveloperActor): Promise<void> {
      await requireBankCheck(context, actor.developerId);
      const account = await find(actor.developerId);
      const provider = payoutProviders.find(({ name }) => name === account?.provider);
      if (account && provider)
        await refreshAccount(context, provider, account.reference, actorOf(actor));
    },

    /** パスキーがない人が、運営に確かめてもらう。答えが出るまで、振込は止まる。 */
    async requestBankChange(actor: DeveloperActor, holder: string): Promise<void> {
      const { developerId } = actor;
      await requireBankRequest(context, developerId);
      await known(actor);
      await update(
        developerId,
        [null, 'confirmed'],
        { bankChange: 'requested', bankHolder: holder, bankChangeSince: new Date() },
        { actor: actorOf(actor), action: 'developer.bank_change_requested' },
        { letter: 'requested' },
      );
      await onOperatorAlert({ kind: 'bank_change', developerId, state: 'requested' });
    },

    cancelBankChange: (actor: DeveloperActor): Promise<void> =>
      update(actor.developerId, ['requested', 'allowed'], NO_CHANGE, {
        ...{ actor: actorOf(actor), action: 'developer.bank_change_canceled' },
      }),

    /** 運営が答える。allow は替えてよい、deny は替えさせない、release は、替わった口座に振り込んでよい、reopen は、入れ直してもらう。 */
    async answerBankChange(
      developerId: string,
      { answer, at }: { answer: BankChangeAnswer; at: string },
      by: OperatorAction,
    ): Promise<void> {
      const entry = { actor: operatorActor(by), detail: { reason: by.reason } };
      // 見せたあとで替わっていれば、ここで気付いて、下の時刻の照合で断る。
      const account = await find(developerId);
      const provider = payoutProviders.find(({ name }) => name === account?.provider);
      if (answer === 'release' && account && provider)
        await refreshAccount(context, provider, account.reference, 'system');
      if (answer === 'allow')
        return update(
          developerId,
          ['requested'],
          { bankChange: 'allowed', bankChangeSince: new Date() },
          { ...entry, action: 'developer.bank_change_allowed' },
          { letter: 'allowed', at, dropsPasskeys: true },
        );
      if (answer === 'reopen')
        return update(
          developerId,
          ['held'],
          // 違う口座が入っているので、期限は付けない。過ぎて振り込まれることがないようにする。
          { bankChange: 'reopened', bankChangeSince: new Date() },
          { ...entry, action: 'developer.bank_change_reopened' },
          { letter: 'reopened', at, dropsPasskeys: true },
        );
      if (answer === 'deny')
        return update(
          developerId,
          ['requested', 'allowed'],
          NO_CHANGE,
          { ...entry, action: 'developer.bank_change_denied' },
          { letter: 'denied', at },
        );
      return update(
        developerId,
        ['held', 'reopened'],
        NO_CHANGE,
        { ...entry, action: 'developer.bank_change_released' },
        { letter: 'released', at },
      );
    },

    /** パスキーを足す。記録と、本人への知らせも、同じ取引で残す。 */
    async addPasskey(
      this: void,
      developerId: string,
      save: (tx: Transaction) => Promise<void>,
    ): Promise<void> {
      await db.transaction(async (tx) => {
        const [developer] = await tx
          .select({ userId: developers.userId })
          .from(developers)
          .where(eq(developers.id, developerId))
          .for('no key update');
        if (!developer) throw notFound('開発者');
        await save(tx);
        await record(tx, {
          ...{ actor: `developer:${developerId}`, action: 'developer.passkey_added', developerId },
        });
        const key = `passkey:${developerId}:${Date.now()}`;
        await post(tx, developer.userId, { kind: 'passkey_added' }, key);
      });
    },

    /** 運営が見比べる名前。会社に聞けなければ、どちらも null。 */
    async bankNames(
      developerId: string,
    ): Promise<Pick<PayoutAccount, 'name'> & { holder: string | null; account: string | null }> {
      const account = await find(developerId);
      const provider = payoutProviders.find(({ name }) => name === account?.provider);
      const found = account && (await provider?.getAccount(account.reference).catch(() => null));
      const { holder = null, label = null } = found?.bank ?? {};
      return { name: found?.name ?? null, holder, account: label };
    },
  };
}

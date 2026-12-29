import { and, eq, isNotNull, lte, sql } from 'drizzle-orm';
import type { BankChangeAnswer, BankView, StartSellingView } from '@game-api/contracts';
import { schema, type OperatorAlert, type Transaction } from '@game-api/db';
import type { PayoutAccount, PayoutProvider } from '@game-api/payments';
import {
  actorOf,
  operatorActor,
  record,
  type DeveloperActor,
  type OperatorAction,
} from './audit.ts';
import type { CoreContext } from './context.ts';
import { ServiceError, notFound } from './errors.ts';
import { post } from './mails.ts';

const { developerPasskeys, developers, orders, payoutAccounts } = schema;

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
  ['requested', 'allowed', 'held'].includes(bankChangeOf(account) ?? '');

const NO_CHANGE = { bankChange: null, bankHolder: null, bankChangeSince: null };

/** 銀行によって、名義の書き方が違う。全角と半角、空白、小さい字、ひらがなの違いは、同じ名前とみなす。 */
const plainName = (name: string) =>
  name
    .normalize('NFKC')
    .toUpperCase()
    .replaceAll(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60))
    .replaceAll(/[ァィゥェォッャュョヮ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 1))
    .replaceAll(/ー|[^\p{Letter}\p{Number}]/gu, '');

/** 口座が替わったときに、残す内容。手続きのとおりでなければ、運営が見るまで振り込まない。 */
function afterChange(account: Account, { holder }: { holder: string | null }) {
  const state = bankChangeOf(account);
  const isNamed =
    holder !== null &&
    account.bankHolder !== null &&
    plainName(holder) === plainName(account.bankHolder);
  if (state === 'confirmed' || (state === 'allowed' && isNamed)) return NO_CHANGE;
  return { bankChange: 'held' as const, bankChangeSince: new Date() };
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
    const change = isNew && bank ? afterChange(account, bank) : {};
    await tx
      .update(payoutAccounts)
      .set({
        ...{ status, updatedAt: known.now, bankId: bank?.id ?? null },
        ...(isFirst ? { bankSince: known.now } : {}),
        ...(isNew ? { bankChangedAt: new Date() } : {}),
        ...change,
      })
      .where(mine);
    await record(tx, {
      ...{ actor, action: 'developer.payout_account_changed', developerId },
      detail: { provider: name, status },
    });
    if (!isNew || !bank) return isNew;
    const held = 'bankChange' in change && change.bankChange === 'held';
    await record(tx, { actor, action: 'developer.bank_changed', developerId, detail: { held } });
    const developer = await tx.query.developers.findFirst({
      where: eq(developers.id, developerId),
    });
    if (developer)
      await post(tx, developer.userId, { kind: 'bank_changed', held }, `bank:${bank.id}`);
    if (held) alerts.push({ kind: 'bank_change', developerId, state: 'held' });
    return true;
  });
  for (const alert of alerts) await onOperatorAlert(alert);
  return { hasNewBank };
}

export type BankNames = ReturnType<typeof bankService>['bankNames'];

/** 振込先の口座を替える手続き。メールを取られただけでは、替えられないようにする。 */
export function bankService(context: CoreContext) {
  const { db, payoutProviders, onOperatorAlert } = context;

  const find = async (developerId: string) =>
    db.query.payoutAccounts.findFirst({ where: eq(payoutAccounts.developerId, developerId) });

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
    { letter, at }: { letter?: 'requested' | 'allowed' | 'denied' | 'released'; at?: string } = {},
  ): Promise<void> {
    await db.transaction(async (tx) => {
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
      await tx
        .update(payoutAccounts)
        .set(changes)
        .where(eq(payoutAccounts.developerId, developerId));
      await record(tx, { ...entry, developerId });
      const developer = await tx.query.developers.findFirst({
        where: eq(developers.id, developerId),
      });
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
    async viewBank(developerId: string): Promise<BankView & { since: Date | null }> {
      const account = await find(developerId);
      const change = account ? bankChangeOf(account) : null;
      const passkeys = await db.$count(
        developerPasskeys,
        eq(developerPasskeys.developerId, developerId),
      );
      return {
        ...{ registered: Boolean(account?.bankSince), passkeys },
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
      const account = await find(developerId);
      if (!account?.bankSince) throw notFound('振込先');
      const state = bankChangeOf(account);
      if (!isConfirmed && state !== 'allowed') {
        throw new ServiceError('forbidden', {
          ja: '振込先を替えるには、パスキーで確かめてください',
          en: 'Confirm with your passkey to change your bank account',
        });
      }
      const provider = payoutProviders.find(({ name }) => name === account.provider);
      if (!provider) throw notFound('振込の会社');
      // 知らない口座に替わって止めている間は、替えても、運営が見るまで止めたままにする。
      if (isConfirmed && state !== 'held') {
        await update(
          developerId,
          [state],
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
      const account = await find(actor.developerId);
      const provider = payoutProviders.find(({ name }) => name === account?.provider);
      if (account && provider)
        await refreshAccount(context, provider, account.reference, actorOf(actor));
    },

    /** パスキーがない人が、運営に確かめてもらう。答えが出るまで、振込は止まる。 */
    async requestBankChange(actor: DeveloperActor, holder: string): Promise<void> {
      const { developerId } = actor;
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

    /** 運営が答える。allow は替えてよい、deny は替えさせない、release は、替わった口座に振り込んでよい。 */
    async answerBankChange(
      developerId: string,
      { answer, at }: { answer: BankChangeAnswer; at: string },
      by: OperatorAction,
    ): Promise<void> {
      const entry = { actor: operatorActor(by), detail: { reason: by.reason } };
      if (answer === 'allow')
        return update(
          developerId,
          ['requested'],
          { bankChange: 'allowed', bankChangeSince: new Date() },
          { ...entry, action: 'developer.bank_change_allowed' },
          { letter: 'allowed', at },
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
        ['held'],
        NO_CHANGE,
        { ...entry, action: 'developer.bank_change_released' },
        { letter: 'released', at },
      );
    },

    /** パスキーが増えたことを、記録に残して本人に知らせる。登録と同じ取引で呼ぶ。 */
    async notePasskey(this: void, tx: Transaction, developerId: string): Promise<void> {
      await record(tx, {
        ...{ actor: `developer:${developerId}`, action: 'developer.passkey_added', developerId },
      });
      const developer = await tx.query.developers.findFirst({
        where: eq(developers.id, developerId),
      });
      if (developer)
        await post(
          tx,
          developer.userId,
          { kind: 'passkey_added' },
          `passkey:${developerId}:${Date.now()}`,
        );
    },

    /** 運営が見比べる名前。会社に聞けなければ、どちらも null。 */
    async bankNames(
      developerId: string,
    ): Promise<Pick<PayoutAccount, 'name'> & { holder: string | null }> {
      const account = await find(developerId);
      const provider = payoutProviders.find(({ name }) => name === account?.provider);
      const found = account && (await provider?.getAccount(account.reference).catch(() => null));
      return { name: found?.name ?? null, holder: found?.bank?.holder ?? null };
    },
  };
}

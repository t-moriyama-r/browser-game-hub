import { and, asc, eq, lte, sql } from 'drizzle-orm';
import type { SignInProvider } from '@game-api/contracts';
import { schema, type Database, type MailLetter, type Transaction } from '@game-api/db';
import type { CoreContext, StepOptions } from './context.ts';
import { askFor } from './errands.ts';
import type { Written } from './mail-parts.ts';
import { writeLetter } from './mail-text.ts';

const { developers, games, mails, orders, players, productVersions, users } = schema;

export interface Mail extends Written {
  id: string;
  to: string;
}

/** メールを送る会社の差し替え口。 */
export interface Mailer {
  /** id が同じなら、同じメール。送ったあとで通信が切れると、もう一度呼ばれることがある。 */
  send(mail: Mail): Promise<void>;
}

/** 宛先がもう無いなど、送り直しても届かない。 */
export class MailRejectedError extends Error {
  override readonly name = 'MailRejectedError';
}

/** 送れなかったときに、次に試すまでの分。使い切ったら、あきらめて運営に知らせる。 */
const RETRY_MINUTES = [1, 5, 30, 120, 720];

/**
 * 送る予定を、もとの処理と同じトランザクションで書く。処理が取り消されればメールも出ず、残れば必ず出る。
 * key が同じものは1通だけになる。アドレスは送る直前に調べるので、sendTo を渡さない限り、ここには残らない。
 */
export async function post(
  tx: Database | Transaction,
  userId: string,
  letter: MailLetter,
  key: string,
  /** 会員のいまのアドレスではないところへ送るとき。 */
  sendTo: string | null = null,
): Promise<void> {
  // 頼みの時刻と同じ時計で書く。違う時計だと、見に行ったときに「まだ」に見えることがある。
  await tx
    .insert(mails)
    .values({ userId, letter, key, sendTo, nextAttemptAt: new Date() })
    .onConflictDoNothing();
  askFor('mails');
}

/** そのゲームの開発者に知らせる。 */
export async function postToDeveloper(
  tx: Database | Transaction,
  gameId: string,
  write: (gameName: string) => MailLetter,
  key: string,
): Promise<void> {
  const [row] = await tx
    .select({ userId: developers.userId, gameName: games.name })
    .from(games)
    .innerJoin(developers, eq(developers.id, games.developerId))
    .where(eq(games.id, gameId));
  if (row) await post(tx, row.userId, write(row.gameName), key);
}

/** 買った人への知らせに書く、注文の中身。テスト購入では null。 */
async function aboutOrder(tx: Transaction, orderId: string) {
  const [row] = await tx
    .select({ order: orders, name: productVersions.name, gameName: games.name })
    .from(orders)
    .innerJoin(productVersions, eq(productVersions.id, orders.productVersionId))
    .innerJoin(players, eq(players.id, orders.playerId))
    .innerJoin(games, eq(games.id, players.gameId))
    .where(eq(orders.id, orderId));
  if (!row || row.order.isTest) return null;
  const { order, name, gameName } = row;
  const about = {
    ...{ lang: order.language, orderId, gameName, name },
    ...{ draws: order.draws, amount: order.amount },
  };
  return { order, about };
}

/** 買った人への控えと、返金を受け付けた知らせと、返金が済んだ知らせと、引き落とす前に取り消した知らせ。 */
export async function postOrder(
  tx: Transaction,
  kind: 'receipt' | 'refund' | 'refund_accepted' | 'voided',
  orderId: string,
  /** 支払いの一部だけを返したときの、その額。 */
  amount?: number,
): Promise<void> {
  const found = await aboutOrder(tx, orderId);
  if (!found) return;
  const { order, about } = found;
  const letter = {
    ...{ kind, ...about, amount: amount ?? about.amount },
    at:
      (kind === 'refund' ? order.refundedAt : (order.paidAt ?? order.heldAt))?.toISOString() ?? '',
    isBroken:
      kind === 'voided'
        ? order.refusedReason === 'unusable'
        : kind !== 'receipt' && order.refundCause === 'broken',
    ...(order.refundMethod ? { method: order.refundMethod } : {}),
  };
  // 返金は、失敗したあとにやり直すことがある。そのつど知らせる。
  const times = {
    ...{ receipt: null, voided: null },
    ...{ refund: letter.at, refund_accepted: order.refundRequestedAt },
  };
  const at = times[kind];
  const key = at === null ? orderId : `${orderId}:${new Date(at).toISOString()}`;
  await post(tx, order.userId, letter, `${kind}:${key}`);
}

/** 返金したと知らせた人に、届かなかったと知らせる。 */
export async function postRefundFailed(
  tx: Transaction,
  orderId: string,
  {
    eventId,
    isUsable,
    amount,
  }: { eventId: string; isUsable: boolean; amount?: number | undefined },
): Promise<void> {
  const found = await aboutOrder(tx, orderId);
  if (!found) return;
  const { order, about } = found;
  const at = order.paidAt?.toISOString() ?? '';
  const letter = {
    ...{ kind: 'refund_failed' as const, ...about, at, isUsable },
    amount: amount ?? about.amount,
  };
  await post(tx, order.userId, letter, `refund_failed:${orderId}:${eventId}`);
}

/** SSO がつながったと、本人に知らせる。必ず届けたいので、新しい端末の知らせと違い、回数を数えない。 */
export const postLinked = (
  tx: Database | Transaction,
  { userId, provider }: { userId: string; provider: SignInProvider },
) => postSignInChange(tx, 'linked', userId, provider);

export function postSignInChange(
  tx: Database | Transaction,
  kind: 'linked' | 'unlinked',
  userId: string,
  provider: SignInProvider,
): Promise<void> {
  const at = new Date().toISOString();
  return post(tx, userId, { kind, provider, at }, `${kind}:${userId}:${provider}:${at}`);
}

/** カードが残ったか、使えるブラウザが増えたと、本人に知らせる。つないだ知らせと同じく、回数を数えない。 */
export function postCardChange(
  tx: Transaction,
  kind: 'card_saved' | 'card_browser',
  userId: string,
): Promise<void> {
  const at = new Date().toISOString();
  return post(tx, userId, { kind, at }, `${kind}:${userId}:${at}`);
}

/** 変える前のアドレスへの知らせ。宛先は一度しか使えないので、送り直せない。 */
export const isForOldAddress = (letter: MailLetter): boolean =>
  letter.kind === 'email_changed' && letter.to === 'old';

/**
 * アドレスが変わったと、前の before と新しいアドレスの両方に知らせる。つないだ知らせと同じく、回数を数えない。
 * 会員の行を新しいアドレスに書き換えてから呼ぶ。
 */
export async function postEmailChange(
  tx: Transaction,
  userId: string,
  before: string,
): Promise<void> {
  const at = new Date().toISOString();
  for (const to of ['old', 'new'] as const) {
    const key = `email_changed:${userId}:${to}:${at}`;
    await post(tx, userId, { kind: 'email_changed', to, at }, key, to === 'old' ? before : null);
  }
}

export function mailService(context: CoreContext, mailShare: { take: () => Promise<boolean> }) {
  const { db, mailer, support, onOperatorAlert } = context;

  /** 送る前に、次に試す時刻を先に書く。ほかのワーカーは同じものを取らず、途中で落ちても後でやり直せる。 */
  const claim = () =>
    db.transaction(async (tx) => {
      const [mail] = await tx
        .select()
        .from(mails)
        .where(and(eq(mails.status, 'waiting'), lte(mails.nextAttemptAt, new Date())))
        .orderBy(asc(mails.nextAttemptAt))
        .limit(1)
        .for('update', { skipLocked: true });
      if (!mail) return null;
      const wait = RETRY_MINUTES[mail.attempts] ?? 0;
      const retryAt = new Date(Date.now() + wait * 60_000);
      await tx
        .update(mails)
        .set({ attempts: mail.attempts + 1, nextAttemptAt: retryAt })
        .where(eq(mails.id, mail.id));
      return { ...mail, retryAt };
    });

  const finish = (id: string, status: 'sent' | 'failed' | 'skipped') =>
    db.update(mails).set({ status, sendTo: null, finishedAt: new Date() }).where(eq(mails.id, id));

  return {
    /** 初めて使うブラウザでログインがあったと、本人に知らせる。確認コードと同じ数を使い、残りがなければ送らない。 */
    async postNewLogin(this: void, { userId }: { userId: string }): Promise<void> {
      if (!(await mailShare.take())) return;
      const at = new Date().toISOString();
      await post(db, userId, { kind: 'new_login', at }, `new_login:${userId}:${at}`);
    },

    postLinked,

    /**
     * 送る時刻が来たメールを、すべて送る。頼まれたときに動かす。同時に動かしても、同じものは送らない。
     * signal が止まったら、いまの1通を終えて戻る。
     */
    async deliverMails({ signal, onStep }: StepOptions = {}): Promise<number> {
      let sent = 0;
      for (;;) {
        const mail = signal?.aborted ? null : await claim();
        if (!mail) return sent;
        onStep?.();
        const { id, userId, letter, attempts, sendTo } = mail;
        const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
        // 前のアドレスへの知らせは、退会したときに宛先を消してある。代わりに、いまのアドレスへは送らない。
        const isForOld = isForOldAddress(letter);
        const to = isForOld ? sendTo : user?.mailBlockedAt ? null : user?.email;
        if (!to) {
          await finish(id, 'skipped');
          continue;
        }
        try {
          await mailer.send({ id, to, ...writeLetter(letter, support) });
        } catch (error) {
          const rejected = error instanceof MailRejectedError;
          if (rejected && !isForOld) {
            // 同じ宛先に送り続けると、ほかの人へのメールまで届きにくくなる。
            // 送っている間にアドレスが変わっていたら、新しいアドレスは止めない。
            await db
              .update(users)
              .set({ mailBlockedAt: sql`now()` })
              .where(and(eq(users.id, userId), eq(users.email, to)));
          }
          if (rejected || attempts + 1 >= RETRY_MINUTES.length) {
            await finish(id, 'failed');
            await onOperatorAlert({ kind: 'mail_failed', mailId: id, letter: letter.kind });
          } else {
            askFor('mails', mail.retryAt);
          }
          continue;
        }
        await finish(id, 'sent');
        sent += 1;
      }
    },
  };
}

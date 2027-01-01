import { hasMailRoom, takeMail, type MailShare } from '@game-api/db';
import type { CoreContext } from './context.ts';

/**
 * 送信の上限のうち、確認コードと新しい端末の知らせに使う分と、1時間に使える分。どちらも仮の値。
 * 残りは、購入の控えなど、必ず届けたいメールのために取っておく。
 */
const PERCENT = 80;
const HOURS_TO_FILL = 6;

/** 本番では、少なくともこれだけ要る。少ないと、1時間に1通も送れない。 */
export const LEAST_MAILS_PER_DAY = 10;

function shareOf(mailsPerDay: number): MailShare {
  const perDay = Math.floor((mailsPerDay * PERCENT) / 100);
  return { perDay, perHour: Math.floor(perDay / HOURS_TO_FILL) };
}

/** サービス全体で送る、確認コードと新しい端末の知らせの数。ほかのメールは、数えも止めもしない。 */
export function mailShareService({ db, mailsPerDay, onOperatorAlert }: CoreContext) {
  const share = shareOf(mailsPerDay);
  return {
    /** まだ送れるか。1人ずつの回数を使う前に見る。 */
    hasRoom: () => hasMailRoom(db, share),

    /** 1通分を使う。false なら、送らない。 */
    async take(): Promise<boolean> {
      const taken = await takeMail(db, share);
      if (!taken) return false;
      const { perHour, perDay } = share;
      if (taken.inHour === perHour)
        await onOperatorAlert({
          ...{ kind: 'mails_crowded', span: 'hour', count: taken.inHour, max: perHour },
        });
      if (taken.inDay === Math.floor(perDay / 2) + 1)
        await onOperatorAlert({
          ...{ kind: 'mails_crowded', span: 'day', count: taken.inDay, max: perDay },
        });
      return true;
    },
  };
}

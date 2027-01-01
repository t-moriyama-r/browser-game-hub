import { hasMailRoom, mailHour, noteRefusal, takeMail, type MailShare } from '@game-api/db';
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
  const { perDay } = share;
  const tell = (state: 'half' | 'refusing', count: number) =>
    onOperatorAlert({ kind: 'mails_crowded', state, count, max: perDay });
  /** 断っている間は、時計の1時間ごとに1回知らせる。2時間たっても次が来なければ、もう断っていないと分かる。 */
  const refuse = async (hour: Date): Promise<false> => {
    const count = await noteRefusal(db, hour);
    if (count !== null) await tell('refusing', count);
    return false;
  };
  return {
    /** まだ送れるか。1人ずつの回数を使う前に見る。 */
    async hasRoom(): Promise<boolean> {
      const hour = mailHour();
      return (await hasMailRoom(db, share, hour)) || refuse(hour);
    },

    /** 1通分を使う。false なら、送らない。 */
    async take(): Promise<boolean> {
      const hour = mailHour();
      const taken = await takeMail(db, share, hour);
      if (!taken) return refuse(hour);
      if (taken.inDay === Math.floor(perDay / 2) + 1) await tell('half', taken.inDay);
      return true;
    },
  };
}

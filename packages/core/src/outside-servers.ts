import type { OutsideServers } from '@game-api/db';

/** ゲームが自分のサーバーを使う品。「使えない」が届いたら、人が見て答える。 */
export const OUTSIDE_SERVER = 'outside_server';
/** 人が「動いている」と決めた品を、同じ中身のあいだ聞き直さない日数。 */
const PASSED_FOR = 30 * 24 * 60 * 60_000;

/** 動かしたときに頼まれたサーバーを足す。中身が変われば、覚え直す。 */
export function addServers(
  before: OutsideServers | null,
  hash: string,
  hosts: string[],
): OutsideServers | null {
  const known = before?.hash === hash ? before : null;
  const all = [...new Set([...(known?.hosts ?? []), ...hosts])].sort();
  return all.length === 0 ? null : { ...known, hash, hosts: all };
}

/** 人が「動いている」と決めた。 */
export const passServers = (before: OutsideServers | null, at: Date): OutsideServers | null =>
  before && { ...before, passed: { at: at.toISOString(), hosts: before.hosts } };

/** 人が「動かない」と決めた。前に「動いている」と決めたことは、もう使わない。 */
export const unpassServers = (before: OutsideServers | null): OutsideServers | null =>
  before && { hash: before.hash, hosts: before.hosts };

/** 人がいつ「動いている」と決めたか。古いか、そのあとにサーバーが増えていれば null。 */
export function passedSince({ hosts, passed }: OutsideServers, now: Date): Date | null {
  if (!passed || !hosts.every((host) => passed.hosts.includes(host))) return null;
  const at = new Date(passed.at);
  return now.getTime() - at.getTime() < PASSED_FOR ? at : null;
}

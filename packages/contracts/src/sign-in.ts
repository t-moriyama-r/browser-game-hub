/** 使える SSO。画面に並べる順は、画面ごとに決める。 */
export const signInProviders = ['google', 'line', 'github'] as const;
export type SignInProvider = (typeof signInProviders)[number];
/** 退会の前に、つないだ SSO で入り直して確かめられるのは、つないでからこの日数がたったものだけ。つないだばかりのものは、本人のものか分からない。 */
export const SETTLED_DAYS = 7;
export const isSettled = (linkedAt: Date, now = new Date()) =>
  now.getTime() - linkedAt.getTime() >= SETTLED_DAYS * 24 * 60 * 60_000;

/** SSO の画面から戻ったときの結果。マイページの住所の # のあとに付ける。 */
export type LeaveResult = 'done' | 'other' | 'recent' | 'stopped' | 'expired' | 'failed';
/** later は、LINE が応えないので、あとでやり直す分。 */
export type RevokeResult = 'done' | 'later' | 'in_use' | 'stopped' | 'expired' | 'failed';

export const SIGN_IN_NAMES: Record<SignInProvider, string> = {
  google: 'Google',
  line: 'LINE',
  github: 'GitHub',
};

/** 使える SSO。画面に並べる順は、画面ごとに決める。 */
export const signInProviders = ['google', 'line', 'github'] as const;
export type SignInProvider = (typeof signInProviders)[number];
/** 退会の前に、つないだ SSO で入り直して確かめられるのは、つないでからこの日数がたったものだけ。つないだばかりのものは、本人のものか分からない。 */
export const SETTLED_DAYS = 7;
export const isSettled = (linkedAt: Date, now = new Date()) =>
  now.getTime() - linkedAt.getTime() >= SETTLED_DAYS * 24 * 60 * 60_000;

/** ログインしている人に、その操作の前にもう一度入れてもらう番号。ほかの操作には使えない。 */
export type RecheckKind = 'leaving' | 'unlinking' | 'card';
/** その番号のメールに書く用件。アドレスを変えるときは、いまのアドレスに changing を、変えた先に changing_to を送る。 */
export type RecheckMail = RecheckKind | 'changing' | 'changing_to';

/** lost は、始めたブラウザの印がないとき。broken は、こちらの処理が終わらなかったとき。 */
const leaveResults = [
  'done',
  'other',
  'recent',
  'stopped',
  'expired',
  'failed',
  'lost',
  'broken',
] as const;
export type LeaveResult = (typeof leaveResults)[number];
/** later は、LINE が応えないので、あとでやり直す分。 */
const revokeResults = ['done', 'later', 'in_use', 'stopped', 'expired', 'failed'] as const;
export type RevokeResult = (typeof revokeResults)[number];

/** 退会か、LINE の連携の解除のために開いた SSO から、戻ってきたときの結果。 */
export type CameBack =
  | {
      about: 'leaving';
      result: LeaveResult;
      provider: SignInProvider | null;
      /** 退会したあとの LINE の連携。kept は残っている、later はあとで自動で外す、gone は外したか、つないでいない。 */
      line: 'kept' | 'later' | 'gone';
    }
  | { about: 'revoking'; result: RevokeResult };

/** 結果は、1回だけ読める Cookie でマイページに渡す。画面は、サービスが出した結果だけを読む。 */
export const cameBackCookie = (isSecure: boolean) => (isSecure ? '__Host-came-back' : 'came-back');
export const writeCameBack = (back: CameBack) =>
  back.about === 'revoking'
    ? `revoking.${back.result}`
    : ['leaving', back.result, back.provider ?? '', back.line].join('.');
export function readCameBack(value: string): CameBack | null {
  const [about, given, from, kept] = value.split('.');
  if (about === 'revoking') {
    const result = revokeResults.find((one) => one === given);
    return result ? { about, result } : null;
  }
  const result = leaveResults.find((one) => one === given);
  if (about !== 'leaving' || !result) return null;
  const provider = signInProviders.find((one) => one === from) ?? null;
  const line = (['kept', 'later'] as const).find((one) => one === kept) ?? 'gone';
  return { about, result, provider, line };
}

export const SIGN_IN_NAMES: Record<SignInProvider, string> = {
  google: 'Google',
  line: 'LINE',
  github: 'GitHub',
};

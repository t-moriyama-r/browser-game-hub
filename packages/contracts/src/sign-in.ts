/** 使える SSO。画面に並べる順は、画面ごとに決める。 */
export const signInProviders = ['google', 'line', 'github'] as const;
export type SignInProvider = (typeof signInProviders)[number];
export const SIGN_IN_NAMES: Record<SignInProvider, string> = {
  google: 'Google',
  line: 'LINE',
  github: 'GitHub',
};

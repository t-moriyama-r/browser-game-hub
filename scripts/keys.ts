/** 本物の鍵の形。名前だけ、説明の「…」、見本の短い文字には当たらない。 */
const KEYS: Record<string, RegExp> = {
  'Stripe の鍵': /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}/,
  'Stripe の通知の鍵': /\bwhsec_[A-Za-z0-9+/]{24,}/,
  'AWS の鍵': /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  'GitHub の鍵': /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_\w{50,})/,
  'Google の鍵': /\b(?:AIza[\w-]{35}|GOCSPX-[\w-]{20,})/,
  'AI の鍵': /\bsk-(?:ant-|proj-)?[\w-]{32,}/,
  'Slack の鍵': /\bxox[abprs]-[\w-]{20,}|hooks\.slack\.com\/services\/T\w+\/B\w+\/\w{16,}/,
  'npm の鍵': /\bnpm_[A-Za-z0-9]{36}/,
  // 改行を「\n」の2文字で書いたものと、見出しのあとに説明の行があるものも見る。
  秘密鍵:
    /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----(?:\\r|\\n|["'+,\s]|[\w-]+: [^\r\n\\]+(?:\\r|\\n|\r|\n))*[A-Za-z0-9+/=]{40,}/,
  接続先に書いたパスワード:
    /\b(?:postgres(?:ql)?|smtps?|ftps?|mysql|rediss?|https?):\/\/[^\s:/@'"`${}<>]+:[^\s/@'"`{}<>]+@(?!localhost\b|127\.0\.0\.1\b)/,
};
/** 入っている鍵の種類。値は返さない。2バイトずつの文字(UTF-16)で書いたものは、間の 0 を抜いて見る。 */
export const findKeys = (text: string): string[] => {
  const plain = text.includes('\0') ? text.replaceAll('\0', '') : text;
  return Object.entries(KEYS).flatMap(([name, form]) =>
    form.test(text) || (plain !== text && form.test(plain)) ? [name] : [],
  );
};

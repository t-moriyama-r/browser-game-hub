export interface SmtpSettings {
  host: string;
  port: number;
  /** つないだ直後から暗号化する。false なら、つないだあとに STARTTLS で暗号化する。平文では送らない。 */
  implicitTls: boolean;
  user: string;
  password: string;
  /** 差出人のアドレス。 */
  from: string;
}

const NAMES = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASSWORD', 'MAIL_FROM'] as const;
/** つないだ直後から暗号化すると決まっている番号。 */
const IMPLICIT_TLS_PORT = 465;

/**
 * 環境変数から接続先を読む。1つも入っていなければ null。
 * 書きかけなら、送れないまま動き続けないように止まる。値は秘密かもしれないので、出すのは名前だけ。
 */
export function readSmtpSettings(env: Record<string, string | undefined>): SmtpSettings | null {
  const read = (name: (typeof NAMES)[number]) => env[name]?.trim() ?? '';
  const missing = NAMES.filter((name) => !read(name));
  if (missing.length === NAMES.length) return null;
  if (missing.length > 0) {
    throw new Error(`メールの設定が足りません: ${missing.join('、')}`);
  }
  const port = Number(read('SMTP_PORT'));
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('SMTP_PORT には、1から65535までの数字を入れてください');
  }
  const from = read('MAIL_FROM');
  if (!/^[^\s@<>()",:;]+@[^\s@<>()",:;]+$/.test(from)) {
    throw new Error('MAIL_FROM には、メールアドレスだけを入れてください');
  }
  return {
    ...{ host: read('SMTP_HOST'), port, implicitTls: port === IMPLICIT_TLS_PORT },
    ...{ user: read('SMTP_USER'), password: read('SMTP_PASSWORD'), from },
  };
}

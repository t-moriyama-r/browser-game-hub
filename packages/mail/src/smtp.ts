import { MailRejectedError, type Mailer } from '@game-api/core';
import { createTransport, type NodemailerError } from 'nodemailer';
import type { SmtpSettings } from './settings.ts';

export interface SmtpMailerOptions extends SmtpSettings {
  /** 差出人のアドレスに添える名前。 */
  fromName: string;
  /** ふつうの認証局のほかに信じる証明書。テストで使う。 */
  ca?: string;
  /** つないでから送り終えるまでの上限。 */
  timeoutMs?: number;
}

/** 送り直しは早くて1分後。それより短くして、同じメールを2か所から同時に送らないようにする。 */
const TIMEOUT_MS = 45_000;

/** どの会社のメールサーバーでも使える、SMTP での送り方。暗号化できない相手には送らない。 */
export class SmtpMailer implements Mailer {
  readonly #transport: ReturnType<typeof connect>;
  readonly #from: { name: string; address: string };
  readonly #timeoutMs: number;

  constructor(options: SmtpMailerOptions) {
    this.#transport = connect(options);
    this.#from = { name: options.fromName, address: options.from };
    this.#timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  }

  async send({ id, to, subject, text }: Parameters<Mailer['send']>[0]): Promise<void> {
    try {
      await this.#transport.sendMail({
        from: this.#from,
        // 文字列のまま渡すと、コンマの後ろが別の宛先として読まれる。
        to: { name: '', address: to },
        ...{ subject, text },
        // 送り直しで2通届いても、受け取る側が同じメールだと分かる。
        messageId: `<${id}@${this.#from.address.split('@')[1]}>`,
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      throw explain(error as NodemailerError);
    }
  }
}

const connect = ({ host, port, implicitTls, user, password, ca }: SmtpMailerOptions) =>
  createTransport({
    ...{ host, port, secure: implicitTls, requireTLS: !implicitTls },
    auth: { user, pass: password },
    // 相手がログインを求めなくても、ログインせずには送らない。
    forceAuth: true,
    // 環境変数で証明書の確認が切られていても、ここでは確かめる。
    tls: { rejectUnauthorized: true, ...(ca ? { ca } : {}) },
  });

/** 番号だけで、宛先がないという意味になる返事。 */
const NO_RECIPIENT = [550, 551, 553];
/** 細かい番号のうち、宛先のアドレスか受信箱がもう使えないもの。5.1.7 と 5.1.8 は差出人、5.7 は決まりの話。 */
const NO_RECIPIENT_DETAILS = ['5.1.1', '5.1.2', '5.1.3', '5.1.6', '5.1.10', '5.2.1'];
/** 細かい番号がない返事で、差出人や中継、迷惑メールの話だと分かる言葉。 */
const NOT_ABOUT_RECIPIENT =
  /relay|rcpthosts|sender|auth|spam|block|blacklist|listed|denied|polic|prohibit|reputation|spf|dkim|dmarc|helo|limit|too many/i;

/**
 * 相手の返事には、送ったパスワードや本文がそのまま入ることがある。もとのエラーは外へ出さず、番号だけを写す。
 */
function explain({ code, originalCode, command, response = '' }: NodemailerError): Error {
  const [, status = '', detail = ''] =
    /^(\d{3})(?:[ -](\d\.\d{1,3}\.\d{1,3})(?=\s|$))?/.exec(response) ?? [];
  const clues = [code, originalCode, command, status, detail].filter(Boolean).join(' ');
  if (command === 'RCPT TO' && isNoRecipient(Number(status), detail, response)) {
    return new MailRejectedError(`宛先がないと断られました (${clues})`);
  }
  return new Error(
    code === 'EABORT' ? 'メールを時間内に送れませんでした' : `メールを送れませんでした (${clues})`,
  );
}

/** 迷ったら false。間違えて「届かない人」にすると、その人への控えがすべて止まる。 */
function isNoRecipient(status: number, detail: string, response: string): boolean {
  if (detail) return status >= 500 && NO_RECIPIENT_DETAILS.includes(detail);
  // アドレスの中の言葉は、断ったわけではない。
  const words = response.replace(/\S+@\S+/g, '');
  return NO_RECIPIENT.includes(status) && !NOT_ABOUT_RECIPIENT.test(words);
}

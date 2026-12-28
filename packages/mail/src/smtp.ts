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
  /** 送れなかったわけの出し先。宛先、本文、パスワードは入らない。 */
  onError?: (reason: string) => void;
}

/** 送り直しは早くて1分後。それより短くして、同じメールを2か所から同時に送らないようにする。 */
const TIMEOUT_MS = 45_000;

/** どの会社のメールサーバーでも使える、SMTP での送り方。暗号化できない相手には送らない。 */
export class SmtpMailer implements Mailer {
  readonly #transport: ReturnType<typeof connect>;
  readonly #from: { name: string; address: string };
  readonly #timeoutMs: number;
  readonly #onError: (reason: string) => void;

  constructor(options: SmtpMailerOptions) {
    this.#transport = connect(options);
    this.#from = { name: options.fromName, address: options.from };
    this.#timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
    this.#onError = options.onError ?? console.error;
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
      const failure = explain(error as NodemailerError);
      // 呼ぶ側は送り直すだけなので、ここで出しておかないと、設定の間違いに気づけない。
      this.#onError(failure.message);
      throw failure;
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

/** 宛先がないときに使われる番号。送りすぎや利用停止など、こちらの都合でも返るので、番号だけでは決めない。 */
const NO_RECIPIENT = [550, 551, 553];
/** 細かい番号のうち、宛先のアドレスがもう使えないもの。5.1.7 と 5.1.8 は差出人、5.7 は決まりの話。 */
const NO_RECIPIENT_DETAILS = ['5.1.1', '5.1.2', '5.1.3', '5.1.6', '5.1.10'];
/** 受信箱が使えないという番号。受け取りすぎで一時的に断るときにも返るので、言葉も見る。 */
const MAILBOX_CLOSED = '5.2.1';
/** 細かい番号がない返事で、宛先がないとはっきり言っている言葉。 */
const SAYS_NO_RECIPIENT = new RegExp(
  [
    'no such (?:user|recipient|mailbox|address|person)',
    '(?:unknown|invalid) (?:user|recipient|mailbox|local part)',
    '(?:user|recipient|mailbox|address|account)\\b[^.]{0,40}\\b(?:unknown|not found|does(?: not|n.t) exist)',
    'no mailbox here',
  ].join('|'),
  'i',
);
/** その言葉があっても、差出人や中継、迷惑メールの話だと分かる言葉。 */
const NOT_ABOUT_RECIPIENT =
  /relay|rcpthosts|sender|auth|spam|block|blacklist|listed|denied|polic|prohibit|reputation|spf|dkim|dmarc|helo|limit|quota|exceed|suspend|your account|too many/i;

/** 宛先がないという番号と一緒でも、差出人の設定や、一時的な不調の話だと分かる言葉。 */
const NOT_FOR_GOOD =
  /return address|from address|sender domain|\bptr\b|\bdns\b|lookup|temporar|try again|relay/i;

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
  // アドレスの中の言葉は、断ったわけではない。
  const words = response.replace(/\S+@\S+/g, '');
  if (detail === MAILBOX_CLOSED) return status >= 500 && /disabled|inactive|closed/i.test(words);
  if (NOT_FOR_GOOD.test(words)) return false;
  if (detail) return status >= 500 && NO_RECIPIENT_DETAILS.includes(detail);
  if (!NO_RECIPIENT.includes(status)) return false;
  return SAYS_NO_RECIPIENT.test(words) && !NOT_ABOUT_RECIPIENT.test(words);
}

/** どのメールでも使うもの。 */
import type { Lang, Words } from '@game-api/contracts';

export interface Support {
  /** メールの最初と最後に出す名前。 */
  serviceName: Words;
  /** 問い合わせ先。メールアドレスか、窓口の住所。 */
  contact: string;
  /** 開発者の管理画面。 */
  consoleUrl: string;
  /** 会員の購入履歴。 */
  accountUrl: string;
  /** 運営の画面。 */
  opsUrl: string;
}

/**
 * 名前は開発者が自由に付けられる。このサービスからのメールに、押せるリンクや偽の行を混ぜられないようにする。
 */
export const plain = (name: string) =>
  name
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ')
    .replace(/:\/\//g, '：／／')
    .replace(/\.(?=\p{L})/gu, '．')
    .trim();

/** 送るときに、宛先のほかに要るもの。 */
export interface Written {
  /** 差出人の名前。受け取る人の言葉で書く。 */
  fromName: string;
  subject: string;
  text: string;
}

export type Sender = Pick<Support, 'serviceName' | 'contact'>;

/** 件名の頭と、終わりの問い合わせ先を付ける。 */
export const composer =
  ({ serviceName, contact }: Sender, lang: Lang) =>
  (subject: string, ...lines: string[]): Written => ({
    fromName: serviceName[lang],
    subject: lang === 'ja' ? `【${serviceName.ja}】${subject}` : `[${serviceName.en}] ${subject}`,
    text: [
      ...lines,
      '',
      '--',
      serviceName[lang],
      `${lang === 'ja' ? 'お問い合わせ' : 'Contact'}: ${contact}`,
      '',
    ].join('\n'),
  });

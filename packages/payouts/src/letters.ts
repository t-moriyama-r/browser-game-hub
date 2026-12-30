import type { PayoutStatement } from '@game-api/contracts';
import type { RefundPlan } from './refunds.ts';

/** 知らせのメールの中身。送る予定の表には入れず、振込のプログラムがその場で送る。 */
export interface Letter {
  subject: string;
  text: string;
}

/** 1通に書く件数。残りは数だけを書く。 */
const LINES = 30;

const yen = (amount: number) => `${amount.toLocaleString('ja-JP')}円`;
const bulleted = (lines: string[]) =>
  [
    ...lines.slice(0, LINES).map((line) => `・${line}`),
    ...(lines.length > LINES ? [`・ほか${lines.length - LINES}件`] : []),
  ].join('\n');

const about = ({ developerId, amount, holder, last4 }: PayoutStatement) =>
  `${yen(amount)} 開発者 ${developerId}、口座の名義 ${holder || '不明'}、下4桁 ${last4}`;

export const letters = {
  /** 運営へ。すべての振込を止めた。 */
  stopped: (why: string[]): Letter => ({
    subject: '【至急】すべての振込を止めました',
    text: [
      '振込の前の確認で、記録が合わないものが見つかりました。すべての振込を止めています。',
      bulleted(why),
      'サーバーに入り込まれているおそれがあります。手順書の「振込が止まったとき」に沿って、サーバーを止め、Stripeの鍵を替え、原因を調べてください。\n停止の記録は、運営の画面からは消せません。',
    ].join('\n\n'),
  }),

  /** 運営へ。1日待ってから送る。 */
  waiting: (statement: PayoutStatement, isMailChanged = false): Letter => ({
    subject: '振込の予定（明日の昼に振り込みます）',
    text: [
      '次の振込を、明日の12時過ぎに行います。振込先か知らせ先が初めてか前回と違うか、返金に関わる額が含まれているため、1日おきます。',
      bulleted([
        about(statement),
        ...(statement.restored === 0
          ? []
          : [`返金のあとで売上に戻した分 ${yen(statement.restored)}`]),
        ...(isMailChanged ? ['開発者のメールアドレスが、前回の振込から変わりました'] : []),
        ...(statement.shortage === 0 ? [] : [`返金で足りなくなった分 ${yen(statement.shortage)}`]),
      ]),
      '覚えのない振込であれば、手順書の「急いで振込を止める」に沿って、すぐに止めてください。',
    ].join('\n\n'),
  }),

  /** 開発者へ。振込先が登録したものと違えば、送る前に気づけるようにする。 */
  toDeveloper: ({ amount, last4 }: PayoutStatement, contact: string): Letter => ({
    subject: '売上の振込のお知らせ',
    text: [
      '売上を、明日の昼に次の口座へ振り込みます。',
      bulleted([`振込額 ${yen(amount)}`, `口座番号の下4桁 ${last4}`]),
      `登録した口座と違うときは、今日のうちに ${contact} までお知らせください。`,
    ].join('\n\n'),
  }),

  /** 運営へ。これから送る分の一覧。 */
  sending: (statements: PayoutStatement[]): Letter => ({
    subject: `今日の振込（${statements.length}件）`,
    text: [
      `承認済みの振込${statements.length}件を、これから送ります。`,
      bulleted(statements.map(about)),
      '承認した覚えのないものがあれば、手順書の「振込が止まったとき」に沿って、すぐに調べてください。',
    ].join('\n\n'),
  }),

  /** 運営へ。これから返す分と、待っている分。振り込んだあとの注文の返金は、分けて書く。 */
  refunds: ({ send, wait, unknown }: RefundPlan): Letter => {
    const total = (items: { amount: number }[]) =>
      yen(items.reduce((sum, { amount }) => sum + amount, 0));
    const lines = (items: RefundPlan['send']) =>
      bulleted(
        items.map(
          ({ payment, amount, isSigned }) =>
            `${yen(amount)} 注文 ${payment.order}${isSigned ? '（承認済み）' : ''}`,
        ),
      );
    const [before, after] = [false, true].map((is) => send.filter(({ loss }) => loss > 0 === is));
    const waits = (why: string) =>
      wait.filter((one) => one.wait.why === why).map((one) => one.wait);
    const [later, unsigned, byHand, disputed] = [
      ...['next_day', 'signature', 'by_hand', 'dispute'].map(waits),
    ];
    const has = (items?: unknown[]): items is [unknown, ...unknown[]] => !!items?.length;
    return {
      subject: `今日の返金（${send.length}件、待っているもの${wait.length + unknown.length}件）`,
      text: [
        ...(before && has(before)
          ? [
              `次の${before.length}件、合わせて${total(before)}を、これから返金します。`,
              lines(before),
            ]
          : []),
        ...(after && has(after)
          ? [
              `開発者に振り込んだあとの注文${after.length}件、合わせて${total(after)}も、これから返金します。次の売上から差し引くまでは、${yen(after.reduce((sum, { loss }) => sum + loss, 0))}がサービスの損になります。`,
              lines(after),
            ]
          : []),
        ...(later && has(later)
          ? [
              `今日の上限に届いたため、${later.length}件、合わせて${total(later)}を次の日に回します。`,
            ]
          : []),
        ...(unsigned && has(unsigned)
          ? [
              `承認が必要な返金が、${unsigned.length}件、合わせて${total(unsigned)}あります。運営の画面の「待っている返金」から承認してください。`,
            ]
          : []),
        ...(byHand && has(byHand)
          ? [
              `30日の損の上限を超えるため、ここから返金できないものが、${byHand.length}件、合わせて${total(byHand)}あります。返すと、合わせて${yen(byHand.reduce((sum, { loss }) => sum + loss, 0))}がサービスの損になります。内容を確認し、Stripeの管理画面で返金してください。`,
            ]
          : []),
        ...(disputed && has(disputed)
          ? [
              `申し立ての途中か、申し立てで返金になった注文が${disputed.length}件あります。二重に返さないように、返金していません。`,
            ]
          : []),
        ...(has(unknown)
          ? [
              `Stripeに支払いの記録がない注文が${unknown.length}件あります。返金していません。`,
              bulleted(unknown.map(({ order }) => `注文 ${order}`)),
            ]
          : []),
        '返金した覚えのないものが続くときは、手順書の「振込が止まったとき」に沿って調べてください。',
      ].join('\n\n'),
    };
  },

  /** 運営へ。決済会社が受け付けなかった返金。 */
  refused: (orders: string[]): Letter => ({
    subject: `Stripeが受け付けなかった返金（${orders.length}件）`,
    text: [
      '次の注文は、Stripeが返金を受け付けませんでした。運営の画面の「要対応」から、もう一度返金するか、ほかの方法で返金してください。',
      bulleted(orders.map((order) => `注文 ${order}`)),
    ].join('\n\n'),
  }),

  /** 運営へ。振り込んだあとの返金が、決めた額を超えた。 */
  returns: (amount: number, orders: string[]): Letter => ({
    subject: '振り込んだ売上の返金が増えています',
    text: [
      `前回の確認のあとに、振り込み済みの注文が合わせて${yen(amount)}返金されました。次の売上から差し引けない分は、サービスの損になります。`,
      bulleted(orders.map((order) => `注文 ${order}`)),
      '返金した覚えがないときは、手順書の「振込が止まったとき」に沿って調べてください。',
    ].join('\n\n'),
  }),

  /** 運営へ。会社の口座の残高が足りず、残りをあとに回した。 */
  short: (what: '返金' | '振込'): Letter => ({
    subject: `Stripeの残高が足りず、${what}を途中で止めました`,
    text: `Stripeにある残高が足りないため、残りの返金と振込は行っていません。明日の12時過ぎに、続きから動きます。次の売上が入るのを待つか、Stripeの残高を増やしてください。`,
  }),

  /** 運営へ。途中でつまずいた。 */
  failed: (): Letter => ({
    subject: '今日の振込を終えられませんでした',
    text: '振込の途中で、Stripeへの問い合わせなどに失敗しました。二重には送られません。明日の12時過ぎに、続きから動きます。何日も続くときは、振込のプログラムの記録を確認してください。',
  }),

  /** 運営へ。止めずに知らせること。 */
  notice: (lines: string[]): Letter => ({
    subject: '振込の確認で、見てほしいもの',
    text: ['振込の前の確認で、次のものが見つかりました。', bulleted(lines)].join('\n\n'),
  }),
};

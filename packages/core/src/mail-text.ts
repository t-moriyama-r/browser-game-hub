import { usageSteps, whyBroken, type RefundMethod } from '@game-api/contracts';
import type { MailLetter } from '@game-api/db';
import { fixRequest } from '@game-api/sdk/fix';

export interface Support {
  /** メールの最初と最後に出す名前。 */
  serviceName: string;
  /** 問い合わせ先。メールアドレスか、窓口の住所。 */
  contact: string;
  /** 開発者の管理画面。 */
  consoleUrl: string;
  /** 会員の購入履歴。 */
  accountUrl: string;
  /** 運営の画面。 */
  opsUrl: string;
}

const yen = (amount: number) => `${amount.toLocaleString('ja-JP')}円`;
const when = (iso: string) =>
  new Date(iso).toLocaleString('ja-JP', {
    ...{ timeZone: 'Asia/Tokyo', dateStyle: 'medium', timeStyle: 'short' },
  });

/**
 * 名前は開発者が自由に付けられる。このサービスからのメールに、押せるリンクや偽の行を混ぜられないようにする。
 */
export const plain = (name: string) =>
  name
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ')
    .replace(/:\/\//g, '：／／')
    .replace(/\.(?=\p{L})/gu, '．')
    .trim();

type Sender = Pick<Support, 'serviceName' | 'contact'>;

const composer =
  ({ serviceName, contact }: Sender) =>
  (subject: string, ...lines: string[]) => ({
    subject: `【${serviceName}】${subject}`,
    text: [...lines, '', '--', serviceName, `お問い合わせ: ${contact}`, ''].join('\n'),
  });

/** ログインの番号。件名は通知やサーバーの記録に出るので、番号は本文にだけ書く。 */
export function writeLoginCode(
  { code, minutes }: { code: string; minutes: number },
  sender: Sender,
): { subject: string; text: string } {
  return composer(sender)(
    'ログインの番号',
    ...['次の番号を、ログインの画面に入れてください。', '', code, ''],
    `${minutes}分のあいだ使えます。番号は、誰にも教えないでください。`,
    '覚えのないときは、このメールは捨ててください。番号を入れなければ、ログインされません。',
  );
}

/** カードのほかに、どう返したか。 */
const METHODS: Record<RefundMethod, string> = {
  bank_transfer: '銀行振込',
  registered_mail: '現金書留',
  other: '別の方法',
};

/** 出す文は、すべてここにある。 */
export function writeLetter(
  letter: MailLetter,
  support: Support,
): { subject: string; text: string } {
  const { consoleUrl, accountUrl } = support;
  const compose = composer(support);
  switch (letter.kind) {
    case 'receipt':
    case 'refund':
    case 'refund_failed': {
      const { gameName, draws, amount, orderId, at } = letter;
      const name = plain(letter.name) + (draws ? `（${draws}回）` : '');
      const details = [
        ...(gameName ? [`ゲーム: ${plain(gameName)}`] : []),
        `品: ${name}`,
        `金額: ${yen(amount)}（税込）`,
        `${letter.kind === 'refund' ? '返金' : '購入'}の日時: ${when(at)}`,
        `注文の番号: ${orderId}`,
      ];
      if (letter.kind === 'refund_failed') {
        return compose(
          '返金が届きませんでした',
          '次の購入の返金が、カード会社などで受け取られず、こちらへ戻ってきました。',
          ...['', ...details, ''],
          'どうするかを、こちらで確かめています。返したときは、もう一度お知らせします。',
          ...(letter.isUsable ? ['いまは、品を前と同じように使えます。'] : []),
          'カードを替えたか、解約したときは、下の問い合わせ先へ、注文の番号を添えてお知らせください。カードの番号は書かないでください。',
        );
      }
      return letter.kind === 'receipt'
        ? compose(
            '購入の控え',
            ...['お買い上げありがとうございます。', '', ...details, ''],
            '買ったものが見当たらないときは、ゲームの「買ったものを戻す」を押してください。',
            'それでも使えないときは、購入履歴の「使えないとき」からお知らせください。動かないと分かれば、すぐに返金します。',
            accountUrl,
            '',
            '覚えのない購入のときは、下の問い合わせ先へ、注文の番号を添えてお知らせください。',
          )
        : compose(
            '返金のお知らせ',
            letter.isBroken
              ? '確かめたところ、正しく動いていなかったので、次の購入を返金しました。'
              : '次の購入を返金しました。',
            ...['', ...details, ''],
            letter.method
              ? `カードへの返金ができなかったので、${METHODS[letter.method]}でお返ししました。`
              : 'カードの明細に出るまで、数日かかることがあります。',
            '返金した品は使えなくなります。',
          );
    }
    case 'sales_stopped':
      return compose(
        '販売を止めました',
        `「${plain(letter.gameName)}」の販売を止めました。`,
        letter.by === 'reports'
          ? 'カード会社からの申し立てや警告が続いたため、自動で止まりました。'
          : '運営が確かめるために止めました。',
        '前に買った人は、そのまま使えます。手元でのテスト購入もできます。',
        '再開については、下の問い合わせ先へお知らせください。',
      );
    case 'sales_resumed':
      return compose(
        '販売を再開しました',
        `「${plain(letter.gameName)}」の販売を再開しました。`,
        '開発者の側ですることはありません。',
      );
    case 'key_exposed':
      return compose(
        '秘密の鍵が公開されています',
        `「${plain(letter.gameName)}」の秘密の鍵（${letter.hint}）が、ブラウザから送られてきました。`,
        'ゲームの中に書かれていて、誰でも読める状態です。呼び出しは断りました。',
        'ゲームから鍵を消し、管理画面で鍵を止めてください。',
        ...['', consoleUrl],
      );
    case 'catalog_changed':
      return compose(
        '商品が変わりました',
        `「${plain(letter.gameName)}」の商品が、秘密の鍵を使って変えられました。`,
        `変わった商品: ${letter.products.map(plain).join('、')}`,
        '覚えがないときは、管理画面で鍵を止め、商品を確かめてください。',
        ...['', consoleUrl],
      );
    case 'item_broken': {
      const { gameName, name, reason, selling, fix, advice = null } = letter;
      const isKept = reason === 'kept_after_refund';
      const hasFix = !['page_unreachable', 'unreviewed'].includes(reason);
      const request =
        fix &&
        fixRequest(
          {
            ...{ id: fix.id, kind: fix.kind, name: plain(name) },
            items: fix.items.map((one) => ({ id: one.id, name: plain(one.name) })),
          },
          reason,
          fix.item && plain(fix.item),
          { advice: advice && plain(advice) },
        );
      return compose(
        selling ? '1つの品の販売を止めました' : 'まだ売れない品があります',
        hasFix
          ? `「${plain(gameName)}」の「${plain(name)}」を確かめたら、${isKept ? '返金したあとも、そのまま使えてしまいました' : '買っても正しく動きませんでした'}。`
          : `「${plain(gameName)}」の「${plain(name)}」の販売を、いったん止めました。`,
        ...(isKept ? [] : [whyBroken(reason, null)]),
        selling
          ? 'この品だけ、新しく買えないようにしました。ほかの品は、そのまま売れています。'
          : 'この品は、直るまで本物のお金では売れません。ほかの品は、そのままです。',
        hasFix
          ? `${request ? '下の文を、ゲームを作っている AI にそのまま貼ってください。' : ''}直して公開すると、もう一度確かめて、動けば自動で販売を${selling ? '再開' : '開始'}します。`
          : reason === 'page_unreachable'
            ? 'ページが開けるようになり、中身が前と同じなら、自動で販売を再開します。'
            : '運営が確かめたら、結果に合わせて販売を再開します。',
        ...(selling && hasFix && !isKept
          ? [
              'この品が使えないと知らせてきた人には、直るのを待たずに返金することがあります。返金の額と決済の手数料は、まだ振り込んでいない取り分から引きます。',
            ]
          : []),
        ...['', consoleUrl],
        ...(request ? ['', '---- ここから AI に貼る文 ----', request, '---- ここまで ----'] : []),
      );
    }
    case 'report_answered':
      return compose(
        '「使えない」とのお知らせへの返事',
        `「${plain(letter.gameName)}」の「${plain(letter.name)}」を自動で確かめたところ、動いていました。次の順に試してください。`,
        '',
        ...usageSteps.ja.map((step, i) => `${i + 1}. ${step}`),
        '',
        'それでも使えないときは、購入履歴で「まだ使えない」を押してください。運営が確かめて、返金するかどうかを決めます。',
        accountUrl,
        ...['', `注文の番号: ${letter.orderId}`],
      );
    case 'item_trouble':
      return compose(
        '買った品が使えないかもしれません',
        `「${plain(letter.gameName)}」の「${plain(letter.name)}」が、正しく動いていないことが分かりました。新しい販売を止め、開発者に修正を頼んでいます。`,
        '使えないときは、購入履歴から知らせてください。確かめて、動かなければ返金します。返金した品は使えなくなります。',
        '使えているときは、何もしなくて構いません。',
        ...['', accountUrl],
      );
    case 'report_closed':
      return compose(
        '「使えない」とのお知らせについて',
        `「${plain(letter.gameName)}」の「${plain(letter.name)}」を確かめたところ、動いていました。`,
        'ゲームを開き直して「買ったものを戻す」を押し、買ったときと同じアカウントでログインしてみてください。',
        'それでも使えないときは、下の問い合わせ先へ、注文の番号を添えてお知らせください。',
        ...['', `注文の番号: ${letter.orderId}`],
      );
    case 'payout_paid':
      return compose(
        '振り込みました',
        `${yen(letter.amount)}を振り込みました（売上${yen(letter.gross)}の分です）。`,
        ...(letter.fee > 0
          ? [`最低入金額に届いていなかったので、振込の費用${yen(letter.fee)}を引きました。`]
          : []),
        ...(letter.refundFees > 0
          ? [`動かなかった品を返金したときの決済の手数料${yen(letter.refundFees)}を引きました。`]
          : []),
        ...(letter.refundFees < 0
          ? [`前に引いた、返金の手数料${yen(-letter.refundFees)}を戻しました。`]
          : []),
        'これまでの振込は、管理画面の「販売と振込」で見られます。',
        ...['', consoleUrl],
      );
    case 'payout_failed':
      return compose(
        '振り込めませんでした',
        `${yen(letter.amount)}を振り込もうとしましたが、できませんでした。`,
        '管理画面の「販売と振込」で、振込先を確かめてください。直ったら、こちらからもう一度振り込みます。',
        ...['', consoleUrl],
      );
  }
}

import type { MailLetter } from '@game-api/db';

export interface Support {
  /** メールの最初と最後に出す名前。 */
  serviceName: string;
  /** 問い合わせ先。メールアドレスか、窓口の住所。 */
  contact: string;
  /** 開発者の管理画面。 */
  consoleUrl: string;
}

const yen = (amount: number) => `${amount.toLocaleString('ja-JP')}円`;
const when = (iso: string) =>
  new Date(iso).toLocaleString('ja-JP', {
    ...{ timeZone: 'Asia/Tokyo', dateStyle: 'medium', timeStyle: 'short' },
  });

/**
 * 名前は開発者が自由に付けられる。このサービスからのメールに、押せるリンクや偽の行を混ぜられないようにする。
 */
const plain = (name: string) =>
  name
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ')
    .replace(/:\/\//g, '：／／')
    .replace(/\.(?=\p{L})/gu, '．')
    .trim();

/** 出す文は、すべてここにある。 */
export function writeLetter(
  letter: MailLetter,
  { serviceName, contact, consoleUrl }: Support,
): { subject: string; text: string } {
  const compose = (subject: string, ...lines: string[]) => ({
    subject: `【${serviceName}】${subject}`,
    text: [...lines, '', '--', serviceName, `お問い合わせ: ${contact}`, ''].join('\n'),
  });
  switch (letter.kind) {
    case 'receipt':
    case 'refund': {
      const { gameName, draws, amount, orderId, at } = letter;
      const name = plain(letter.name) + (draws ? `（${draws}回）` : '');
      const details = [
        ...(gameName ? [`ゲーム: ${plain(gameName)}`] : []),
        `品: ${name}`,
        `金額: ${yen(amount)}（税込）`,
        `${letter.kind === 'receipt' ? '購入' : '返金'}の日時: ${when(at)}`,
        `注文の番号: ${orderId}`,
      ];
      return letter.kind === 'receipt'
        ? compose(
            '購入の控え',
            ...['お買い上げありがとうございます。', '', ...details, ''],
            '買ったものが見当たらないときは、ゲームの「買ったものを戻す」を押してください。',
            '覚えのない購入のときは、下の問い合わせ先へ、注文の番号を添えてお知らせください。',
          )
        : compose(
            '返金のお知らせ',
            ...['次の購入を返金しました。', '', ...details, ''],
            'カードの明細に出るまで、数日かかることがあります。返金した品は使えなくなります。',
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
    case 'payout_paid':
      return compose(
        '振り込みました',
        `${yen(letter.amount)}を振り込みました（売上${yen(letter.gross)}の分です）。`,
        ...(letter.fee > 0
          ? [`最低入金額に届いていなかったので、振込の費用${yen(letter.fee)}を引きました。`]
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

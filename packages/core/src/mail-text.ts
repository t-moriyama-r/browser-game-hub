import { isForbidden, whyBroken } from '@game-api/contracts';
import type { MailLetter } from '@game-api/db';
import { fixRequest } from '@game-api/sdk/fix';
import { exposedRequest, shownPath } from '@game-api/sdk/locked-guide';
import { composer, plain, type Support, type Written } from './mail-parts.ts';
import { writeBuyerLetter, type BuyerLetter } from './mail-text-buyer.ts';

export { plain, type Support } from './mail-parts.ts';
export { writeLoginCode } from './mail-text-buyer.ts';

const yen = (amount: number) => `${amount.toLocaleString('ja-JP')}円`;
/**
 * 送る文を作る。買った人への文は、その人の言葉で書く。
 * 開発者への文は、管理画面と同じく日本語だけ。
 */
export function writeLetter(letter: MailLetter, support: Support): Written {
  if (isForBuyer(letter)) return writeBuyerLetter(letter, support);
  const { consoleUrl } = support;
  const compose = composer(support, 'ja');
  switch (letter.kind) {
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
    case 'file_exposed':
      return compose(
        '有料のファイルが、買わなくても開けます',
        `「${plain(letter.gameName)}」の「${plain(letter.name)}」のファイルを暗号化しましたが、元のファイルもサイトに残っています。`,
        `残っているファイル: ${letter.files.map(shownPath).join('、')}`,
        'URL を知っている人は、買わなくても中身を見られます。販売は、そのまま続けています。',
        '下の文を、ゲームを作っている AI にそのまま貼り、直したゲームを公開してください。消えたかどうかは、1日に1回、自動で確かめます。',
        ...['', consoleUrl],
        ...['', '---- ここから AI に貼る文 ----'],
        exposedRequest(letter.files),
        '---- ここまで ----',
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
      const { gameName, name, reason, selling, fix, advice = null, byPerson = false } = letter;
      const isKept = reason === 'kept_after_refund';
      const isDoubted = isForbidden(reason);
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
          { advice: advice && plain(advice), byPerson },
        );
      return compose(
        selling ? '1つの品の販売を止めました' : 'まだ売れない品があります',
        isDoubted
          ? `「${plain(gameName)}」の「${plain(name)}」は、${byPerson ? '運営が見て、売れない品と決めました' : '売れない品かもしれません'}。`
          : hasFix
            ? `「${plain(gameName)}」の「${plain(name)}」を確かめたら、${isKept ? '返金したあとも、そのまま使えてしまいました' : '買っても正しく動きませんでした'}。`
            : `「${plain(gameName)}」の「${plain(name)}」の販売を、いったん止めました。`,
        ...(isKept ? [] : [whyBroken(reason, null)]),
        selling
          ? 'この品だけ、新しく買えないようにしました。ほかの品は、そのまま売れています。'
          : `この品は、${isDoubted ? '売ってよいと決まる' : '直る'}まで本物のお金では売れません。ほかの品は、そのままです。`,
        isDoubted
          ? `下の文を、ゲームを作っている AI にそのまま貼ってください。${byPerson ? '直して公開すると、運営がもう一度見ます。売ってよいと決まるまでは売れません。' : '直すと、もう一度確かめます。運営が見て、売ってよい品だと分かれば、直さなくても続きに進みます。'}`
          : hasFix
            ? `${request ? '下の文を、ゲームを作っている AI にそのまま貼ってください。' : ''}直して公開すると、もう一度確かめて、動けば自動で販売を${selling ? '再開' : '開始'}します。`
            : reason === 'page_unreachable'
              ? 'ページが開けるようになり、中身が前と同じなら、自動で販売を再開します。'
              : '運営が確かめたら、結果に合わせて販売を再開します。',
        ...(selling && hasFix && !isKept && !isDoubted
          ? [
              'この品が使えないと知らせてきた人には、直るのを待たずに返金することがあります。返金の額と決済の手数料は、まだ振り込んでいない取り分から引きます。',
            ]
          : []),
        ...['', consoleUrl],
        ...(request ? ['', '---- ここから AI に貼る文 ----', request, '---- ここまで ----'] : []),
      );
    }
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
    case 'payout_returned':
      return compose(
        '振込が銀行から戻されました',
        `先に振り込んだ${yen(letter.amount)}が、銀行から戻されました。口座が閉じているか、番号が違っているのかもしれません。`,
        '管理画面の「販売と振込」で、振込先を確かめてください。直ったら、こちらからもう一度振り込みます。取り分は減りません。',
        ...['', consoleUrl],
      );
    case 'payout_failed':
      return compose(
        '振り込めませんでした',
        `${yen(letter.amount)}を振り込もうとしましたが、できませんでした。`,
        '管理画面の「販売と振込」で、振込先を確かめてください。直ったら、こちらからもう一度振り込みます。',
        ...['', consoleUrl],
      );
    case 'bank_changed':
      return compose(
        '振込先の口座が替わりました',
        '売上を振り込む先の口座が替わりました。',
        letter.held
          ? 'ご本人の口座か運営が確かめるまで、振込を止めています。取り分は減りません。'
          : '次の振込から、新しい口座に振り込みます。',
        '覚えがないときは、誰かがあなたのアカウントに入っています。すぐに、下の問い合わせ先へお知らせください。',
        ...['', consoleUrl],
      );
    case 'bank_change': {
      const [title, ...lines] = BANK_CHANGE[letter.state];
      return compose(title, ...lines, ...['', consoleUrl]);
    }
    case 'passkey_added':
      return compose(
        'パスキーを登録しました',
        '振込先の口座を替えるときに使うパスキーが、1つ増えました。',
        '覚えがないときは、誰かがあなたのアカウントに入っています。すぐに、下の問い合わせ先へお知らせください。',
        ...['', consoleUrl],
      );
  }
}

/** 口座を替える申し込みの、題と文。 */
const BANK_CHANGE = {
  requested: [
    '振込先を替える申し込みを受け付けました',
    '売上を振り込む先の口座を替える申し込みを受け付けました。運営がご本人か確かめるので、返事をお待ちください。',
    '決まるまで、振込を止めています。取り分は減りません。',
    '覚えがないときは、管理画面の「販売と振込」で申し込みを取り消し、下の問い合わせ先へお知らせください。',
  ],
  allowed: [
    '振込先を替えられるようになりました',
    '管理画面の「販売と振込」を開き、7日以内に新しい口座を入れてください。',
    '口座が入ったら、ご本人の口座か運営がもう一度確かめてから、振込を再開します。',
    '登録していたパスキーは使えなくなりました。',
    '覚えがないときは、下の問い合わせ先へお知らせください。',
  ],
  reopened: [
    '振込先の口座を、もう一度入れてください',
    'いま入っている口座は、ご本人のものと確かめられませんでした。',
    '管理画面の「販売と振込」を開き、口座を入れ直してください。運営がもう一度確かめるまで、振込を止めています。取り分は減りません。',
    '登録していたパスキーは使えなくなりました。覚えがないときは、下の問い合わせ先へお知らせください。',
  ],
  denied: [
    '振込先を替える申し込みを、受け付けられませんでした',
    'ご本人か確かめられなかったので、振込先は前の口座のままにしました。振込はこれまで通り続けます。',
    '替える必要があるときは、下の問い合わせ先へお知らせください。',
  ],
  released: [
    '振込先を確かめました',
    '新しい口座がご本人のものだと確かめられたので、止めていた振込を再開します。',
    '覚えがないときは、すぐに、下の問い合わせ先へお知らせください。',
  ],
} satisfies Record<string, [string, ...string[]]>;

const FOR_BUYER = [
  ...(['receipt', 'refund', 'refund_failed'] as const),
  ...(['report_answered', 'report_closed', 'item_trouble', 'new_login'] as const),
];
const isForBuyer = (letter: MailLetter): letter is BuyerLetter =>
  (FOR_BUYER as MailLetter['kind'][]).includes(letter.kind);

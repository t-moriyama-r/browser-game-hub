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
        {
          reports: 'カード会社からの申し立てや警告が続いたため、自動で止めました。',
          unsafe_site:
            '登録したページが、詐欺や悪いプログラムの疑いがあるサイトの一覧に載っているため、自動で止めました。サイトが書き換えられていないかを確認してください。',
          operator: '運営が確認するために止めました。',
        }[letter.by],
        'すでに買った人は、そのまま使えます。自分のパソコンでのテスト購入もできます。',
        '販売の再開については、下の問い合わせ先にご連絡ください。',
      );
    case 'site_listed':
      return compose(
        '登録したページが、危険なサイトの一覧に載っています',
        `「${plain(letter.gameName)}」に登録したページが、詐欺や悪いプログラムの疑いがあるサイトの一覧に載っています。`,
        `載っているページ: ${plain(letter.url)}`,
        'サイトが書き換えられていないかを確認してください。載っている間は、買った人の画面に、サイトへのリンクを出しません。',
        '一覧から外れたかどうかは、1日に1回、自動で確認します。',
      );
    case 'sales_resumed':
      return compose(
        '販売を再開しました',
        `「${plain(letter.gameName)}」の販売を再開しました。`,
        '何もする必要はありません。',
      );
    case 'key_exposed':
      return compose(
        '秘密鍵が公開されています',
        `「${plain(letter.gameName)}」の秘密鍵（${letter.hint}）が、ブラウザから送られてきました。`,
        '鍵がゲームの中に書かれていて、誰でも読める状態です。この鍵を使った操作は受け付けませんでした。',
        'ゲームから鍵を消し、管理画面で鍵を止めてください。',
        ...['', consoleUrl],
      );
    case 'file_exposed':
      return compose(
        '有料のファイルが、買わなくても開ける状態です',
        `「${plain(letter.gameName)}」の「${plain(letter.name)}」のファイルを暗号化しましたが、元のファイルもサイトに残っています。`,
        `残っているファイル: ${letter.files.map(shownPath).join('、')}`,
        'URLを知っている人は、買わなくても中身を見られます。販売は続いています。',
        '下の文をそのままコピーして、ゲームを作っているAIに貼り付け、直したゲームを公開してください。元のファイルが消えたかどうかは、1日に1回、自動で確認します。',
        ...['', consoleUrl],
        ...['', '---- ここからAIに貼る文 ----'],
        exposedRequest(letter.files),
        '---- ここまで ----',
      );
    case 'file_unopened':
      return compose(
        '買った人が、有料のファイルを開けません',
        `「${plain(letter.gameName)}」の「${plain(letter.name)}」のファイルを確認したところ、いまの鍵では開けませんでした。`,
        `開けないファイル: ${letter.files.map(shownPath).join('、')}`,
        '前に暗号化したファイルか、壊れたファイルを公開している可能性があります。販売は続いています。',
        '管理画面の「有料のファイルを暗号化する」で元のファイルをもう一度変換し、できたファイルに差し替えて公開してから、「もう一度確認する」を押してください。もう使っていないファイルなら、サイトから消してください。',
        '直さないままだと、買った人からの連絡やページの変更をきっかけに、販売が止まることがあります。',
        ...['', consoleUrl],
      );
    case 'catalog_changed':
      return compose(
        '商品が変更されました',
        `「${plain(letter.gameName)}」の商品が、秘密鍵を使って変更されました。`,
        `変更された商品: ${letter.products.map(plain).join('、')}`,
        '心当たりがないときは、管理画面で鍵を止め、商品の内容を確認してください。',
        ...['', consoleUrl],
      );
    case 'keys_lost': {
      const { gameName, items, hasKey } = letter;
      return compose(
        'ゲームの設定をやり直してください',
        `運営の側で鍵を失くしたため、「${plain(gameName)}」で、次のことをお願いします。ご迷惑をおかけして申し訳ありません。`,
        ...(items.length > 0
          ? [
              `有料のファイルの暗号化: ${items.map(plain).join('、')}`,
              'これらのファイルは、いまのままでは新しく買った人が開けません。管理画面の「有料のファイルを暗号化する」で元のファイルをもう一度変換し、できたファイルに差し替えて公開してください。そのあと「もう一度確認する」を押してください。確認が済むまで、この商品の販売は止まります。',
            ]
          : []),
        ...(hasKey
          ? [
              '秘密鍵の作り直し: サーバーからの呼び出しが「秘密鍵が正しくありません」と断られるときは、管理画面で前の鍵を止めて新しい鍵を作り、サーバーに入れ直してください。',
            ]
          : []),
        'ゲームに貼った1行は、そのままで動きます。',
        ...['', consoleUrl],
      );
    }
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
        selling ? '1つの商品の販売を止めました' : 'まだ販売できない商品があります',
        isDoubted
          ? `「${plain(gameName)}」の「${plain(name)}」は、${byPerson ? '運営が確認し、販売できない商品と判断しました' : '販売できない商品の可能性があります'}。`
          : hasFix
            ? `「${plain(gameName)}」の「${plain(name)}」を確認したところ、${isKept ? '返金したあとも、そのまま使えてしまいました' : '買っても正しく動きませんでした'}。`
            : `「${plain(gameName)}」の「${plain(name)}」の販売を、一時的に止めました。`,
        ...(isKept ? [] : [whyBroken(reason, null)]),
        selling
          ? 'この商品だけ、新しく買えないようにしました。ほかの商品の販売は続いています。'
          : `この商品は、${isDoubted ? '販売してよいと決まる' : '直る'}まで、本物のお金では販売できません。ほかの商品には影響しません。`,
        isDoubted
          ? `下の文をそのままコピーして、ゲームを作っているAIに貼り付けてください。${byPerson ? '直して公開すると、運営がもう一度確認します。販売してよいと決まるまでは販売できません。' : '直して公開すると、もう一度確認します。運営が確認して販売してよい商品だと分かれば、直さなくても次の確認に進みます。'}`
          : hasFix
            ? `${request ? '下の文をそのままコピーして、ゲームを作っているAIに貼り付けてください。' : ''}直して公開すると、もう一度確認し、問題がなければ自動で販売を${selling ? '再開' : '開始'}します。`
            : reason === 'page_unreachable'
              ? 'ページを開けるようになり、内容が前と同じなら、自動で販売を再開します。'
              : '運営が確認し、問題がなければ販売を再開します。',
        ...(selling && hasFix && !isKept && !isDoubted
          ? [
              '「使えない」と連絡した人には、直るのを待たずに返金することがあります。返金した額と決済の手数料は、まだ振り込んでいない受け取り分から引きます。',
            ]
          : []),
        ...['', consoleUrl],
        ...(request ? ['', '---- ここからAIに貼る文 ----', request, '---- ここまで ----'] : []),
      );
    }
    case 'payout_paid':
      return compose(
        '振り込みました',
        `${yen(letter.amount)}を振り込みました（売上${yen(letter.gross)}の分）。`,
        ...(letter.fee > 0
          ? [`最低入金額に届いていなかったため、振込の費用${yen(letter.fee)}を引きました。`]
          : []),
        ...(letter.refundFees > 0
          ? [
              `動かなかった商品を返金したときの、決済の手数料${yen(letter.refundFees)}を引きました。`,
            ]
          : []),
        ...(letter.refundFees < 0
          ? [`以前に引いた返金の手数料${yen(-letter.refundFees)}を戻しました。`]
          : []),
        'これまでの振込は、管理画面の「販売と振込」で確認できます。',
        ...['', consoleUrl],
      );
    case 'payout_returned':
      return compose(
        '振込が銀行から戻されました',
        `以前に振り込んだ${yen(letter.amount)}が、銀行から戻されました。口座が解約されているか、口座番号が違う可能性があります。`,
        '管理画面の「販売と振込」で、振込先を確認してください。振込先が直ったら、こちらからもう一度振り込みます。受け取り分は減りません。',
        ...['', consoleUrl],
      );
    case 'payout_failed':
      return compose(
        '振り込めませんでした',
        `${yen(letter.amount)}を振り込もうとしましたが、できませんでした。`,
        '管理画面の「販売と振込」で、振込先を確認してください。振込先が直ったら、こちらからもう一度振り込みます。',
        ...['', consoleUrl],
      );
    case 'bank_changed':
      return compose(
        '振込先の口座が変更されました',
        '売上を振り込む口座が変更されました。',
        letter.held
          ? 'ご本人の口座かどうかを運営が確認するまで、振込を止めています。受け取り分は減りません。'
          : '次の振込から、新しい口座に振り込みます。',
        '心当たりがないときは、ほかの人があなたのアカウントにログインしています。すぐに、下の問い合わせ先にお知らせください。',
        ...['', consoleUrl],
      );
    case 'bank_change': {
      const [title, ...lines] = BANK_CHANGE[letter.state];
      return compose(title, ...lines, ...['', consoleUrl]);
    }
    case 'passkey_added':
      return compose(
        'パスキーを登録しました',
        '振込先の口座を変更するときに使うパスキーが、1つ増えました。',
        '心当たりがないときは、ほかの人があなたのアカウントにログインしています。すぐに、下の問い合わせ先にお知らせください。',
        ...['', consoleUrl],
      );
  }
}

/** 口座を変える申し込みの、題と文。 */
const BANK_CHANGE = {
  requested: [
    '振込先の変更の申し込みを受け付けました',
    '売上を振り込む口座を変更する申し込みを受け付けました。ご本人からの申し込みかどうかを運営が確認します。結果のお知らせをお待ちください。',
    '確認が終わるまで、振込を止めています。受け取り分は減りません。',
    '心当たりがないときは、管理画面の「販売と振込」で申し込みを取り消し、下の問い合わせ先にお知らせください。',
  ],
  allowed: [
    '振込先を変更できるようになりました',
    '管理画面の「販売と振込」を開き、7日以内に新しい口座を入力してください。',
    '入力のあと、ご本人の口座かどうかを運営がもう一度確認してから、振込を再開します。',
    '登録していたパスキーは使えなくなりました。',
    '心当たりがないときは、下の問い合わせ先にお知らせください。',
  ],
  reopened: [
    '振込先の口座を、もう一度入力してください',
    '現在の口座がご本人のものかどうかを、確認できませんでした。',
    '管理画面の「販売と振込」を開き、口座を入力し直してください。運営がもう一度確認するまで、振込を止めています。受け取り分は減りません。',
    '登録していたパスキーは使えなくなりました。心当たりがないときは、下の問い合わせ先にお知らせください。',
  ],
  denied: [
    '振込先の変更を承認できませんでした',
    'ご本人からの申し込みかどうかを確認できなかったため、振込先は前の口座のままにしました。振込はこれまでどおり続けます。',
    '変更が必要なときは、下の問い合わせ先にご連絡ください。',
  ],
  released: [
    '振込先の確認が終わりました',
    '新しい口座がご本人のものだと確認できたため、止めていた振込を再開します。',
    '心当たりがないときは、すぐに下の問い合わせ先にお知らせください。',
  ],
} satisfies Record<string, [string, ...string[]]>;

const FOR_BUYER = [
  ...(['receipt', 'refund', 'refund_accepted', 'refund_failed'] as const),
  ...(['report_answered', 'report_closed', 'item_trouble', 'new_login'] as const),
];
const isForBuyer = (letter: MailLetter): letter is BuyerLetter =>
  (FOR_BUYER as MailLetter['kind'][]).includes(letter.kind);

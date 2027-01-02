import {
  SIGN_IN_NAMES,
  usageSteps,
  type Lang,
  type RecheckMail,
  type RefundMethod,
  type SignInProvider,
} from '@game-api/contracts';
import type { MailLetter } from '@game-api/db';
import { composer, plain, type Sender, type Support, type Written } from './mail-parts.ts';

/** 買った人へのメール。その人の言葉で書く。 */
export type BuyerLetter = Extract<
  MailLetter,
  {
    kind:
      | ('receipt' | 'refund' | 'refund_accepted' | 'refund_failed' | 'voided')
      | ('report_answered' | 'report_closed' | 'item_trouble')
      | ('new_login' | 'linked' | 'unlinked')
      | ('email_changed' | 'card_saved' | 'card_browser');
  }
>;
type OrderLetter = Extract<
  BuyerLetter,
  { kind: 'receipt' | 'refund' | 'refund_accepted' | 'refund_failed' | 'voided' }
>;
interface Text {
  subject: string;
  lines: string[];
}

/** 1つの言葉での、買った人への文のすべて。urls は、押せるリンクになる所。 */
interface BuyerTexts {
  /** origin は、番号を入れてよい画面の住所。 */
  loginCode: (code: string, minutes: number, origin: string) => Text;
  /** 初めて使う SSO を、会員につなぐための番号。name は、SSO の名前。 */
  linkCode: (code: string, minutes: number, origin: string, name: string) => Text;
  leaveCode: (code: string, minutes: number, origin: string) => Text;
  unlinkCode: (code: string, minutes: number, origin: string) => Text;
  cardCode: (code: string, minutes: number, origin: string) => Text;
  /** アドレスを変えるための番号。いまのアドレスと、変えた先のアドレスに送る分。 */
  changeCode: (code: string, minutes: number, origin: string) => Text;
  changeToCode: (code: string, minutes: number, origin: string) => Text;
  newLogin: (at: string, accountUrl: string) => Text;
  cardSaved: (at: string, accountUrl: string) => Text;
  cardBrowser: (at: string, accountUrl: string) => Text;
  /** SSO が会員につながった。name は、SSO の名前。 */
  linked: (at: string, accountUrl: string, name: string) => Text;
  unlinked: (at: string, accountUrl: string, name: string) => Text;
  /** アドレスが変わった。前のアドレスと、新しいアドレスに送る分。 */
  emailLeft: (at: string, accountUrl: string) => Text;
  emailChanged: (at: string, accountUrl: string) => Text;
  /** 注文の中身。1行に1つ。 */
  details: (letter: OrderLetter) => string[];
  receipt: (details: string[], accountUrl: string) => Text;
  refund: (details: string[], how: { isBroken: boolean; method: RefundMethod | null }) => Text;
  /** 返金すると決めた。お金は、まだ返していない。 */
  refundAccepted: (details: string[], isBroken: boolean) => Text;
  refundFailed: (details: string[], isUsable: boolean) => Text;
  /** 引き落とす前に取り消した。 */
  voided: (details: string[], isBroken: boolean) => Text;
  reportAnswered: (item: Named, orderId: string, accountUrl: string) => Text;
  reportClosed: (item: Named, orderId: string) => Text;
  itemTrouble: (item: Named, accountUrl: string) => Text;
}
interface Named {
  gameName: string;
  name: string;
}

const TOKYO = { timeZone: 'Asia/Tokyo' } as const;
const momentIn = (locale: string) => (at: string) =>
  new Date(at).toLocaleString(locale, { ...TOKYO, dateStyle: 'medium', timeStyle: 'short' });
const [momentJa, momentEn] = [momentIn('ja-JP'), momentIn('en')];

const ja: BuyerTexts = {
  loginCode: (code, minutes, origin) => ({
    subject: '確認コードのお知らせ',
    lines: [
      ...['ログインの画面に、次の確認コードを入力してください。', '', code, ''],
      `確認コードを入力してよいのは、アドレスが ${origin}/ で始まる画面だけです。よく似た別のアドレスの画面には入力しないでください。`,
      `確認コードの有効期限は${minutes}分です。確認コードは、誰にも教えないでください。`,
      '心当たりがないときは、このメールを無視してください。確認コードを入力しない限り、ログインはされません。',
    ],
  }),
  linkCode: (code, minutes, origin, name) => ({
    subject: `${name}でのログインの確認コード`,
    lines: [
      `${name}でのログインを、この会員につなぐための確認コードです。${name}のログインを始めた画面に入力してください。`,
      ...['', code, ''],
      `確認コードを入力してよいのは、アドレスが ${origin}/ で始まる画面だけです。よく似た別のアドレスの画面には入力しないでください。`,
      `確認コードの有効期限は${minutes}分です。確認コードは、誰にも教えないでください。教えると、相手が${name}からこの会員に入れるようになります。`,
      '心当たりがないときは、このメールを無視してください。確認コードを入力しない限り、つながりません。',
    ],
  }),
  leaveCode: (code, minutes, origin) => ({
    subject: '退会するための確認コード',
    lines: [
      '退会するための確認コードです。マイページの、退会の画面に入力してください。入力して「この内容で退会する」を押すと退会が終わり、元に戻せません。',
      ...['', code, ''],
      `確認コードを入力してよいのは、アドレスが ${origin}/ で始まる画面だけです。よく似た別のアドレスの画面には入力しないでください。`,
      `確認コードの有効期限は${minutes}分です。確認コードは、誰にも教えないでください。教えると、持ち物をすべて失います。`,
      '心当たりがないときは、ほかの人があなたのアカウントにログインしています。確認コードは入力せず、マイページで「すべての端末でログアウト」を押してください。',
    ],
  }),
  unlinkCode: (code, minutes, origin) => ({
    subject: 'ログイン方法を外すための確認コード',
    lines: [
      'ログイン方法を外すための確認コードです。手続きを始めたマイページに入力してください。',
      ...['', code, ''],
      `確認コードを入力してよいのは、アドレスが ${origin}/ で始まる画面だけです。よく似た別のアドレスの画面には入力しないでください。`,
      `確認コードの有効期限は${minutes}分です。確認コードは、誰にも教えないでください。`,
      '心当たりがないときは、ほかの人があなたのアカウントにログインしています。確認コードは入力せず、マイページで「すべての端末でログアウト」を押してください。',
    ],
  }),
  cardCode: (code, minutes, origin) => ({
    subject: '保存したカードを使うための確認コード',
    lines: [
      '保存したカードを、このブラウザでも使えるようにするための確認コードです。手続きを始めた購入画面に入力してください。',
      ...['', code, ''],
      `確認コードを入力してよいのは、アドレスが ${origin}/ で始まる画面だけです。よく似た別のアドレスの画面には入力しないでください。`,
      `確認コードの有効期限は${minutes}分です。確認コードは、誰にも教えないでください。教えると、保存したカードで買い物をされます。`,
      '心当たりがないときは、ほかの人があなたのアカウントにログインしています。確認コードは入力せず、マイページで「すべての端末でログアウト」を押してください。',
    ],
  }),
  changeCode: (code, minutes, origin) => ({
    subject: 'メールアドレスを変えるための確認コード',
    lines: [
      'メールアドレスを変えるための確認コードです。手続きを始めたマイページの「いまのアドレスに届いた確認コード」に入力してください。',
      ...['', code, ''],
      `確認コードを入力してよいのは、アドレスが ${origin}/ で始まる画面だけです。よく似た別のアドレスの画面には入力しないでください。`,
      `確認コードの有効期限は${minutes}分です。確認コードは、誰にも教えないでください。教えると、アカウントを取られ、元に戻せません。`,
      '心当たりがないときは、ほかの人があなたのアカウントにログインしています。確認コードは入力せず、マイページで「すべての端末でログアウト」を押してください。',
    ],
  }),
  changeToCode: (code, minutes, origin) => ({
    subject: 'メールアドレスを変えるための確認コード',
    lines: [
      '登録するメールアドレスを、このアドレスに変えるための確認コードです。手続きを始めたマイページの「新しいアドレスに届いた確認コード」に入力してください。',
      ...['', code, ''],
      `確認コードを入力してよいのは、アドレスが ${origin}/ で始まる画面だけです。よく似た別のアドレスの画面には入力しないでください。`,
      `確認コードの有効期限は${minutes}分です。確認コードは、誰にも教えないでください。`,
      '心当たりがないときは、このメールを無視してください。確認コードを入力しない限り、このアドレスは登録されません。',
    ],
  }),
  cardSaved: (at, accountUrl) => ({
    subject: 'カードを保存しました',
    lines: [
      `${momentJa(at)}（日本時間）に、お支払いに使ったカードを保存しました。次からは、番号を入力せずに支払えます。`,
      '',
      'ご自身で保存したのであれば、何もする必要はありません。',
      '心当たりがなければ、ほかの人があなたのアカウントにログインしています。マイページでカードを削除し、「すべての端末でログアウト」を押してください。',
      ...['', accountUrl],
    ],
  }),
  cardBrowser: (at, accountUrl) => ({
    subject: '保存したカードを使えるブラウザが増えました',
    lines: [
      `${momentJa(at)}（日本時間）に、確認コードが入力され、保存したカードを使えるブラウザが増えました。`,
      '',
      'ご自身で入力したのであれば、何もする必要はありません。',
      '心当たりがなければ、ほかの人がこのメールを読んでいるおそれがあります。先にメールのパスワードを変え、マイページでカードを削除してください。',
      ...['', accountUrl],
    ],
  }),
  linked: (at, accountUrl, name) => ({
    subject: `${name}でのログインを追加しました`,
    lines: [
      `${momentJa(at)}（日本時間）に、${name}でのログインを追加しました。これからは、${name}だけでログインできます。`,
      '',
      'ご自身で追加したのであれば、何もする必要はありません。',
      `心当たりがなければ、マイページの「ログイン方法」で、この日時に追加した${name}を外してください。「すべての端末でログアウト」を押しただけでは、${name}でのログインは止まりません。`,
      ...['', accountUrl],
    ],
  }),
  unlinked: (at, accountUrl, name) => ({
    subject: `${name}でのログインを外しました`,
    lines: [
      `${momentJa(at)}（日本時間）に、${name}でのログインを外しました。ほかの端末とゲームは、ログアウトしています。`,
      '',
      'ご自身で外したのであれば、何もする必要はありません。',
      '心当たりがなければ、ほかの人がこのメールを読んでいるおそれがあります。先にメールのパスワードを変え、マイページで「すべての端末でログアウト」を押してください。',
      ...['', accountUrl],
    ],
  }),
  emailLeft: (at, accountUrl) => ({
    subject: 'メールアドレスを変更しました',
    lines: [
      `${momentJa(at)}（日本時間）に、登録しているメールアドレスが変わりました。これからは、このアドレスではログインできず、お知らせも届きません。`,
      '',
      'ご自身で変更したのであれば、何もする必要はありません。',
      '心当たりがないときは、つないだLINEやGoogleで入れるか確かめてください。アドレスは、こちらでは元に戻せません。',
      ...['', accountUrl],
    ],
  }),
  emailChanged: (at, accountUrl) => ({
    subject: 'メールアドレスを変更しました',
    lines: [
      `${momentJa(at)}（日本時間）に、登録しているメールアドレスを、このアドレスに変更しました。これからは、このアドレスに届く確認コードでログインします。`,
      '',
      'ほかの端末とゲームは、ログアウトしています。保存したカードがあったときは、削除しています。',
      'つないだLINEやGoogleなどは、そのまま使えます。',
      ...['', accountUrl],
    ],
  }),
  newLogin: (at, accountUrl) => ({
    subject: '新しい端末でログインがありました',
    lines: [
      `${momentJa(at)}（日本時間）に、初めて使うブラウザでログインがありました。`,
      '',
      'ご自身のログインであれば、何もする必要はありません。ブラウザの Cookie を消したあとにログインしたときも、このメールが届きます。',
      '心当たりがないときは、マイページを開いて「すべての端末でログアウト」を押してください。',
      ...['', accountUrl],
    ],
  }),
  details: ({ kind, gameName, name, draws, amount, at, orderId }) => [
    ...(gameName ? [`ゲーム: ${plain(gameName)}`] : []),
    `商品: ${plain(name)}${draws ? `（${draws}回）` : ''}`,
    `金額: ${amount.toLocaleString('ja-JP')}円（税込）`,
    `${kind === 'refund' ? '返金' : '購入'}の日時: ${new Date(at).toLocaleString('ja-JP', {
      ...{ ...TOKYO, dateStyle: 'medium', timeStyle: 'short' },
    })}`,
    `注文番号: ${orderId}`,
  ],
  receipt: (details, accountUrl) => ({
    subject: '購入の控え',
    lines: [
      ...['お買い上げありがとうございます。', '', ...details, ''],
      '買ったものがゲームに表示されないときは、ゲームの「買ったものを戻す」を押してください。',
      'それでも使えないときは、マイページの購入履歴にある「使えないとき」からお知らせください。動かないと確認できたら返金します。',
      ...[accountUrl, ''],
      '購入した覚えがないときは、注文番号を添えて、下の問い合わせ先にお知らせください。',
    ],
  }),
  refund: (details, { isBroken, method }) => ({
    subject: '返金のお知らせ',
    lines: [
      isBroken
        ? '商品が正しく動いていないことを確認したため、次の購入を返金しました。'
        : '次の購入を返金しました。',
      ...['', ...details, ''],
      method
        ? `カードに返金できなかったため、${
            { bank_transfer: '銀行振込', registered_mail: '現金書留', other: '別の方法' }[method]
          }で返金しました。`
        : 'カードの明細に表示されるまで、5から10営業日ほどかかります。',
      '返金した商品は使えなくなります。',
    ],
  }),
  refundAccepted: (details, isBroken) => ({
    subject: '返金を受け付けました',
    lines: [
      isBroken
        ? '商品が正しく動いていないことを確認したため、次の購入を返金します。'
        : '次の購入を返金します。',
      ...['', ...details, ''],
      'ふつうは翌日までに、カード会社へ返金を依頼します。手続きが済んだら、もう一度メールでお知らせします。',
      '返金が済むと、この商品は使えなくなります。',
    ],
  }),
  refundFailed: (details, isUsable) => ({
    subject: '返金が届きませんでした',
    lines: [
      '次の購入を返金しましたが、カード会社などが受け付けず、お金がこちらに戻ってきました。',
      ...['', ...details, ''],
      '今後の対応を、こちらで確認しています。返金したときは、もう一度お知らせします。',
      ...(isUsable ? ['いまは、商品を前と同じように使えます。'] : []),
      'カードを変更または解約したときは、注文番号を添えて、下の問い合わせ先にお知らせください。カード番号は書かないでください。',
    ],
  }),
  voided: (details, isBroken) => ({
    subject: '代金はいただきません',
    lines: [
      isBroken
        ? '次の商品は、確かめたところ使えませんでした。代金はいただきません。受け取った品は取り消しました。'
        : '次の購入を取り消しました。代金はいただきません。受け取った品も取り消しました。',
      ...['', ...details, ''],
      'カードの明細に出ていても、あとで消えます。デビットカードとプリペイドカードでは、お金が戻るまでに日数がかかることがあります。',
    ],
  }),
  reportAnswered: ({ gameName, name }, orderId, accountUrl) => ({
    subject: '「使えない」とのご連絡への回答',
    lines: [
      `「${gameName}」の「${name}」を自動で確認したところ、動いていました。次の順にお試しください。`,
      ...['', ...usageSteps.ja.map((step, i) => `${i + 1}. ${step}`), ''],
      'それでも使えないときは、マイページの購入履歴で「まだ使えない」を押してください。運営が確認し、返金するかどうかを決めます。',
      ...[accountUrl, '', `注文番号: ${orderId}`],
    ],
  }),
  reportClosed: ({ gameName, name }, orderId) => ({
    subject: '「使えない」とのご連絡について',
    lines: [
      `「${gameName}」の「${name}」を確認したところ、動いていました。`,
      'ゲームを開き直して「買ったものを戻す」を押し、買ったときと同じアカウントでログインしてみてください。',
      'それでも使えないときは、注文番号を添えて、下の問い合わせ先にお知らせください。',
      ...['', `注文番号: ${orderId}`],
    ],
  }),
  itemTrouble: ({ gameName, name }, accountUrl) => ({
    subject: '買った商品が使えないかもしれません',
    lines: [
      `「${gameName}」の「${name}」が正しく動いていないことが分かりました。新しい販売を止め、開発者に修正を依頼しています。`,
      '使えないときは、マイページの購入履歴からお知らせください。確認して、動かなければ返金します。返金した商品は使えなくなります。',
      '問題なく使えているときは、何もする必要はありません。',
      ...['', accountUrl],
    ],
  }),
};

const en: BuyerTexts = {
  loginCode: (code, minutes, origin) => ({
    subject: 'Your sign-in code',
    lines: [
      ...['Enter this code on the sign-in screen.', '', code, ''],
      `Enter it only on a page whose address starts with ${origin}/. Do not enter it on a page with a similar but different address.`,
      `It works for ${minutes} minutes. Do not share it with anyone.`,
      'If you did not ask for it, you can ignore this email. Nobody can sign in without entering the code.',
    ],
  }),
  linkCode: (code, minutes, origin, name) => ({
    subject: `Your code to connect ${name}`,
    lines: [
      `This code connects ${name} to your account. Enter it on the screen where you started signing in with ${name}.`,
      ...['', code, ''],
      `Enter it only on a page whose address starts with ${origin}/. Do not enter it on a page with a similar but different address.`,
      `It works for ${minutes} minutes. Do not share it with anyone. Anyone who has it can sign in to your account with their own ${name}.`,
      'If you did not ask for it, you can ignore this email. Nothing is connected unless the code is entered.',
    ],
  }),
  leaveCode: (code, minutes, origin) => ({
    subject: 'Your code to delete your account',
    lines: [
      'This code is for deleting your account. Enter it on your account page, where you started, and press "Delete my account". This cannot be undone.',
      ...['', code, ''],
      `Enter it only on a page whose address starts with ${origin}/. Do not enter it on a page with a similar but different address.`,
      `It works for ${minutes} minutes. Do not share it with anyone. Anyone who has it can make you lose all your items.`,
      'If you did not ask for it, someone else is signed in to your account. Do not enter the code. Open your account page and choose "Sign out on all devices".',
    ],
  }),
  unlinkCode: (code, minutes, origin) => ({
    subject: 'Your code to remove a sign-in method',
    lines: [
      'This code is for removing a sign-in method. Enter it on your account page, where you started.',
      ...['', code, ''],
      `Enter it only on a page whose address starts with ${origin}/. Do not enter it on a page with a similar but different address.`,
      `It works for ${minutes} minutes. Do not share it with anyone.`,
      'If you did not ask for it, someone else is signed in to your account. Do not enter the code. Open your account page and choose "Sign out on all devices".',
    ],
  }),
  cardCode: (code, minutes, origin) => ({
    subject: 'Your code to use your saved card',
    lines: [
      'This code lets you use your saved card in this browser. Enter it on the purchase screen where you started.',
      ...['', code, ''],
      `Enter it only on a page whose address starts with ${origin}/. Do not enter it on a page with a similar but different address.`,
      `It works for ${minutes} minutes. Do not share it with anyone. Anyone who has it can buy things with your saved card.`,
      'If you did not ask for it, someone else is signed in to your account. Do not enter the code. Open your account page and choose "Sign out on all devices".',
    ],
  }),
  changeCode: (code, minutes, origin) => ({
    subject: 'Your code to change your email address',
    lines: [
      'This code is for changing your email address. Enter it under "Code sent to your current address" on your account page, where you started.',
      ...['', code, ''],
      `Enter it only on a page whose address starts with ${origin}/. Do not enter it on a page with a similar but different address.`,
      `It works for ${minutes} minutes. Do not share it with anyone. Anyone who has it can take over your account, and we cannot undo that.`,
      'If you did not ask for it, someone else is signed in to your account. Do not enter the code. Open your account page and choose "Sign out on all devices".',
    ],
  }),
  changeToCode: (code, minutes, origin) => ({
    subject: 'Your code to change your email address',
    lines: [
      'This code is for changing the email address of an account to this one. Enter it under "Code sent to your new address" on your account page, where you started.',
      ...['', code, ''],
      `Enter it only on a page whose address starts with ${origin}/. Do not enter it on a page with a similar but different address.`,
      `It works for ${minutes} minutes. Do not share it with anyone.`,
      'If you did not ask for it, you can ignore this email. This address is not used unless the code is entered.',
    ],
  }),
  cardSaved: (at, accountUrl) => ({
    subject: 'Your card was saved',
    lines: [
      `The card you paid with was saved on ${momentEn(at)} (Japan time). Next time, you can pay without entering the number.`,
      '',
      'If you did this, you do not need to do anything.',
      'If this was not you, someone else is signed in to your account. Open your account page, delete the card, and press "Sign out on all devices".',
      ...['', accountUrl],
    ],
  }),
  cardBrowser: (at, accountUrl) => ({
    subject: 'Your saved card can be used in one more browser',
    lines: [
      `A code was entered on ${momentEn(at)} (Japan time), and your saved card can now be used in one more browser.`,
      '',
      'If you did this, you do not need to do anything.',
      'If this was not you, someone else may be reading your email. First change the password of your email, then delete the card on your account page.',
      ...['', accountUrl],
    ],
  }),
  linked: (at, accountUrl, name) => ({
    subject: `${name} sign-in was added to your account`,
    lines: [
      `${name} sign-in was added to your account on ${momentEn(at)} (Japan time). From now on, ${name} alone is enough to sign in.`,
      '',
      'If you did this, you do not need to do anything.',
      `If this was not you, open your account page and remove the ${name} added at this time under "Sign-in methods". "Sign out on all devices" alone does not stop ${name} from signing in.`,
      ...['', accountUrl],
    ],
  }),
  unlinked: (at, accountUrl, name) => ({
    subject: `${name} sign-in was removed from your account`,
    lines: [
      `${name} sign-in was removed from your account on ${momentEn(at)} (Japan time). Other devices and games were signed out.`,
      '',
      'If you did this, you do not need to do anything.',
      'If this was not you, someone else may be reading your email. First change the password of your email, then open your account page and press "Sign out on all devices".',
      ...['', accountUrl],
    ],
  }),
  emailLeft: (at, accountUrl) => ({
    subject: 'Your email address was changed',
    lines: [
      `The email address of your account was changed on ${momentEn(at)} (Japan time). You can no longer sign in with this address, and we no longer send notices to it.`,
      '',
      'If you did this, you do not need to do anything.',
      'If this was not you, check whether you can still sign in with the LINE or Google account you connected. We cannot change the address back.',
      ...['', accountUrl],
    ],
  }),
  emailChanged: (at, accountUrl) => ({
    subject: 'Your email address was changed',
    lines: [
      `The email address of your account was changed to this one on ${momentEn(at)} (Japan time). From now on, we send your sign-in codes to this address.`,
      '',
      'Other devices and games were signed out. If you had a saved card, it was deleted.',
      'The LINE, Google and other accounts you connected still work.',
      ...['', accountUrl],
    ],
  }),
  newLogin: (at, accountUrl) => ({
    subject: 'New sign-in to your account',
    lines: [
      `Someone signed in to your account from a browser we have not seen before, on ${momentEn(at)} (Japan time).`,
      '',
      'If this was you, you do not need to do anything. You also get this email when you sign in after clearing your cookies.',
      'If this was not you, open your account page and press "Sign out on all devices".',
      ...['', accountUrl],
    ],
  }),
  details: ({ kind, gameName, name, draws, amount, at, orderId }) => [
    ...(gameName ? [`Game: ${plain(gameName)}`] : []),
    `Item: ${plain(name)}${draws ? ` (${draws} ${draws === 1 ? 'draw' : 'draws'})` : ''}`,
    `Amount: JPY ${amount.toLocaleString('en')} (tax included)`,
    `${kind === 'refund' ? 'Refunded' : 'Purchased'}: ${new Date(at).toLocaleString('en', {
      ...{ ...TOKYO, dateStyle: 'medium', timeStyle: 'short' },
    })} (Japan time)`,
    `Order number: ${orderId}`,
  ],
  receipt: (details, accountUrl) => ({
    subject: 'Your receipt',
    lines: [
      ...['Thank you for your purchase.', '', ...details, ''],
      'If you cannot find what you bought, press "Restore purchases" in the game.',
      'If it still does not work, press "Not working?" next to the purchase in your account. If we find that it does not work, we refund it.',
      ...[accountUrl, ''],
      'If you do not recognize this purchase, contact us at the address below with the order number.',
    ],
  }),
  refund: (details, { isBroken, method }) => ({
    subject: 'Your refund',
    lines: [
      isBroken
        ? 'We checked and found that it was not working correctly, so we refunded this purchase.'
        : 'We refunded this purchase.',
      ...['', ...details, ''],
      method
        ? `We could not refund it to your card, so we paid you back ${
            {
              bank_transfer: 'by bank transfer',
              registered_mail: 'in cash by registered mail',
              other: 'another way',
            }[method]
          }.`
        : 'It usually takes 5 to 10 business days to appear on your card statement.',
      'You can no longer use the refunded item.',
    ],
  }),
  refundAccepted: (details, isBroken) => ({
    subject: 'We are refunding your purchase',
    lines: [
      isBroken
        ? 'We checked and found that it was not working correctly, so we are refunding this purchase.'
        : 'We are refunding this purchase.',
      ...['', ...details, ''],
      'We usually ask your card company for the refund by the next day. We will email you again when it is done.',
      'Once it is refunded, you can no longer use this item.',
    ],
  }),
  refundFailed: (details, isUsable) => ({
    subject: 'Your refund did not go through',
    lines: [
      'The refund for this purchase was not accepted, for example by your card company, and came back to us.',
      ...['', ...details, ''],
      'We are working out what to do. We will email you again when we have paid you back.',
      ...(isUsable ? ['For now, you can use the item as before.'] : []),
      'If you have changed or canceled your card, contact us at the address below with the order number. Do not write your card number.',
    ],
  }),
  voided: (details, isBroken) => ({
    subject: 'You will not be charged',
    lines: [
      isBroken
        ? 'We checked and found that this item did not work. You will not be charged, and we have removed the item.'
        : 'This purchase was canceled. You will not be charged, and we have removed the item.',
      ...['', ...details, ''],
      'If it shows on your card statement, it will disappear later. With a debit or prepaid card, it can take some days to get the money back.',
    ],
  }),
  reportAnswered: ({ gameName, name }, orderId, accountUrl) => ({
    subject: 'About the problem you reported',
    lines: [
      `We checked "${name}" in "${gameName}" automatically, and it was working. Please try these steps in order.`,
      ...['', ...usageSteps.en.map((step, i) => `${i + 1}. ${step}`), ''],
      'If it still does not work, press "Still not working" next to the purchase in your account. Our team will check and decide whether to refund it.',
      ...[accountUrl, '', `Order number: ${orderId}`],
    ],
  }),
  reportClosed: ({ gameName, name }, orderId) => ({
    subject: 'About the problem you reported',
    lines: [
      `We checked "${name}" in "${gameName}", and it was working.`,
      'Reload the game, press "Restore purchases" and sign in with the same account you used to buy it.',
      'If it still does not work, contact us at the address below with the order number.',
      ...['', `Order number: ${orderId}`],
    ],
  }),
  itemTrouble: ({ gameName, name }, accountUrl) => ({
    subject: 'An item you bought may not be working',
    lines: [
      `We found that "${name}" in "${gameName}" is not working correctly. We have stopped selling it and asked the developer to fix it.`,
      'If it does not work for you, let us know from your purchases. We will check it and refund you if it does not work. Refunded items can no longer be used.',
      'If it works for you, you do not need to do anything.',
      ...['', accountUrl],
    ],
  }),
};

const texts: Record<Lang, BuyerTexts> = { ja, en };

/** 確認コード。件名は通知やサーバーの記録に出るので、番号は本文にだけ書く。 */
export function writeLoginCode(
  {
    code,
    minutes,
    origin,
    linking,
    before,
  }: {
    code: string;
    minutes: number;
    origin: string;
    linking?: SignInProvider | undefined;
    before?: RecheckMail | undefined;
  },
  sender: Sender,
  lang: Lang = 'ja',
): Written {
  const { loginCode, linkCode, leaveCode, unlinkCode, cardCode, ...more } = texts[lang];
  const { subject, lines } = before
    ? {
        ...{ leaving: leaveCode, unlinking: unlinkCode, card: cardCode },
        ...{ changing: more.changeCode, changing_to: more.changeToCode },
      }[before](code, minutes, origin)
    : linking
      ? linkCode(code, minutes, origin, SIGN_IN_NAMES[linking])
      : loginCode(code, minutes, origin);
  return composer(sender, lang)(subject, ...lines);
}

export function writeBuyerLetter(letter: BuyerLetter, support: Support): Written {
  const { accountUrl } = support;
  /** 本人の言葉は覚えていない。したのがほかの人なら、その人の言葉で書いても本人に伝わらないので、両方で書く。 */
  const inBoth = (write: (t: BuyerTexts) => Text) => {
    const [first, second] = [write(ja), write(en)];
    const subject = `${first.subject} / ${second.subject}`;
    return composer(support, 'ja')(subject, ...first.lines, '', ...second.lines);
  };
  if (letter.kind === 'new_login') return inBoth((t) => t.newLogin(letter.at, accountUrl));
  if (letter.kind === 'card_saved' || letter.kind === 'card_browser') {
    const { kind, at } = letter;
    return inBoth((t) => (kind === 'card_saved' ? t.cardSaved : t.cardBrowser)(at, accountUrl));
  }
  if (letter.kind === 'email_changed') {
    const { to, at } = letter;
    return inBoth((t) => (to === 'old' ? t.emailLeft : t.emailChanged)(at, accountUrl));
  }
  if (letter.kind === 'linked' || letter.kind === 'unlinked') {
    const { kind, at, provider } = letter;
    return inBoth((t) => t[kind](at, accountUrl, SIGN_IN_NAMES[provider]));
  }
  // 言葉を選べるようになる前に書いた手紙には、lang がない。
  const { lang = 'ja' } = letter;
  const { subject, lines } = wordsFor(letter, texts[lang], support);
  return composer(support, lang)(subject, ...lines);
}

function wordsFor(
  letter: Exclude<
    BuyerLetter,
    { kind: 'new_login' | 'linked' | 'unlinked' | 'email_changed' | 'card_saved' | 'card_browser' }
  >,
  t: BuyerTexts,
  { accountUrl }: Support,
): Text {
  switch (letter.kind) {
    case 'receipt':
      return t.receipt(t.details(letter), accountUrl);
    case 'refund': {
      const { isBroken = false, method = null } = letter;
      return t.refund(t.details(letter), { isBroken, method });
    }
    case 'refund_accepted':
      return t.refundAccepted(t.details(letter), letter.isBroken ?? false);
    case 'voided':
      return t.voided(t.details(letter), letter.isBroken ?? false);
    case 'refund_failed':
      return t.refundFailed(t.details(letter), letter.isUsable);
    default: {
      const item = { gameName: plain(letter.gameName), name: plain(letter.name) };
      if (letter.kind === 'item_trouble') return t.itemTrouble(item, accountUrl);
      return letter.kind === 'report_answered'
        ? t.reportAnswered(item, letter.orderId, accountUrl)
        : t.reportClosed(item, letter.orderId);
    }
  }
}

/** 会員のマイページの文。購入画面と同じ文は、そちらの表から使う。 */
import { reportSymptoms, SETTLED_DAYS, usageSteps, type RefusedReason } from '@game-api/contracts';
import { liveText } from '@game-api/window/language';
import { windowTexts } from '@game-api/window/screens';
import { refusals } from '@game-api/window/text';
import { refusalsEn } from '@game-api/window/text-en';

const dayIn = (locale: string) => (iso: string) =>
  new Date(iso).toLocaleDateString(locale, { dateStyle: 'medium' });
const momentIn = (locale: string) => (iso: string) =>
  new Date(iso).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });

export const ja = {
  ...windowTexts.ja,
  login: {
    ...windowTexts.ja.login,
    title: ({ name }: { name: string }) => `${name}のマイページ`,
  },
  logout: 'ログアウト',
  logoutFailed: 'ログアウトできませんでした。もう一度押してください。',
  account: {
    day: dayIn('ja-JP'),
    moment: momentIn('ja-JP'),
    gap: '　',
    usage: usageSteps.ja,
    symptoms: reportSymptoms.ja,
    title: 'マイページ',
    lead: 'すべてのゲームの購入履歴と持ち物を確認できます。',
    history: '購入履歴',
    none: 'まだ何も買っていません',
    more: 'もっと見る',
    broken: '使えないとき',
    terms: '利用規約',
    privacy: '個人情報の扱い',
    seller: '販売者について',
    stay: 'やめておく',
    logIn: 'ログインの画面へ',
    games: {
      title: '連携中のゲームと持ち物',
      none: '連携中のゲームはありません',
      since: (day: string) => `${day}に連携`,
      off: '連携を解除しています。ゲームでログインすると、また使えます',
      empty: '使える持ち物はありません',
      disconnect: '連携を解除',
      about: (name: string) => `「${name}」の連携を解除`,
      done: (name: string) => `「${name}」との連携を解除しました`,
      ask: (name: string) =>
        `「${name}」で、あなたの持ち物を使えなくなります。持ち物は消えません。ゲームでもう一度ログインすると、また使えます。`,
      submit: 'この連携を解除する',
    },
    forget: {
      about:
        'この端末には、買ったものの記録が残っています。次のリンクからゲームを開くと、記録を消せます。開かなくても、記録はあとで自動的に無効になります。',
      open: (name: string) => `「${name}」を開いて記録を消す`,
    },
    card: {
      title: '保存したカード',
      about: (brand: string, last4: string, until: string) =>
        `${brand} 末尾${last4}（期限 ${until}）`,
      until: (year: number, month: number) => `${year}年${month}月`,
      since: (day: string) => `${day}に保存`,
      unread: 'いまはカードの情報を読み込めません。削除はできます。',
      remove: 'カードを削除',
      notes: [
        'どのゲームでも使えます。初めてのブラウザでは、メールに届く確認コードを1回入力します。',
        '別のカードに替えるときは、削除してから、次に買うときに保存してください。',
      ],
      ask: '次からは、支払いのたびにカードの番号を入力します。買ったものは、そのまま使えます。',
      submit: 'このカードを削除する',
      done: 'カードを削除しました',
    },
    linked: {
      title: 'ログイン方法',
      spare: (names: string) =>
        `メールが使えなくなってもログインできるように、${names}もつないでおけます。ログアウトし、ログインの画面でそのボタンを押して、このアドレスに届く確認コードを入力してください。`,
      or: 'か',
      byCode: (email: string) => `確認コード: ${email} に届く番号でログインできます`,
      since: (name: string, moment: string) => `${name}: ${moment}に追加`,
      nth: (name: string, n: number) => `${name}（${n}つ目）`,
      whichOne:
        'どちらか分からないときは、追加したときに届いたメールの日時と比べてください。ここではこの端末の時刻で、メールに書いた日時は日本時間です。',
      button: (name: string) => `${name}を外す`,
      about: (what: string) => `「${what}」のログイン方法を外す`,
      last: (email: string) =>
        `外すと、次からは ${email} に届く確認コードでログインします。このアドレスが使えなくなると、ログインできません。`,
      others: (name: string) =>
        `外すと、${name}ではログインできなくなります。ほかの方法では、これまでどおりログインできます。`,
      cuts: 'ほかの端末とゲームでは、もう一度ログインが必要になります。持ち物は消えません。',
      google:
        '登録したアドレスがGoogleのアカウントのものなら、次にGoogleでログインしたときに、また追加されます。',
      codeNeeded: (email: string) => `外すには、${email} に届く確認コードが必要です。`,
      cannot: (name: string) =>
        `確認コードを受け取れないと外せません。そのときも、${name}では、これまでどおりログインできます。`,
      submit: 'この方法を外す',
      done: (name: string) => `${name}でのログインを外しました`,
      lineOnly:
        '自分のLINEを外したときは、LINEにも連携が残っているので、次の方法で解除してください。自分のLINEでなければ、このまま閉じてかまいません。',
      stay: 'ログアウトしても、次の方法ではまたログインできます。心当たりのないものは外してください。',
      removeLater: '外すときは、もう一度ログインし、マイページの「ログイン方法」で外してください。',
    },
    change: {
      button: 'メールアドレスを変更',
      receive:
        'いまのアドレスで受け取れないと、変更できません。使えなくなる予定があれば、その前に変更してください。',
      after:
        '変更すると、元に戻せません。ほかの端末とゲームでは、もう一度ログインが必要になり、保存したカードは削除します。持ち物は消えません。',
      developer:
        '開発者として登録しているので、管理画面にも新しいアドレスでログインします。Stripeに登録した連絡先は変わりません。振込のお知らせを新しいアドレスで受け取るには、管理画面の「販売と振込」で口座の画面を開き、連絡先も変えてください。',
      email: '新しいメールアドレス',
      both: 'いまのアドレスと新しいアドレスに、別々の確認コードを送ります。',
      current: 'いまのアドレスに届いた確認コード',
      next: '新しいアドレスに届いた確認コード',
      nextHint: '6桁の番号を入力してください。有効期限は5分です。',
      submit: 'アドレスを変更する',
      done: 'メールアドレスを変更しました',
    },
    recheck: {
      sendCode: '確認コードを送る',
      haveCode: '届いた確認コードを入力する',
      code: '確認コード',
      codeHint: (email: string) =>
        `${email} に届いた6桁の番号を入力してください。有効期限は5分です。`,
      resend: 'もう一度送る',
      resent: '新しい確認コードを送りました。前の確認コードは使えません。',
      oldGone: '。前に届いた確認コードがあっても、もう使えません',
    },
    leaving: {
      title: 'ログアウトと退会',
      everywhere: 'すべての端末でログアウト',
      askEverywhere:
        'この端末を含むすべての端末でログアウトします。ゲームでも、もう一度ログインが必要です。持ち物は消えません。',
      submitEverywhere: 'すべてログアウトする',
      leave: '退会する',
      lose: '次の持ち物がすべて使えなくなります。同じメールアドレスで登録し直しても、戻りません。',
      nothing: '使えなくなる持ち物はありません。',
      stopped:
        '購入履歴は見られなくなります。カード会社が確認中の商品も、結果にかかわらず戻りません。',
      erased: 'メールアドレスと生年月日は消します。購入の記録は誰のものか分からない形で残します。',
      mails: '「使えない」の連絡や返金の手続きが途中でも、結果をメールでお知らせできなくなります。',
      developer:
        '開発者として登録しているので、すべてのゲームの販売も止まり、管理画面に入れなくなります。先に管理画面の「販売と振込」で、まだ振り込まれていない受け取り分を確認してください。',
      byLine:
        'LINEの連携を解除するため、LINEでログインしてもらいます。ログインすると、退会が終わります。退会したことは、LINEヤフー株式会社に通知されます。',
      signInToLeave: (name: string) => `${name}でログインして退会する`,
      noLine: 'LINEを開けない',
      lineStays: 'LINEの連携は残ります。退会したあとに、外し方をご案内します。',
      refused: {
        other: (name: string) =>
          `連携している${name}ではありませんでした。退会はまだ終わっていません。`,
        recent: (name: string) =>
          `${name}は、連携してから${SETTLED_DAYS}日たっていないため、本人の確認に使えません。退会はまだ終わっていません。`,
        stopped: (name: string) =>
          `${name}でのログインを中止しました。退会はまだ終わっていません。`,
        expired: () => '時間がたったため、確認できませんでした。退会はまだ終わっていません。',
        failed: (name: string) =>
          `${name}から返事がありませんでした。退会はまだ終わっていません。少し待ってからもう一度お試しください。`,
        broken: () => 'エラーのため、退会できませんでした。時間をおいて、もう一度お試しください。',
      },
      lost: 'ほかのサービスでの確認は終わっていません。始めたときと同じブラウザで、もう一度お試しください。すでに終わっていることもあります。',
      signedOut:
        '本人かどうかを確認できませんでした。退会を始めたブラウザでログインし、もう一度お試しください。すでに退会が終わっていることもあります。',
      codeNeeded: (email: string) => `退会するには、${email} に届く確認コードが必要です。`,
      submit: 'この内容で退会する',
    },
    line: {
      stays: 'LINEの連携が残っています。',
      signIn: 'LINEでログインして連携を解除する',
      byHand:
        'LINEのアプリでも外せます。「設定」「アカウント」「連動アプリ」の順に開き、このサービスを選んで「連動を解除」を押してください。',
      done: 'LINEの連携を解除しました。',
      later: 'LINEから返事がないため、連携の解除は、あとで自動でもう一度行います。',
      in_use: 'このLINEは、いまも会員のログインに使われています。連携は解除していません。',
      stopped: 'LINEでのログインを中止しました。連携は残っています。',
      expired: '時間がたったため、連携を解除できませんでした。',
      failed: 'LINEから返事がないため、連携を解除できませんでした。',
    },
    done: {
      everywhere: 'すべての端末でログアウトしました',
      left: '退会しました。ご利用ありがとうございました。',
      leftWithLine: '退会しました。LINEの連携も解除しました。',
      already: 'すでにログアウトしているか、退会しています',
    },
    notCharged: (reason: RefusedReason) => `引き落としていません（${refusals[reason]}）`,
    states: {
      created: '支払い前',
      paid: '',
      canceled: 'キャンセル',
      refunded: '返金済み',
      disputed: 'カード会社が確認中',
    },
    reports: {
      available: '',
      checking: '自動で確認しています',
      answered: '自動で確認したところ、動いていました',
      person: '運営が確認しています',
      refunding: '返金の手続き中です。ふつうは翌日までにカード会社へ依頼します',
      refund_late: '返金の手続きに時間がかかっています。済んだらメールでお知らせします',
      closed: '確認が終わりました（結果はメールをご覧ください）',
    },
    steps: '次の順に試してください。同じ内容をメールでも送りました。',
    stillBroken:
      'それでも使えないときは、下のボタンを押してください。運営が確認し、返金するかどうかを決めます。',
    again: 'まだ使えない',
    report: {
      title: (name: string) => `「${name}」が使えないとき`,
      first:
        'まず、ゲームを開き直して「買ったものを戻す」を押し、買ったときと同じアカウントでログインしてみてください。',
      then: 'それでも使えないときは、下のボタンから連絡してください。すぐに自動で確認し、動いていなければ全額を返金します。返金した商品は使えなくなります。連絡できるのは、1つの購入につき1回です。',
      symptom: '何が起きましたか',
      comment: 'コメント（任意）',
      commentHint: '例: 開き直したら、ステージ2が閉じていた',
      send: '使えないと連絡する',
      close: '閉じる',
    },
  },
};

export const en: typeof ja = {
  ...windowTexts.en,
  login: { ...windowTexts.en.login, title: ({ name }) => `Your ${name} account` },
  logout: 'Sign out',
  logoutFailed: 'You are still signed in. Please try again.',
  account: {
    day: dayIn('en'),
    moment: momentIn('en'),
    gap: ' · ',
    usage: usageSteps.en,
    symptoms: reportSymptoms.en,
    title: 'Your account',
    lead: 'See your purchases and items across all games.',
    history: 'Purchases',
    none: 'You have not bought anything yet',
    more: 'Show more',
    broken: 'Not working?',
    terms: 'Terms of Service',
    privacy: 'Privacy Policy',
    seller: 'Seller information',
    stay: 'Cancel',
    logIn: 'Go to sign in',
    games: {
      title: 'Connected games and items',
      none: 'You are not connected to any games',
      since: (day) => `Connected on ${day}`,
      off: 'Disconnected. Sign in from the game to use it again',
      empty: 'No items you can use',
      disconnect: 'Disconnect',
      about: (name) => `Disconnect "${name}"`,
      done: (name) => `Disconnected from "${name}"`,
      ask: (name) =>
        `"${name}" will no longer see your items. You keep the items, and they come back when you sign in from the game again.`,
      submit: 'Disconnect this game',
    },
    forget: {
      about:
        'This device still holds a record of what you bought. You can erase it by opening the game from the links below. If you do not, it will stop working on its own later.',
      open: (name) => `Open "${name}" and erase the record`,
    },
    card: {
      title: 'Saved card',
      about: (brand, last4, until) => `${brand} ending in ${last4}, valid until ${until}`,
      until: (year, month) => `${String(month).padStart(2, '0')}/${year}`,
      since: (day) => `Saved on ${day}`,
      unread: 'We cannot show the card right now. You can still delete it.',
      remove: 'Delete card',
      notes: [
        'It works in every game. In a browser you use for the first time, you enter a code sent by email once.',
        'To change to another card, delete this one and save the new one the next time you buy.',
      ],
      ask: 'You will need to enter a card number each time you pay. You can keep using everything you bought.',
      submit: 'Delete this card',
      done: 'The card was deleted',
    },
    linked: {
      title: 'Sign-in methods',
      spare: (names) =>
        `So that you can still sign in if you lose your email, you can also connect ${names}. Sign out, press that button on the sign-in screen, and enter the code we send to this address.`,
      or: ' or ',
      byCode: (email) => `Code: sign in with a code sent to ${email}`,
      since: (name, moment) => `${name}: added on ${moment}`,
      nth: (name, n) => `${name} (no. ${n})`,
      whichOne:
        'To tell them apart, compare the times with the emails you got when they were added. Times here follow this device. Times in the emails are in Japan time.',
      button: (name) => `Remove ${name}`,
      about: (what) => `Remove the sign-in method "${what}"`,
      last: (email) =>
        `After you remove it, you sign in with a code sent to ${email}. If you lose access to this address, you cannot sign in.`,
      others: (name) =>
        `You will no longer be able to sign in with ${name}. Your other sign-in methods keep working.`,
      cuts: 'You will need to sign in again on other devices and in games. You keep all your items.',
      google:
        'If your address belongs to a Google account, Google is added again the next time you sign in with it.',
      codeNeeded: (email) => `To remove it, you need a code that we send to ${email}.`,
      cannot: (name) =>
        `You cannot remove it if you cannot receive the code. You can still sign in with ${name}.`,
      submit: 'Remove this method',
      done: (name) => `${name} sign-in was removed`,
      lineOnly:
        'If it was your own LINE, it is still connected on the side of LINE. Disconnect it in one of these ways. If it was not your LINE, you can just close this page.',
      stay: 'After you sign out, these methods can still sign in to your account. Remove any that you do not recognize.',
      removeLater: 'To remove one, sign in again and use "Sign-in methods" on your account page.',
    },
    change: {
      button: 'Change email address',
      receive:
        'You cannot change it if you cannot receive email at your current address. If you are going to lose that address, change it before then.',
      after:
        'This cannot be undone. You will need to sign in again on other devices and in games, and your saved card is deleted. You keep all your items.',
      developer:
        'You are registered as a developer, so you will also sign in to the console with the new address. The contact address registered with Stripe does not change. To get payout notices at the new address, open the account page under "販売と振込" (sales and payouts) in the console and change it there too.',
      email: 'New email address',
      both: 'We send separate codes to your current address and to the new one.',
      current: 'Code sent to your current address',
      next: 'Code sent to your new address',
      nextHint: 'Enter the 6 digits. They work for 5 minutes.',
      submit: 'Change my address',
      done: 'Your email address was changed',
    },
    recheck: {
      sendCode: 'Send a code',
      haveCode: 'Enter a code you have',
      code: 'Code',
      codeHint: (email) => `Enter the 6 digits sent to ${email}. They work for 5 minutes.`,
      resend: 'Send another code',
      resent: 'We sent a new code. The earlier one no longer works.',
      oldGone: '. Any code you received before no longer works',
    },
    leaving: {
      title: 'Sign out and delete account',
      everywhere: 'Sign out on all devices',
      askEverywhere:
        'This signs you out everywhere, including on this device. You will need to sign in again in games too. You keep all your items.',
      submitEverywhere: 'Sign out everywhere',
      leave: 'Delete account',
      lose: 'You will lose all of the items below. They will not come back even if you sign up again with the same email address.',
      nothing: 'You have no items to lose.',
      stopped:
        'You will no longer see your purchases. Items under review by a card company will not come back either, whatever the result.',
      erased:
        'We delete your email address and date of birth. Purchase records are kept in a form that does not show who bought them.',
      mails:
        'If a problem report or a refund is still in progress, we can no longer email you about it.',
      developer:
        'You are registered as a developer, so sales will stop in all of your games and you will not be able to open the console. First check what is still to be paid to you in the console, under "販売と振込" (sales and payouts).',
      byLine:
        'To disconnect LINE, we ask you to sign in with LINE. Your account is deleted as soon as you sign in. LY Corporation, which runs LINE, is told that you left.',
      signInToLeave: (name) => `Sign in with ${name} and delete my account`,
      noLine: 'I cannot open LINE',
      lineStays: 'LINE will stay connected. After you leave, we show you how to disconnect it.',
      refused: {
        other: (name) =>
          `That is not the ${name} account you connected. Your account has not been deleted.`,
        recent: (name) =>
          `You connected ${name} less than ${SETTLED_DAYS} days ago, so we cannot use it to check that it is you. Your account has not been deleted.`,
        stopped: (name) =>
          `You did not finish signing in with ${name}. Your account has not been deleted.`,
        expired: () =>
          'It took too long, so we could not check. Your account has not been deleted.',
        failed: (name) =>
          `${name} did not answer. Your account has not been deleted. Please wait a moment and try again.`,
        broken: () =>
          'Something went wrong and your account was not deleted. Please try again later.',
      },
      lost: 'The check with the other service did not finish. Please try again in the browser where you started. It may also be done already.',
      signedOut:
        'We could not check that it is you. Sign in with the browser where you started, and try again. Your account may also have been deleted already.',
      codeNeeded: (email) => `To delete your account, you need a code that we send to ${email}.`,
      submit: 'Delete my account',
    },
    line: {
      stays: 'LINE is still connected.',
      signIn: 'Sign in with LINE to disconnect it',
      byHand:
        'You can also do it in the LINE app. Open Settings, Account, then Authorized apps, choose this service, and remove the link.',
      done: 'LINE is disconnected.',
      later: 'LINE did not answer. We will try to disconnect it again later on our own.',
      in_use:
        'This LINE account is still used to sign in to an account, so we did not disconnect it.',
      stopped: 'You did not finish signing in with LINE. It is still connected.',
      expired: 'It took too long, so we could not disconnect LINE.',
      failed: 'LINE did not answer, so we could not disconnect it.',
    },
    done: {
      everywhere: 'You are signed out on all devices',
      left: 'Your account has been deleted. Thank you for using our service.',
      leftWithLine: 'Your account has been deleted, and LINE is disconnected.',
      already: 'You are already signed out or your account is already deleted',
    },
    notCharged: (reason) => `Not charged (${refusalsEn[reason]})`,
    states: {
      created: 'Not paid yet',
      paid: '',
      canceled: 'Canceled',
      refunded: 'Refunded',
      disputed: 'Under review by the card company',
    },
    reports: {
      available: '',
      checking: 'Checking automatically',
      answered: 'We checked automatically and it was working',
      person: 'Our team is checking',
      refunding: 'We are refunding this. We usually ask your card company by the next day',
      refund_late: 'The refund is taking longer than usual. We will email you when it is done',
      closed: 'Checked (please see the email)',
    },
    steps: 'Please try these steps in order. We also sent them by email.',
    stillBroken:
      'If it still does not work, press the button. Our team will check and decide whether to refund it.',
    again: 'Still not working',
    report: {
      title: (name) => `"${name}" is not working`,
      first:
        'First, reload the game, press "Restore purchases" and sign in with the same account you used to buy it.',
      then: 'If it still does not work, let us know. We check it automatically right away and refund the full amount if it does not work. Refunded items can no longer be used. You can report each purchase once.',
      symptom: 'What happened?',
      comment: 'Comment (optional)',
      commentHint: 'Example: Stage 2 was locked again after I reloaded',
      send: 'Report the problem',
      close: 'Close',
    },
  },
};

export const { text, use: useLanguage } = liveText({ ja, en });

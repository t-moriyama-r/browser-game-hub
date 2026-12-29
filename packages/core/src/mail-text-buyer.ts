import { usageSteps, type Lang, type RefundMethod } from '@game-api/contracts';
import type { MailLetter } from '@game-api/db';
import { composer, plain, type Sender, type Support, type Written } from './mail-parts.ts';

/** 買った人へのメール。その人の言葉で書く。 */
export type BuyerLetter = Extract<
  MailLetter,
  {
    kind:
      | ('receipt' | 'refund' | 'refund_failed')
      | ('report_answered' | 'report_closed' | 'item_trouble')
      | 'new_login';
  }
>;
type OrderLetter = Extract<BuyerLetter, { kind: 'receipt' | 'refund' | 'refund_failed' }>;
interface Text {
  subject: string;
  lines: string[];
}

/** 1つの言葉での、買った人への文のすべて。urls は、押せるリンクになる所。 */
interface BuyerTexts {
  /** origin は、番号を入れてよい画面の住所。 */
  loginCode: (code: string, minutes: number, origin: string) => Text;
  newLogin: (at: string, accountUrl: string) => Text;
  /** 注文の中身。1行に1つ。 */
  details: (letter: OrderLetter) => string[];
  receipt: (details: string[], accountUrl: string) => Text;
  refund: (details: string[], how: { isBroken: boolean; method: RefundMethod | null }) => Text;
  refundFailed: (details: string[], isUsable: boolean) => Text;
  reportAnswered: (item: Named, orderId: string, accountUrl: string) => Text;
  reportClosed: (item: Named, orderId: string) => Text;
  itemTrouble: (item: Named, accountUrl: string) => Text;
}
interface Named {
  gameName: string;
  name: string;
}

const TOKYO = { timeZone: 'Asia/Tokyo' } as const;

const ja: BuyerTexts = {
  loginCode: (code, minutes, origin) => ({
    subject: 'ログインの番号',
    lines: [
      ...['次の番号を、ログインの画面に入れてください。', '', code, ''],
      `番号を入れてよいのは、アドレスが ${origin}/ で始まる画面だけです。よく似た別のアドレスの画面には、入れないでください。`,
      `${minutes}分のあいだ使えます。番号は、誰にも教えないでください。`,
      '覚えのないときは、このメールは捨ててください。番号を入れなければ、ログインされません。',
    ],
  }),
  newLogin: (at, accountUrl) => ({
    subject: '新しい端末でログインがありました',
    lines: [
      `${new Date(at).toLocaleString('ja-JP', { ...TOKYO, dateStyle: 'medium', timeStyle: 'short' })}（日本時間）に、初めて使うブラウザでログインがありました。`,
      '',
      '自分でログインしたのなら、何もしなくて構いません。ブラウザの Cookie を消したあとのログインでも、このメールが届きます。',
      '覚えがないときは、マイページを開き、「すべての端末でログアウト」を押してください。',
      ...['', accountUrl],
    ],
  }),
  details: ({ kind, gameName, name, draws, amount, at, orderId }) => [
    ...(gameName ? [`ゲーム: ${plain(gameName)}`] : []),
    `品: ${plain(name)}${draws ? `（${draws}回）` : ''}`,
    `金額: ${amount.toLocaleString('ja-JP')}円（税込）`,
    `${kind === 'refund' ? '返金' : '購入'}の日時: ${new Date(at).toLocaleString('ja-JP', {
      ...{ ...TOKYO, dateStyle: 'medium', timeStyle: 'short' },
    })}`,
    `注文の番号: ${orderId}`,
  ],
  receipt: (details, accountUrl) => ({
    subject: '購入の控え',
    lines: [
      ...['お買い上げありがとうございます。', '', ...details, ''],
      '買ったものが見当たらないときは、ゲームの「買ったものを戻す」を押してください。',
      'それでも使えないときは、購入履歴の「使えないとき」からお知らせください。動かないと分かれば、すぐに返金します。',
      ...[accountUrl, ''],
      '覚えのない購入のときは、下の問い合わせ先へ、注文の番号を添えてお知らせください。',
    ],
  }),
  refund: (details, { isBroken, method }) => ({
    subject: '返金のお知らせ',
    lines: [
      isBroken
        ? '確かめたところ、正しく動いていなかったので、次の購入を返金しました。'
        : '次の購入を返金しました。',
      ...['', ...details, ''],
      method
        ? `カードへの返金ができなかったので、${
            { bank_transfer: '銀行振込', registered_mail: '現金書留', other: '別の方法' }[method]
          }でお返ししました。`
        : 'カードの明細に出るまで、数日かかることがあります。',
      '返金した品は使えなくなります。',
    ],
  }),
  refundFailed: (details, isUsable) => ({
    subject: '返金が届きませんでした',
    lines: [
      '次の購入の返金が、カード会社などで受け取られず、こちらへ戻ってきました。',
      ...['', ...details, ''],
      'どうするかを、こちらで確かめています。返したときは、もう一度お知らせします。',
      ...(isUsable ? ['いまは、品を前と同じように使えます。'] : []),
      'カードを替えたか、解約したときは、下の問い合わせ先へ、注文の番号を添えてお知らせください。カードの番号は書かないでください。',
    ],
  }),
  reportAnswered: ({ gameName, name }, orderId, accountUrl) => ({
    subject: '「使えない」とのお知らせへの返事',
    lines: [
      `「${gameName}」の「${name}」を自動で確かめたところ、動いていました。次の順に試してください。`,
      ...['', ...usageSteps.ja.map((step, i) => `${i + 1}. ${step}`), ''],
      'それでも使えないときは、購入履歴で「まだ使えない」を押してください。運営が確かめて、返金するかどうかを決めます。',
      ...[accountUrl, '', `注文の番号: ${orderId}`],
    ],
  }),
  reportClosed: ({ gameName, name }, orderId) => ({
    subject: '「使えない」とのお知らせについて',
    lines: [
      `「${gameName}」の「${name}」を確かめたところ、動いていました。`,
      'ゲームを開き直して「買ったものを戻す」を押し、買ったときと同じアカウントでログインしてみてください。',
      'それでも使えないときは、下の問い合わせ先へ、注文の番号を添えてお知らせください。',
      ...['', `注文の番号: ${orderId}`],
    ],
  }),
  itemTrouble: ({ gameName, name }, accountUrl) => ({
    subject: '買った品が使えないかもしれません',
    lines: [
      `「${gameName}」の「${name}」が、正しく動いていないことが分かりました。新しい販売を止め、開発者に修正を頼んでいます。`,
      '使えないときは、購入履歴から知らせてください。確かめて、動かなければ返金します。返金した品は使えなくなります。',
      '使えているときは、何もしなくて構いません。',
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
  newLogin: (at, accountUrl) => ({
    subject: 'New sign-in to your account',
    lines: [
      `Someone signed in to your account from a browser we have not seen before, on ${new Date(at).toLocaleString('en', { ...TOKYO, dateStyle: 'medium', timeStyle: 'short' })} (Japan time).`,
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
      'If it still does not work, press "Not working?" next to the purchase in your account. If we find that it does not work, we refund it right away.',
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
        : 'It may take a few days to appear on your card statement.',
      'You can no longer use the refunded item.',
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

/** ログインの番号。件名は通知やサーバーの記録に出るので、番号は本文にだけ書く。 */
export function writeLoginCode(
  { code, minutes, origin }: { code: string; minutes: number; origin: string },
  sender: Sender,
  lang: Lang = 'ja',
): Written {
  const { subject, lines } = texts[lang].loginCode(code, minutes, origin);
  return composer(sender, lang)(subject, ...lines);
}

export function writeBuyerLetter(letter: BuyerLetter, support: Support): Written {
  if (letter.kind === 'new_login') return writeNewLogin(letter.at, support);
  // 言葉を選べるようになる前に書いた手紙には、lang がない。
  const { lang = 'ja' } = letter;
  const { subject, lines } = wordsFor(letter, texts[lang], support);
  return composer(support, lang)(subject, ...lines);
}

/** 本人の言葉は覚えていない。ログインしたのがほかの人なら、その人の言葉で書いても本人に伝わらないので、両方で書く。 */
function writeNewLogin(at: string, support: Support): Written {
  const [first, second] = [ja, en].map((t) => t.newLogin(at, support.accountUrl)) as [Text, Text];
  const subject = `${first.subject} / ${second.subject}`;
  return composer(support, 'ja')(subject, ...first.lines, '', ...second.lines);
}

function wordsFor(
  letter: Exclude<BuyerLetter, { kind: 'new_login' }>,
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

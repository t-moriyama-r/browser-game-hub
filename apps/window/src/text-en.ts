import { flagReasons, type RefusedReason } from '@game-api/contracts';
import { MAILS_CROWDED } from '@game-api/contracts/language';
import { formatMoney, type WindowText } from './text.ts';

/** 購入画面の文の英語。日本語の表(text.ts)と同じ形にする。欠けた文があると、型の誤りになる。 */
export const refusalsEn: Record<RefusedReason, string> = {
  paid_after_cancel: 'The order had been canceled, so nothing was bought',
  already_owned: 'You already own this',
  paid_after_stop: 'This item is not on sale right now',
  over_limit: 'This would go over the spending limit, so you cannot buy it right now',
  card_country: 'This item is not sold yet in the country that issued your card',
  card_unknown:
    'We could not tell which country issued your card or other card details, so nothing was bought. Please try another card',
  card_limit:
    'This would go over the monthly limit for this card, so nothing was bought. You can buy it next month, or use another card',
  card_stopped: 'This card cannot be used here. Please use another card or contact support',
  card_later: 'Card purchases are paused right now. Please try again later',
  saved_card:
    'Your saved card could not be used for this payment. Buy it again to pay with another card',
  sales_full:
    'New purchases are paused right now. You were not charged. Anything you bought before still works',
  expired: 'The card check took too long and ran out of time. Please buy it again',
  unusable: 'We checked and it did not work, so you are not charged',
  warned: 'Canceled because of a warning from the card company',
  left: 'Canceled because the account was deleted',
  by_operator: 'Canceled by our team',
};

const draws = (count: number) => `${count} ${count === 1 ? 'draw' : 'draws'}`;

export const en: WindowText = {
  /** 「¥」は人民元とも読めるので、「JPY 300」のように書く。 */
  money: (amount, currency) => formatMoney('en', amount, currency, 'code'),
  time: (iso) => new Date(iso).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' }),
  separator: ', ',
  failed: 'Something went wrong. Please try again',
  offline: 'Could not connect. Check your connection and try again',
  invalid: {
    missing: (label) => `Please fill in "${label}"`,
    unchecked: (label) => `Please check "${label}"`,
    email: () => 'That does not look like an email address',
    url: () => 'Enter an address that starts with https://',
    range: (label, min, max) =>
      max === ''
        ? `"${label}" must be ${min} or more`
        : `"${label}" must be between ${min} and ${max}`,
    other: (label) => `"${label}" is not in the right format`,
  },
  crowd: {
    waiting: {
      crowded: 'It is very busy right now. Please wait here. This will go on by itself. ',
      waking: 'Getting ready. Please wait here. This will go on by itself within about a minute. ',
    },
    stop: 'Stop waiting',
    title: 'It is very busy right now',
    lead: 'Please wait a little and try again. You have not bought anything on this screen.',
    again: 'Try again',
  },
  test: {
    label: 'Test',
    detail: ' No money will be charged',
    locked:
      'Paid files cannot be opened with a test purchase. Only the developer of this game can open them in a test',
  },
  leave: 'Cancel',
  next: 'Continue',
  backToGame: 'Back to the game',
  refused: 'You cannot buy anything here',

  notForSale: {
    owner: 'If you made this game, sign in to try a test purchase.',
    signIn: 'Sign in as the maker',
  },

  login: {
    title: ({ name }) => `Play ${name}`,
    lead: 'Sign in or create an account',
    email: 'Email address',
    or: 'or',
    signInWith: (name) => (name === 'LINE' ? 'Log in with LINE' : `Sign in with ${name}`),
    blocked: (name) =>
      `The ${name} window could not be opened. Allow pop-ups in your browser settings, or continue with your email address`,
    link: {
      title: 'Confirm your email address',
      lead: (name) => `This is your first time using ${name} here, so we will send you a code`,
      submit: 'Send the code',
      notes: (name) => [
        `Next time, ${name} is all you need.`,
        'If you already have an account, it is connected to that account.',
        `The only thing we receive from ${name} is your user number.`,
      ],
      other: 'Sign in another way',
    },
    newcomer: 'If you are new, an account is created for you.',
    agree: (terms, privacy) => ['By continuing, you agree to the ', terms, ' and ', privacy, '.'],
    terms: 'Terms of Service',
    privacy: 'Privacy Policy',
    codeTitle: 'Enter the code we sent',
    codeSent: (email) => `Sent to ${email}`,
    code: '6-digit code',
    submit: 'Sign in',
    expires: 'The code stops working after 5 minutes.',
    notArrived: 'Did not get it? ',
    resend: 'Send again',
    fixEmail: 'Change email address',
    signedIn: (email) => `Signed in as ${email}.`,
    switch: 'Use another account',
    errors: {
      INVALID_OTP: 'That code is not right. Please check the email again',
      OTP_EXPIRED: 'The code has expired. Please send a new one',
      TOO_MANY_ATTEMPTS: 'The code was wrong 3 times, so it no longer works. Please send a new one',
      INVALID_EMAIL: 'That does not look like an email address',
      CODE_NOT_SENT:
        'The code could not be sent. Check the email address, wait a moment and try again',
      TOO_MANY_CODES: 'Too many codes were sent. Please wait a while and try again',
      ACCOUNT_NOT_USABLE: 'This account cannot be used',
      LINK_EXPIRED: 'Time has run out. Press “Sign in another way” and start again',
      ALREADY_LINKED:
        'It is connected to another account. Enter the email address you registered with before',
      TOO_MANY_LINKS:
        'You have connected sign-in methods too many times today. Please sign in another way, or try again tomorrow',
      MAILS_CROWDED: MAILS_CROWDED.en,
    },
    oldCodeGone: '. The earlier code no longer works either',
  },

  savedCard: {
    wait: 'You can press the button in one second',
    other: 'Pay with another card',
    pay: 'Pay with my saved card',
    number: 'Pay by entering a card number',
    spent:
      'You have used your saved card as many times as you can today. Please enter your card number.',
    submit: 'Use this card',
    back: 'Enter a card number instead',
  },
  birthDate: {
    title: 'Enter your date of birth',
    lead: 'We ask only once, the first time you buy',
    label: 'Date of birth',
    note: 'You must be 18 or older to buy. Once saved, you cannot change your date of birth yourself. It is not shared with the game.',
    spareOr: ' or ',
    spare: (names) =>
      `So that you can still sign in if you lose your email, you can also connect ${names}. See your account page for how to do it.`,
  },

  restore: {
    title: 'Restore purchases',
    found: ({ name }, kinds) =>
      `You have ${kinds} ${kinds === 1 ? 'item' : 'different items'} bought in ${name}`,
    none: ({ name }) => `You have not bought anything in ${name} yet`,
    given: 'Shared with the game',
    number: 'An ID used only for this game',
    numberDetail: 'It is different in every game and does not show who you are',
    bought: ({ name }) => `Items bought in ${name}`,
    kept: 'Not shared',
    keptItems: ['Email address, date of birth and card', 'Items bought in other games'],
    submit: 'Restore',
  },

  purchase: {
    cancel: 'Cancel',
    buy: (price) => `Buy for ${price}`,
    draw: (count, price) => `${draws(count)} for ${price}`,
    draws: 'Number of draws',
    times: draws,
    odds: 'Chances for each draw',
    payment:
      'Tax included. You pay by card. We check that what you bought works, and usually charge you within 24 hours. If we find it does not work, you are not charged.',
    gacha: (service) => ` ${service} runs the draw. You can use what you get right away.`,
    unlock:
      ' You can use it right away and keep it. Sign in on another device to get it back there.',
    seller: 'Refunds and seller information',
    given:
      'When you buy, the game receives only an ID used for this game and the items you bought here.',
    waiting: 'Checking your payment',
    late: 'Your payment is taking longer than usual to confirm. Reopen the game later and your purchase will be there. Please do not buy it again',
    noPrice: (id) => `${id} has no price you can pay right now`,
    unsupported: 'This way of paying is not available yet',
    cardFailed: 'The card form could not be loaded',
  },

  notCharged: (reason) =>
    `${refusalsEn[reason]}. You have not been charged. The amount may appear on your card for a while, but it will go away`,

  flag: {
    open: 'Report this game or item',
    title: 'Report',
    lead: ({ name }) => `What is wrong with "${name}"?`,
    reasons: flagReasons.en,
    comment: 'Details (up to 200 characters)',
    choose: 'Please choose what applies',
    explain: 'If you chose "Something else", please describe it',
    note: 'Our team reads this. We do not tell the maker who reported it. Please do not include names or contact details.',
    submit: 'Send',
    back: 'Back',
    done: 'Sent',
    thanks: 'Our team will look into it. You will not get a reply.',
  },

  undelivered: {
    title: 'An earlier purchase has not reached the game yet',
    lead: 'It is already paid. You can get it with the button below without paying again.',
    line: (at, name, count, price) =>
      `${at} ${name}${count === null ? '' : ` (${draws(count)})`} ${price}`,
    receive: 'Get it in the game',
    again: 'Get it and buy more',
    pendingTitle: 'We are still checking your earlier payment',
    pending:
      'You have already entered your card. If you pay again here, you may be charged twice. Reopen the game after a while and your purchase will be there.',
    payAnyway: 'Pay again anyway',
  },

  result: {
    gacha: (count) => `Results of ${draws(count)}`,
    unlock: ({ name }) => `You can now use "${name}"`,
    saved: 'It is saved to your items. It stays there after you close this window.',
    again: 'Draw again',
  },
};

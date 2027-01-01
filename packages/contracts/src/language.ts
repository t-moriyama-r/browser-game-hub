/** 会員に見せる言葉。足すときは、ここに足すと、訳していない文が型の誤りになる。 */
export const LANGS = ['ja', 'en'] as const;
export type Lang = (typeof LANGS)[number];

/** 1つの文を、すべての言葉で書いたもの。 */
export type Words = Readonly<Record<Lang, string>>;

/** 混みすぎて断ったとき。サーバーも、サーバーに届かなかったときの画面も、同じ文を出す。 */
export const BUSY: Words = {
  ja: '混み合っています。少し待ってから、もう一度お試しください',
  en: 'It is very busy right now. Please wait a little and try again',
};
/** 確認コードのメールを、サービス全体で送りすぎないように止めている間の答え。だれが頼んでも同じ文にする。 */
export const MAILS_CROWDED: Words = {
  ja: 'いまメールが混み合っていて、確認コードを送れません。GoogleやLINEなどでログインするか、時間をおいてください',
  en: 'Our email is very busy, so we cannot send a code right now. Please sign in with Google, LINE or another service, or try again later',
};
/** しばらくだれも使わず、眠っていたサーバーを起こしている間の答え。 */
export const WAKING: Words = {
  ja: '準備しています。1分ほど待ってから、もう一度お試しください',
  en: 'Getting ready. Please wait about a minute and try again',
};

/** 選んだ言葉を覚えておく Cookie の名前。 */
export const LANG_COOKIE = 'lang';

export const isLang = (value: unknown): value is Lang => LANGS.some((lang) => lang === value);

export const wordsIn = (words: string | Words, lang: Lang): string =>
  typeof words === 'string' ? words : words[lang];

/**
 * ブラウザが送る Accept-Language から決める。どちらもなければ英語、何も送られなければ日本語にする。
 * 「ja;q=0.5, en」のように、並びと重みが違うこともある。
 */
export function languageOf(accept: string | null | undefined): Lang {
  const wanted = (accept ?? '')
    .split(',')
    .map((part) => {
      const [tag = '', ...params] = part.trim().toLowerCase().split(';');
      const weight = params.map((param) => /^\s*q=([\d.]+)$/.exec(param)?.[1]).find(Boolean);
      return { lang: tag.split('-')[0], weight: weight === undefined ? 1 : Number(weight) };
    })
    .filter(({ lang, weight }) => lang !== '' && lang !== '*' && weight > 0)
    .sort((a, b) => b.weight - a.weight);
  if (wanted.length === 0) return 'ja';
  return wanted.map(({ lang }) => lang).find(isLang) ?? 'en';
}

/** ページの言葉。画面で選んだものがあれば、それを使う。 */
export function pageLanguage(headers: Headers): Lang {
  const chosen = new RegExp(`(?:^|;\\s*)${LANG_COOKIE}=(\\w+)`).exec(headers.get('cookie') ?? '');
  return isLang(chosen?.[1]) ? chosen[1] : languageOf(headers.get('accept-language'));
}

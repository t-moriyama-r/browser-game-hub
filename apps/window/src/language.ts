import { isLang, LANG_COOKIE, LANGS, type Lang, type Words } from '@game-api/contracts/language';
import { screenLanguage } from '@game-api/sdk/host';
import { el } from './dom.ts';

/** それぞれの言葉での、自分の名前。 */
const NAMES: Record<Lang, string> = { ja: '日本語', en: 'English' };

/**
 * 言葉を替えられる文の表。use を呼ぶと、同じ表の中身だけを入れ替える。
 * 画面は同じ表を持ち続けるので、画面を作り直すだけで言葉が替わる。
 */
export function liveText<T extends object>(tables: Record<Lang, T>, lang: Lang = screenLanguage()) {
  const text = copyInto({}, tables[lang]) as T;
  return { text, use: (next: Lang) => void copyInto(text, tables[next]) };
}

function copyInto(target: object, source: object): object {
  for (const [key, value] of Object.entries(source) as [string, unknown][]) {
    const current = (target as Record<string, unknown>)[key];
    const isTable = typeof value === 'object' && value !== null && !Array.isArray(value);
    Object.assign(target, { [key]: isTable ? copyInto(current ?? {}, value) : value });
  }
  return target;
}

/** サービスの名前を、いまの言葉で。 */
export const nameOf = (serviceName: Words): string => serviceName[screenLanguage()];

/** 選んだ言葉を、このサービスのどのページでも使うように覚えておく。 */
function remember(lang: Lang): void {
  const secure = window.location.protocol === 'https:' ? '; secure' : '';
  document.cookie = `${LANG_COOKIE}=${lang}; path=/; max-age=31536000; samesite=lax${secure}`;
  document.documentElement.lang = lang;
}

/** 言葉を選ぶ欄。change は、選んだ言葉で画面を作り直す。 */
export function languagePicker(change: (lang: Lang) => void): HTMLSelectElement {
  const picker = el(
    'select',
    { className: 'language', aria: { label: 'Language / 言葉' } },
    ...LANGS.map((lang) =>
      el('option', {
        value: lang,
        lang,
        textContent: NAMES[lang],
        selected: lang === screenLanguage(),
      }),
    ),
  );
  picker.onchange = () => {
    if (!isLang(picker.value)) return;
    remember(picker.value);
    change(picker.value);
  };
  return picker;
}

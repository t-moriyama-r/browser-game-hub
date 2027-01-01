import { parse } from 'tldts';
import type { NameProblem, Words } from '@game-api/contracts';
import { ServiceError } from './errors.ts';

/** どのサイトにも使われないと決まっている、アドレスの終わり。 */
const RESERVED = new Set(['example', 'test', 'localhost', 'invalid', 'local', 'onion']);

/** 比べるための形。全角の英数字と記号を、半角の小文字にそろえる。 */
const plain = (text: string): string =>
  text
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}\p{DI}]/gu, '')
    .toLowerCase()
    .replace(/(?<=[a-z0-9])。(?=[a-z0-9])/gu, '.');

/** はっきりとアドレスだと分かる書き方。 */
const isPlainAddress = (text: string): boolean =>
  /:\/\/|(?<![a-z0-9])www\.[\p{L}\p{N}]/u.test(text);

const PART = '(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)';
const NUMBERS = new RegExp(`(?<![a-z0-9.])(?:${PART}\\.){3}${PART}(?![a-z0-9]|\\.\\d)`, 'u');

/** 本当にあるドメインの終わりか。前に付く文字は、この判定に関わらない。 */
const isEnding = (end: string): boolean => RESERVED.has(end) || parse(`x.${end}`).isIcann === true;

/** 点の後ろに、本当にあるドメインの終わりが続くか。 */
const hasDomain = (text: string): boolean =>
  [...text.matchAll(/(?<=[^\s.]\.)[\p{L}\p{M}\p{N}-]+/gu)].some(([last]) => {
    // 日本語が続くと最後の語にくっつくので、英字の所だけでも見る。
    const ascii = /^(?:xn--[a-z0-9-]+|[a-z]{2,})(?!-*[a-z0-9])/u.exec(last)?.[0];
    return isEnding(last) || (ascii !== undefined && isEnding(ascii));
  });

const isAddress = (text: string): boolean =>
  isPlainAddress(text) || NUMBERS.test(text) || hasDomain(text);

/** 名前が、サイトのアドレスの形をしていれば、その名前と直し方を返す。 */
export function problemOf(name: string): NameProblem | null {
  if (!isAddress(plain(name))) return null;
  // 点を「・」に替えるのは、アドレスの形をした語だけ。
  const suggestion = name
    .split(/(\s+)/u)
    .map((word) =>
      isAddress(plain(word)) ? word.replace(/(?<=\S)[.．․﹒。｡](?=\S)/gu, '・') : word,
    )
    .join('');
  return { name, suggestion: isAddress(plain(suggestion)) ? null : suggestion };
}

const sayProblem = ({ name, suggestion }: NameProblem): Words =>
  suggestion === null
    ? {
        ja: `名前にURLは入れられません（${name}）`,
        en: `A name cannot contain a web address (${name})`,
      }
    : {
        ja: `「${name}」は、サイトのアドレスと同じ形なので使えません。「${suggestion}」なら使えます`,
        en: `"${name}" looks like a web address. You can use "${suggestion}" instead`,
      };

/** 1度に書く、使えない名前の数。 */
const MAX_SAID = 3;

/** アドレスの形をした名前を断る。名前は、買う人の画面と、AI に渡す説明に載る。 */
export function requireNames(names: string[]): void {
  const problems = [...new Set(names)].flatMap((name) => problemOf(name) ?? []);
  if (problems.length === 0) return;
  const said = problems.slice(0, MAX_SAID).map(sayProblem);
  const more = problems.length - said.length;
  if (more > 0) {
    said.push({
      ja: `ほかにも${more}件の名前が使えません`,
      en: `${more} more names cannot be used`,
    });
  }
  throw new ServiceError(
    'invalid_request',
    { ja: said.map(({ ja }) => ja).join('。'), en: said.map(({ en }) => en).join('. ') },
    problems,
  );
}

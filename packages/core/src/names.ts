import { parse } from 'tldts';
import type { NameProblem } from '@game-api/contracts';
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
  /:\/\/|(?<![a-z0-9])www\.[\p{L}\p{N}]/u.test(text) ||
  /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/u.test(text);

/** 点でつないだ語の中に、本当にあるドメインの形があるか。後ろに別の語が続いても見つける。 */
const hasDomain = (text: string): boolean =>
  [...text.matchAll(/[\p{L}\p{M}\p{N}-]+(?:\.[\p{L}\p{M}\p{N}-]+)+/gu)].some(([words]) => {
    const parts = words.split('.');
    return parts.slice(1).some((last, index) => {
      const head = parts.slice(0, index + 1).join('.');
      // 日本語が続くと最後の語にくっつくので、英字の所だけでも見る。
      const ascii = /^(?:xn--[a-z0-9-]+|[a-z]{2,})/u.exec(last)?.[0] ?? last;
      return [last, ascii].some((end) => RESERVED.has(end) || parse(`${head}.${end}`).isIcann);
    });
  });

/** 名前が、サイトのアドレスの形をしていれば、その名前と直し方を返す。 */
export function problemOf(name: string): NameProblem | null {
  const text = plain(name);
  if (isPlainAddress(text)) return { name, suggestion: null };
  if (!hasDomain(text)) return null;
  const suggestion = name.replace(/(?<=\S)[.．․。｡](?=\S)/gu, '・');
  return { name, suggestion: hasDomain(plain(suggestion)) ? null : suggestion };
}

/** アドレスの形をした名前を断る。名前は、買う人の画面と、AI に渡す説明に載る。 */
export function requireNames(names: string[]): void {
  const problems = [...new Set(names)].flatMap((name) => problemOf(name) ?? []);
  const [first] = problems;
  if (!first) return;
  const { name, suggestion } = first;
  throw new ServiceError(
    'invalid_request',
    suggestion === null
      ? {
          ja: `名前にURLは入れられません（${name}）`,
          en: `A name cannot contain a web address (${name})`,
        }
      : {
          ja: `「${name}」は、サイトのアドレスと同じ形なので使えません。「${suggestion}」なら使えます`,
          en: `"${name}" looks like a web address. You can use "${suggestion}" instead`,
        },
    problems,
  );
}

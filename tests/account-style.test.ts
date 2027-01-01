/** マイページの見た目の決まりが、ログインのボタンの決まりとぶつからないか。 */
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const read = (path: string) =>
  readFileSync(new URL(`../apps/console/src/${path}`, import.meta.url), 'utf8');

test('TC-244-01: 購入履歴の行に、LINE のログインのボタンの色が付かない', () => {
  const css = read('style.css');
  const row = /\.history \.([\w-]+) \{\n\s+display: grid/.exec(css)?.[1] ?? '';
  expect(read('account.ts')).toContain(`{ className: '${row}' }`);
  // 同じ名前の決まりが、ほかの部品のためにあると、行にも効いてしまう。
  expect(css).not.toMatch(new RegExp(`^\\.${row}[ ,:{]`, 'm'));
});

/** 仕様とテストの対応表(docs/spec-tests.md)が、いまのテストと合っているかを確かめる。 */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const path = (relative: string) => fileURLToPath(new URL(`../${relative}`, import.meta.url));

/** テストの名前の先頭にある番号。 */
const numbersIn = (code: string) =>
  [...code.matchAll(/['"`](TC-[A-Z0-9]+-\d+):/g)].map(([, id = '']) => id);
const repeated = (ids: string[]) => [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];

/** 表の中身の行。見出しと区切りの行は除く。 */
const rowsIn = (text: string) =>
  text
    .split('\n')
    .filter((line) => /^\|.*\|$/.test(line) && !/^\|[\s|:-]+$/.test(line))
    .map((line) => line.split('|').map((cell) => cell.trim()))
    .filter((cells) => cells.length === 5 && cells[1] !== '仕様')
    .map(([, spec = '', tests = '', state = '']) => ({ spec, tests, state }));

const numbers = readdirSync(path('tests'), { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.ts'))
  .flatMap((name) => numbersIn(readFileSync(path(`tests/${name}`), 'utf8')));
const rows = rowsIn(readFileSync(path('docs/spec-tests.md'), 'utf8'));

describe('仕様とテストの対応表', () => {
  test('TC-43-03: 同じ番号のテストが2つない', () => {
    expect(numbers.length).toBeGreaterThan(400);
    expect(repeated(numbers)).toEqual([]);
    const twice = ['1', '2', '1'].map((n) => `test('TC-0-${n}: 名前', run)`).join('\n');
    expect(repeated(numbersIn(twice))).toEqual(['TC-0-1']);
  });

  test('TC-43-04: 表に書いた番号のテストが、すべて実際にある', () => {
    const listed = rows.flatMap(({ tests }) => tests.match(/TC-[A-Z0-9]+-\d+/g) ?? []);
    expect(listed.length).toBeGreaterThan(200);
    expect(listed.filter((id) => !numbers.includes(id))).toEqual([]);
  });

  test('TC-43-05: どの行にも決めた状態があり、確かめたと書いた行にはテストの番号がある', () => {
    expect(rows.length).toBeGreaterThan(90);
    const wrong = rows.filter(({ tests, state }) => {
      if (state === '確かめている') return !tests.includes('TC-') || tests.includes('(');
      if (state === '一部だけ') return !/TC-.*\(.+\)/.test(tests);
      return (
        tests !== 'なし' || !/^(これから( \(#\d+\))?|テストがない\(コードはある\))$/.test(state)
      );
    });
    expect(wrong).toEqual([]);
  });
});

/** 仕様とテストの対応表(docs/spec-tests.md)が、いまのテストと合っているかを確かめる。 */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const path = (relative: string) => fileURLToPath(new URL(`../${relative}`, import.meta.url));

/** 動くテストの名前の先頭にある番号。止めたテスト(skip、todo)と、説明の中のものは数えない。 */
const numbersIn = (code: string) =>
  [
    ...code
      .replace(/^\s*\/\/.*$/gm, '')
      .matchAll(/(?:\b(?:test|it)|^\s*\]\)|\))\(\s*['"`](TC-[A-Z0-9]+-\d+)\b/gm),
  ].map(([, id = '']) => id);
const repeated = (ids: string[]) => [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];

const IDS = /^TC-[A-Z0-9]+-\d+(, TC-[A-Z0-9]+-\d+)*/;
const LATER = /^(これから( \(#\d+\))?|テストがない\(コードはある\))$/;

/** 仕様の表の、決めた形に合わない行と、書いてある番号。 */
function read(text: string) {
  // 状態の意味を書いた初めの表のほかは、途中に空の行があっても、`|` の行をすべて見る。
  const rows = text
    .slice(text.indexOf('| 仕様'))
    .split('\n')
    .filter((line) => line.startsWith('|') && !/^\| (仕様 |-+ \|)/.test(line));
  const wrong = rows.filter((row) => {
    const [, spec = '', tests = '', state = '', ...rest] = row.split('|').map((c) => c.trim());
    if (rest.length !== 1 || spec === '') return true;
    const note = tests.replace(IDS, '');
    if (state === '確かめている') return !IDS.test(tests) || note !== '';
    if (state === '一部だけ') return !IDS.test(tests) || !/^ \([^()]+\)$/.test(note);
    return tests !== 'なし' || !LATER.test(state);
  });
  return { rows, wrong, listed: rows.flatMap((row) => row.match(/TC-[A-Z0-9]+-\d+/g) ?? []) };
}

const numbers = readdirSync(path('tests'), { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.ts'))
  .flatMap((name) => numbersIn(readFileSync(path(`tests/${name}`), 'utf8')));
const table = read(readFileSync(path('docs/spec-tests.md'), 'utf8'));

describe('仕様とテストの対応表', () => {
  test('TC-43-03: 同じ番号のテストが2つない', () => {
    expect(numbers.length).toBeGreaterThan(400);
    expect(repeated(numbers)).toEqual([]);
  });

  test('TC-43-04: 表に書いた番号のテストが、すべて実際にある', () => {
    expect(table.listed.length).toBeGreaterThan(200);
    expect(table.listed.filter((id) => !numbers.includes(id))).toEqual([]);
  });

  test('TC-43-05: どの行も、決めた形で書いてある', () => {
    expect(table.rows.length).toBeGreaterThan(100);
    expect(table.wrong).toEqual([]);
  });

  test.each([
    ['列が多い', '| 文 | TC-A-01 | 余り | 確かめている |'],
    ['仕様がない', '|  | TC-A-01 | 確かめている |'],
    ['番号がない', '| 文 | なし | 確かめている |'],
    ['番号が途中まで', '| 文 | TC-A-XX | 確かめている |'],
    ['番号を範囲で書く', '| 文 | TC-A-01〜09 | 確かめている |'],
    ['但し書きがあるのに、確かめたと書く', '| 文 | TC-A-01 (半分まで) | 確かめている |'],
    ['一部だけなのに、但し書きがない', '| 文 | TC-A-01 | 一部だけ |'],
    ['知らない状態', '| 文 | なし | たぶん |'],
  ])('TC-43-09: 表の書き方がおかしいと見つかる(%s)', (_, row) => {
    const good = '| 文 | TC-A-01, TC-A-02 | 確かめている |';
    expect(read(`| 仕様 | 番号 | 状態 |\n| --- | --- | --- |\n${good}\n${row}`).wrong).toEqual([
      row,
    ]);
  });

  test('TC-43-10: 止めたテストと、説明の中の番号は、あるとは数えない', () => {
    const code = [
      "test('TC-B-01: 動く', run);",
      "it('TC-B-02: 動く', run);",
      "test.each([1])('TC-B-03: 動く', run);",
      '])("TC-B-04: 動く", run);',
      "test.skip('TC-B-05: 止めた', run);",
      "test.todo('TC-B-06: まだ');",
      "// test('TC-B-07: 消した', run);",
    ].join('\n');
    expect(numbersIn(code)).toEqual(['TC-B-01', 'TC-B-02', 'TC-B-03', 'TC-B-04']);
  });
});

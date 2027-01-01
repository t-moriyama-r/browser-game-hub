/** 本物のブラウザのテストで、動かなかった分を合格にしない。 */
import { describe, expect, test } from 'vitest';
import { whyNotAll } from './support/all-ran.ts';

/** それぞれの結果のテストが1本ずつ入ったファイル。 */
const fileOf = (...states: string[]) =>
  ({
    children: {
      allTests: () =>
        states.map((state, i) => ({ name: `${i + 1}本目`, result: () => ({ state }) })),
    },
  }) as unknown as Parameters<typeof whyNotAll>[0][number];

describe('全部のテストが動いたか', () => {
  test('TC-225-01: 全部が最後まで動けばよい。落ちたかどうかは、ここでは見ない', () => {
    expect(whyNotAll([fileOf('passed'), fileOf('passed', 'failed')], 'passed')).toBeNull();
  });

  test.each([
    ['飛ばした', [fileOf('passed', 'skipped')], 'passed', '2本目'],
    ['終わっていない', [fileOf('pending')], 'passed', '1本目'],
    ['1本もない', [fileOf()], 'passed', '1本も'],
    ['ファイルがない', [], 'passed', '1本も'],
    ['途中で止まった', [fileOf('passed')], 'interrupted', '途中で'],
  ])('TC-225-02: 動かなかった分があれば、わけを返す: %s', (_, files, reason, why) => {
    expect(whyNotAll(files, reason)).toContain(why);
  });
});

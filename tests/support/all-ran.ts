import type { Reporter, TestModule } from 'vitest/node';

/** 全部のテストが最後まで動いていれば null。そうでなければ、そのわけ。落ちたテストは、もともと失敗になる。 */
export function whyNotAll(
  modules: readonly Pick<TestModule, 'children'>[],
  reason: string,
): string | null {
  const all = modules.flatMap(({ children }) => [...children.allTests()]);
  if (reason === 'interrupted') return 'テストが途中で止まりました';
  if (all.length === 0) return 'テストが1本も動きませんでした';
  const left = all.filter((one) => !['passed', 'failed'].includes(one.result().state));
  if (left.length === 0) return null;
  return `動かなかったテストがあります: ${left.map(({ name }) => name).join('、')}`;
}

/** 飛ばしたテストがあっても合格になるのを防ぐ。CI だけで使う。 */
export class AllRan implements Reporter {
  onTestRunEnd(modules: readonly TestModule[], _: unknown, reason: string): void {
    const why = whyNotAll(modules, reason);
    if (why === null) return;
    console.error(why);
    process.exitCode = 1;
  }
}

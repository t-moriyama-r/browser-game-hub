import { defineConfig } from 'vitest/config';
import { AllRan } from './tests/support/all-ran.ts';

/** 本物のブラウザで、練習用の環境を操作する。ブラウザは E2E_BROWSER で選ぶ。 */
export default defineConfig({
  test: {
    include: [
      'tests/e2e/**/*.e2e.ts',
      // 品を確かめるのに使うのは Chromium だけ。
      ...((process.env.E2E_BROWSER ?? 'chromium') === 'chromium'
        ? ['tests/chromium/*.e2e.ts']
        : []),
    ],
    // 練習用の環境は1つだけ立てる。
    fileParallelism: false,
    // 1本だけ選んで動かすこともあるので、手元では見ない。
    reporters: process.env.CI ? ['default', 'github-actions', new AllRan()] : ['default'],
    testTimeout: 60_000,
    hookTimeout: 90_000,
    // 画面の外で確かめるときも、画面の操作(purchase.e2e.ts の STEP_MS)と同じだけ待つ。省くと1秒で落ちる。
    expect: { poll: { timeout: 15_000 } },
  },
});

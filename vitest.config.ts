import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/support/global-setup.ts'],
    // GitHub の機械は手元より遅く、注文を何十件も作るテストが、既定の5秒に収まらない。
    testTimeout: 20_000,
  },
});

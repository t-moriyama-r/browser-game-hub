import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/node_modules', '**/dist', 'tests/fixtures'] },
  js.configs.recommended,
  {
    // ブラウザで動く、開発用の画面。
    files: ['scripts/dev-screen.js'],
    languageOptions: { globals: { window: 'readonly', document: 'readonly', fetch: 'readonly' } },
  },
  {
    // 見本のゲーム。hub は、読み込んだ SDK が作る。
    files: ['examples/goldfish/*.js'],
    languageOptions: {
      globals: {
        ...{ document: 'readonly', location: 'readonly', localStorage: 'readonly' },
        ...{ addEventListener: 'readonly', console: 'readonly', hub: 'readonly' },
      },
    },
  },
  {
    files: ['**/*.ts'],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.json', './tsconfig.browser.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/switch-exhaustiveness-check': [
        'error',
        { considerDefaultExhaustiveForUnions: true },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
);

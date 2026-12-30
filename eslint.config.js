import js from '@eslint/js';
import tseslint from 'typescript-eslint';

/** 受入条件(docs/acceptance.md)の「危ない書き方」。 */
const DANGEROUS = [
  {
    selector: 'AssignmentExpression[left.property.name=/^(innerHTML|outerHTML|srcdoc)$/]',
    message: 'HTML として入れず、textContent を使ってください',
  },
  {
    selector: 'Property[key.name=/^(innerHTML|outerHTML|srcdoc|dangerouslySetInnerHTML)$/]',
    message: 'HTML として入れず、textContent を使ってください',
  },
  {
    selector:
      'CallExpression[callee.property.name=/^(insertAdjacentHTML|setHTMLUnsafe|parseHTMLUnsafe|createContextualFragment)$/]',
    message: 'HTML として入れず、要素を作ってください',
  },
  {
    selector: 'CallExpression[callee.object.name="document"][callee.property.name=/^write(ln)?$/]',
    message: 'HTML として書き出さず、要素を作ってください',
  },
  {
    selector: 'CallExpression[callee.object.name="sql"][callee.property.name="raw"]',
    message: 'SQL に文字をそのまま入れず、sql`` の差し込みを使ってください',
  },
  {
    // 差し込みのある文字列と、+ でつないだ文字列。sql`` は別の形なので当たらない。
    selector:
      'CallExpression[callee.property.name=/^(query|execute)$/] > :matches(TemplateLiteral[expressions.length>0], BinaryExpression[operator="+"]):first-child',
    message: 'SQL に文字をそのまま入れず、sql`` の差し込みを使ってください',
  },
  {
    selector:
      'Property:matches([key.name="rejectUnauthorized"], [key.value="rejectUnauthorized"])[value.value=false]',
    message: '証明書は必ず確かめてください',
  },
  {
    selector: 'AssignmentExpression[left.property.name="rejectUnauthorized"][right.value=false]',
    message: '証明書は必ず確かめてください',
  },
  {
    selector:
      ':matches(Identifier[name="NODE_TLS_REJECT_UNAUTHORIZED"], Literal[value="NODE_TLS_REJECT_UNAUTHORIZED"])',
    message: '証明書は必ず確かめてください',
  },
  {
    selector:
      'CallExpression[callee.property.name="setAttribute"][arguments.0.value=/^(srcdoc|on\\w+)$/]',
    message: 'HTML やプログラムとして入れないでください',
  },
  {
    // まとめて読み込むと、下の exec の決まりが届かない。
    selector:
      'ImportDeclaration[source.value=/^(node:)?child_process$/] > :matches(ImportNamespaceSpecifier, ImportDefaultSpecifier, ImportSpecifier[imported.name="default"])',
    message: 'execFile か spawn を、名前で読み込んでください',
  },
  {
    selector:
      ':matches(ImportExpression[source.value=/^(node:)?child_process$/], CallExpression[callee.name="require"][arguments.0.value=/^(node:)?child_process$/])',
    message: 'execFile か spawn を、名前で読み込んでください',
  },
  {
    selector: 'ImportSpecifier[imported.name=/^exec(Sync)?$/]',
    message: 'シェルを通さず、execFile か spawn を使ってください',
  },
  {
    selector:
      'Property:matches([key.name="shell"], [key.value="shell"]):matches([value.value=true], [value.value=/./])',
    message: 'シェルを通さないでください',
  },
];

export default tseslint.config(
  { ignores: ['**/node_modules', '**/dist', '**/cdk.out', 'tests/fixtures'] },
  js.configs.recommended,
  {
    rules: {
      ...{ 'no-eval': 'error', 'no-implied-eval': 'error', 'no-new-func': 'error' },
      'no-restricted-syntax': ['error', ...DANGEROUS],
    },
  },
  {
    // ゲームのページを、閉じ込めた場所で動かす所。
    files: ['packages/checks/src/practice-worker.ts', 'tests/inspect.test.ts'],
    rules: { 'no-eval': 'off', 'no-new-func': 'off' },
  },
  {
    // ブラウザで動く、開発用の画面。
    files: ['scripts/dev-screen.js'],
    languageOptions: { globals: { window: 'readonly', document: 'readonly', fetch: 'readonly' } },
  },
  {
    // 見本のゲーム。gameShop は、読み込んだ SDK が作る。
    files: ['examples/goldfish/*.js'],
    languageOptions: {
      globals: {
        ...{ document: 'readonly', location: 'readonly', localStorage: 'readonly' },
        ...{ addEventListener: 'readonly', console: 'readonly', gameShop: 'readonly' },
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

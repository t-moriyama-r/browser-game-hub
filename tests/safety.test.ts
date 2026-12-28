/** 受入条件(docs/acceptance.md)のうち、秘密の値と自動処理の決まりを、毎回確かめる。 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, test } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));

/** 本物の鍵の形。名前だけ、説明の「…」、見本の短い文字には当たらない。 */
const KEYS: Record<string, RegExp> = {
  'Stripe の鍵': /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}/,
  'Stripe の通知の鍵': /\bwhsec_[A-Za-z0-9+/]{24,}/,
  'AWS の鍵': /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  'GitHub の鍵': /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_\w{50,})/,
  'Google の鍵': /\b(?:AIza[\w-]{35}|GOCSPX-[\w-]{20,})/,
  'AI の鍵': /\bsk-(?:ant-|proj-)?[\w-]{32,}/,
  'Slack の鍵': /\bxox[abprs]-[\w-]{20,}/,
  秘密鍵: /-----BEGIN [A-Z ]*PRIVATE KEY-----\s+[A-Za-z0-9+/=]{40,}/,
  接続先に書いたパスワード:
    /\b(?:postgres(?:ql)?|smtps?|ftps?|mysql):\/\/[^\s:/@'"`${}]+:[^\s@'"`${}]+@/,
};
const findKeys = (text: string) =>
  Object.entries(KEYS).flatMap(([name, form]) => (form.test(text) ? [name] : []));

describe('秘密の値', () => {
  test('TC-29-01: 鍵の形をした文字が、どのファイルにも入っていない', () => {
    const files = execFileSync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      {
        cwd: root,
      },
    )
      .toString()
      .split('\0')
      .filter((name) => name && statSync(root + name, { throwIfNoEntry: false })?.isFile());
    expect(files.length).toBeGreaterThan(100);
    const found = files.flatMap((name) =>
      findKeys(readFileSync(root + name, 'latin1')).map((key) => `${name}: ${key}`),
    );
    expect(found).toEqual([]);
    expect(files.filter((name) => /(^|\/)\.env(?!\.example$)/.test(name))).toEqual([]);
  });

  // この行が検査に当たらないよう、つなげて作る。
  test.each([
    ['Stripe の鍵', ['sk', 'live', 'a1B2'.repeat(6)].join('_')],
    ['Stripe の通知の鍵', ['whsec', 'a1B2'.repeat(8)].join('_')],
    ['AWS の鍵', `AKIA${'A1B2'.repeat(4)}`],
    ['GitHub の鍵', ['ghp', 'a1B2'.repeat(9)].join('_')],
    ['Google の鍵', `AIza${'a1B2-'.repeat(7)}`],
    ['AI の鍵', ['sk', 'ant', 'a1B2'.repeat(10)].join('-')],
    ['Slack の鍵', ['xoxb', '1234567890', 'a1B2'.repeat(4)].join('-')],
    ['秘密鍵', ['-----BEGIN', 'PRIVATE KEY-----\n'].join(' ') + 'a1B2'.repeat(16)],
    ['接続先に書いたパスワード', ['postgres://app', 'pa55@db.example/main'].join(':')],
  ])('TC-29-02: %s を入れると見つかる', (name, text) => {
    expect(findKeys(`const value = "${text}";`)).toEqual([name]);
  });
});

/** 秘密の値を使ってよい処理。develop に入ったあとにだけ動く。 */
const MAY_USE_SECRETS = ['deploy-site.yml'];

/** 自動処理の決まりに合わない所。 */
function problemsIn(name: string, text: string): string[] {
  const lines = text.split('\n').filter((line) => !/^\s*#/.test(line));
  const body = lines.join('\n');
  const triggers = /^on:\n((?:[ ].*\n|\n)*)/m.exec(`${body}\n`)?.[1] ?? '';
  const isRun = /\$\{\{[^}]*(?:github\.event\.(?!pull_request\.draft)|github\.head_ref)[^}]*\}\}/;
  return [
    !/^permissions:\n {2}contents: read\n(?! )/m.test(`${body}\n`) &&
      '権限が、読み取りだけではない',
    (body.match(/^\s*permissions:/gm) ?? []).length > 1 && '一部の処理だけ、権限を変えている',
    /pull_request_target|workflow_run/.test(body) && '外からの中身を、書き込める権限で動かせる',
    ...lines
      .filter(
        (line) => /\buses:/.test(line) && !/uses: (?:\.\/|\S+@[0-9a-f]{40}(?:\s|$))/.test(line),
      )
      .map((line) => `版が固定されていない: ${line.trim()}`),
    ...(isRun.test(body) ? ['外の人が書ける文字を、そのまま使っている'] : []),
    /\bsecrets\b/.test(body) &&
      (!MAY_USE_SECRETS.includes(name) || /pull_request/.test(triggers)) &&
      '秘密の値が、プルリクエストの処理に渡る',
  ].filter((problem) => typeof problem === 'string');
}

describe('GitHub Actions', () => {
  const folder = `${root}.github/workflows/`;

  test.each(readdirSync(folder))('TC-29-03: %s は、決まりに合っている', (name) => {
    expect(problemsIn(name, readFileSync(folder + name, 'utf8'))).toEqual([]);
  });

  const good = readFileSync(`${folder}test.yml`, 'utf8');
  test.each([
    ['読み取りだけ', good.replace('contents: read', 'contents: write')],
    ['権限を変えている', good.replace('jobs:\n', 'jobs:\n  x:\n    permissions: write-all\n')],
    ['書き込める権限', good.replace('  pull_request:', '  pull_request_target:')],
    ['版が固定', good.replace(/@[0-9a-f]{40}/, '@v4')],
    ['そのまま使って', good.replace('pnpm verify', 'echo ${{ github.event.pull_request.title }}')],
    ['秘密の値が', good.replace('pnpm verify', 'echo ${{ secrets.KEY }}')],
  ])('TC-29-04: 「%s」の決まりを破ると見つかる', (words, broken) => {
    expect(broken).not.toBe(good);
    expect(problemsIn('test.yml', broken).join('\n')).toContain(words);
  });
});

describe('危ない書き方', () => {
  const eslint = new ESLint({ cwd: root });
  const rulesIn = async (code: string) => {
    const [result] = await eslint.lintText(code, { filePath: `${root}scripts/sample.js` });
    return result?.messages.map(({ ruleId }) => ruleId) ?? [];
  };

  test.each([
    'export const a = (page, text) => (page.innerHTML = text);',
    'export const a = (el, text) => el("p", { innerHTML: text });',
    'export const a = (page, text) => page.insertAdjacentHTML("beforeend", text);',
    'export const a = (sql, name) => sql.raw(name);',
    'export const a = { rejectUnauthorized: false };',
    'import { exec } from "node:child_process"; exec("ls");',
    'export const a = { shell: true };',
    'export const a = (text) => eval(text);',
    'export const a = (text) => new Function(text);',
  ])('TC-29-05: 「%s」は断る', async (code) => {
    expect(await rulesIn(code)).toHaveLength(1);
  });

  test('TC-29-06: 文字として入れる、証明書を確かめる書き方は通す', async () => {
    const code = `export const a = (page, text) => (page.textContent = text);
export const b = { rejectUnauthorized: true, shell: false };`;
    expect(await rulesIn(code)).toEqual([]);
  });
});

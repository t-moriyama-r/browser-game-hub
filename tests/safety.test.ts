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
  'Slack の鍵': /\bxox[abprs]-[\w-]{20,}|hooks\.slack\.com\/services\/T\w+\/B\w+\/\w{16,}/,
  'npm の鍵': /\bnpm_[A-Za-z0-9]{36}/,
  // 改行を「\n」の2文字で書いたものと、見出しのあとに説明の行があるものも見る。
  秘密鍵:
    /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----(?:\\r|\\n|["'+,\s]|[\w-]+: [^\r\n\\]+(?:\\r|\\n|\r|\n))*[A-Za-z0-9+/=]{40,}/,
  接続先に書いたパスワード:
    /\b(?:postgres(?:ql)?|smtps?|ftps?|mysql|rediss?|https?):\/\/[^\s:/@'"`${}<>]+:[^\s/@'"`{}<>]+@(?!localhost\b|127\.0\.0\.1\b)/,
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
    // 見本の設定は、名前だけで、値はすべて空。
    expect(readFileSync(`${root}.env.example`, 'utf8')).not.toMatch(/^[A-Z_]+=./m);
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
    ['npm の鍵', ['npm', 'a1B2'.repeat(9)].join('_')],
    ['秘密鍵', ['-----BEGIN', 'PRIVATE KEY-----\n'].join(' ') + 'a1B2'.repeat(16)],
    // JSON や .env では、改行が「\\n」の2文字になる。
    ['秘密鍵', ['-----BEGIN RSA', 'PRIVATE KEY-----\\n'].join(' ') + 'a1B2'.repeat(16)],
    [
      '秘密鍵',
      ['-----BEGIN EC', 'PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n\n'].join(' ') +
        'a1B2'.repeat(16),
    ],
    ['接続先に書いたパスワード', ['postgres://app', 'pa55@db.example/main'].join(':')],
  ])('TC-29-02: %s を入れると見つかる', (name, text) => {
    expect(findKeys(`const value = "${text}";`)).toEqual([name]);
  });
});

/** 秘密の値を使ってよい処理。develop に入ったあとか、決めた時刻か、人が押したときにだけ動く。 */
const MAY_USE_SECRETS = ['deploy-site.yml', 'check-sdk.yml'];
const SAFE_TRIGGERS = ['push', 'workflow_dispatch', 'schedule'];

/** 何で動き出すか。`on: push`、`on: [a, b]`、1行ずつの、どの書き方でも読む。 */
function triggersOf(body: string): string[] {
  const [, inline = '', block = ''] = /^on:(.*)\n((?: .*\n)*)/m.exec(body) ?? [];
  const names = block
    .split('\n')
    .filter((line) => /^ {2}\S/.test(line))
    .map((line) => /^ {2}(?:- )?["']?(\w+)/.exec(line)?.[1] ?? '読めない書き方');
  return [...(inline.match(/\w+/g) ?? []), ...names];
}

/** 自動処理の決まりに合わない所。読めない書き方は、合わないものとして扱う。 */
function problemsIn(name: string, text: string): string[] {
  // 説明、空の行、名前を囲む記号をそろえてから見る。
  const lines = text
    .split(/\r?\n/)
    .map((line) =>
      line.replace(/(^|\s)#.*$/, '').replace(/^(\s*(?:- )?)(["'])([\w-]+)\2:/, '$1$3:'),
    )
    .filter((line) => line.trim() !== '');
  const body = `${lines.join('\n')}\n`;
  const triggers = triggersOf(body);
  // 差し込みは、引用符や run の中の # のあとにも書けるので、説明を消す前のもので見る。
  // 使ってよいのは、外の人が中身を決められないものだけ。
  const outside =
    /\$\{\{(?:(?!\}\}).)*\bgithub\b(?!\.(?:event\.pull_request\.(?:draft|number)|event_name|ref|sha|workflow|repository|run_id)\b)/is;
  const isSafe =
    triggers.length > 0 && triggers.every((trigger) => SAFE_TRIGGERS.includes(trigger));
  return [
    !/^permissions:\n {2}contents: read\n(?! )/m.test(body) && '権限が、読み取りだけではない',
    /:\s*["']?write(?:-all)?\b/.test(body) && '書き込みの権限がある',
    (body.match(/\bpermissions:/g) ?? []).length > 1 && '一部の処理だけ、権限を変えている',
    /pull_request_target|workflow_run/.test(body) && '外からの中身を、書き込める権限で動かせる',
    ...lines
      .filter(
        (line) =>
          /\buses:/.test(line) &&
          !/uses: (?:\.\/\.github\/workflows\/\S+|\S+@[0-9a-f]{40})$/.test(line.trimEnd()),
      )
      .map((line) => `版が固定されていない: ${line.trim()}`),
    outside.test(text) && '外の人が書ける文字を、そのまま使っている',
    /\bsecrets\b/i.test(text) &&
      !(MAY_USE_SECRETS.includes(name) && isSafe) &&
      '秘密の値が、外の人が動かせる処理に渡る',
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
    ['読み取りだけ', good.replace('contents: read\n', 'contents: read\n\n  issues: write\n')],
    ['書き込みの権限', good.replace('jobs:\n', 'jobs:\n  x:\n    "permissions": write-all\n')],
    ['権限を変えている', good.replace('jobs:\n', 'jobs:\n  x:\n    permissions: {}\n')],
    ['書き込める権限', good.replace('  pull_request:', '  pull_request_target:')],
    ['版が固定', good.replace(/@[0-9a-f]{40}/, '@v4')],
    ['そのまま使って', good.replace('pnpm verify', 'echo ${{ github.event.pull_request.title }}')],
    ['そのまま使って', good.replace('pnpm verify', 'echo ${{ toJSON(github.event) }}')],
    ['そのまま使って', good.replace('pnpm verify', 'echo ${{ toJSON(github) }}')],
    [
      'そのまま使って',
      good.replace('pnpm verify', 'echo "PR #1 ${{ github.event.pull_request.title }}"'),
    ],
    ['そのまま使って', good.replace('pnpm verify', "echo ${{ format('{0}', github.actor) }}")],
    ['版が固定', good.replace('pnpm verify', 'x\n      - uses: ./.github/actions/x')],
    ['秘密の値が', good.replace('pnpm verify', 'echo ${{ secrets.KEY }}')],
    ['秘密の値が', good.replace('pnpm verify', 'echo "issue #1 ${{ secrets.KEY }}"')],
  ])('TC-29-04: 「%s」の決まりを破ると見つかる', (words, broken) => {
    expect(broken).not.toBe(good);
    expect(problemsIn('test.yml', broken).join('\n')).toContain(words);
  });

  const deploy = readFileSync(`${folder}deploy-site.yml`, 'utf8');
  test.each([
    'on: [push, pull_request]\n',
    'on: issue_comment\n',
    'on:\n  - pull_request\n',
    "on:\n  - push\n  - 'issue_comment'\n",
    '',
  ])('TC-29-07: 秘密の値を使う処理を「%s」で動かすと見つかる', (trigger) => {
    const broken = deploy.replace(/^on:\n(?: .*\n)*/m, trigger);
    expect(broken).not.toBe(deploy);
    expect(problemsIn('deploy-site.yml', broken).join('\n')).toContain('秘密の値が');
  });

  test('TC-29-08: 説明や改行の書き方が違うだけなら、止めない', () => {
    const same = good
      .replace('contents: read', 'contents: read # 読むだけ')
      .replaceAll('\n', '\r\n');
    expect(problemsIn('test.yml', same)).toEqual([]);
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
    'import process from "node:process"; process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";',
    'export const a = (tls) => (tls.rejectUnauthorized = false);',
    'export const a = { "rejectUnauthorized": false };',
    'import * as cp from "node:child_process"; cp.exec("ls");',
    'import cp from "child_process"; cp.execSync("ls");',
    'import { default as cp } from "node:child_process"; cp.exec("ls");',
    'export const a = () => import("node:child_process");',
    'export const a = (db, name) => db.query(`select ${name}`);',
    'export const a = (db, name) => db.execute("select " + name);',
    'export const a = (page, text) => page.setAttribute("srcdoc", text);',
    'export const a = (text) => eval(text);',
    'export const a = (text) => new Function(text);',
  ])('TC-29-05: 「%s」は断る', async (code) => {
    expect(await rulesIn(code)).toHaveLength(1);
  });

  test('TC-29-09: 鍵の見出しのあとに似た行が続いても、すぐに終わる', () => {
    const like =
      ['-----BEGIN', "PRIVATE KEY-----',\n"].join(' ') + "  field: 'value',\n".repeat(5000);
    expect(findKeys(like)).toEqual([]);
  }, 2_000);

  test('TC-29-06: 文字として入れる、証明書を確かめる書き方は通す', async () => {
    const code = `export const a = (page, text) => (page.textContent = text);
export const b = { rejectUnauthorized: true, shell: false };
export const c = (db, sql, id) => db.execute(sql\`select \${id}\`);
export const d = (form, text) => form.exec(text);`;
    expect(await rulesIn(code)).toEqual([]);
  });
});

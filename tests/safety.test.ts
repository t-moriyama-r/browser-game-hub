/** 受入条件(docs/acceptance.md)のうち、秘密の値と自動処理の決まりを、毎回確かめる。 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, test } from 'vitest';
import { isSettingsFile, keysInHistory } from '../scripts/check-keys.ts';
import { findKeys } from '../scripts/keys.ts';

const root = fileURLToPath(new URL('../', import.meta.url));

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
    expect(files.filter(isSettingsFile)).toEqual([]);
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

  describe('過去のコミット', () => {
    const KEY = ['sk', 'live', 'a1B2'.repeat(6)].join('_');
    /** 小さな履歴を作り、調べる。 */
    const look = (
      build: (
        git: (...args: string[]) => string,
        write: (name: string, text: string) => void,
      ) => void,
      folderOf = (made: string) => made,
      samples: (git: (...args: string[]) => string) => Record<string, string> = () => ({}),
    ) => {
      const base = mkdtempSync(join(tmpdir(), 'keys-'));
      const made = join(base, 'made');
      const run = (cwd: string, args: string[]) =>
        execFileSync(
          'git',
          [
            '-c',
            'user.name=a',
            '-c',
            'user.email=a@example.com',
            '-c',
            'commit.gpgsign=false',
          ].concat(args),
          { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
        ).trim();
      const git = (...args: string[]) => run(made, args);
      try {
        run(base, ['init', '-q', '-b', 'main', made]);
        build(git, (name, text) => {
          writeFileSync(join(made, name), text, /^[\0-\xff]*$/.test(text) ? 'latin1' : 'utf8');
          git('add', '-A', '-f');
          git('commit', '-qm', 'ファイルを書く');
        });
        return keysInHistory(folderOf(made), samples(git));
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    };

    test('TC-164-01: 足したあとで消した鍵を、値を出さずに見つける', () => {
      const { commits, found } = look((_, write) => {
        write('a.ts', 'const a = 1;');
        write('設定.ts', `const a = "${KEY}";`);
        write('設定.ts', 'const a = 1;');
      });
      expect(commits).toBe(3);
      expect(found).toEqual([expect.stringMatching(/^設定\.ts \([0-9a-f]{40}\): Stripe の鍵$/)]);
    });

    test('TC-164-02: コミットの説明と、取り込んだ枝の途中の鍵も見つける', () => {
      const { found } = look((git, write) => {
        write('a.ts', '1');
        git('checkout', '-qb', 'side');
        write('b.ts', `"${KEY}"`);
        write('b.ts', '2');
        git('checkout', '-q', 'main');
        git('merge', '-q', '--no-ff', '-m', '取り込む', 'side');
        git('commit', '-q', '--allow-empty', '-m', `鍵は ${KEY}`);
      });
      expect(found.map((line) => line.replace(/ \(.*\)/, '')).sort()).toEqual([
        'b.ts: Stripe の鍵',
        'コミットの説明: Stripe の鍵',
      ]);
    });

    test('TC-164-03: 消した .env も、ほかのファイルと同じ中身でも、名前で見つける', () => {
      const { found } = look((git, write) => {
        write('a.txt', 'NAME=x');
        write('.env.local', 'NAME=x');
        write('.env.example', 'NAME=');
        git('rm', '-q', '.env.local');
        git('commit', '-qm', '消す');
      });
      expect(found).toEqual(['.env.local: 設定のファイル']);
    });

    // 先に並ぶ名前のほうが見つかるので、.env より前に並ぶ名前と同じ中身にする。
    test('TC-164-09: 取り込みのコミットだけで足した .env も、名前で見つける', () => {
      const { found } = look((git, write) => {
        write('-a.txt', 'NAME=x');
        git('checkout', '-qb', 'side');
        write('b.txt', '1');
        git('checkout', '-q', 'main');
        git('merge', '-q', '--no-ff', '--no-commit', 'side');
        write('.env', 'NAME=x');
      });
      expect(found).toEqual(['.env: 設定のファイル']);
    });

    test('TC-164-07: 変わった名前のファイル、2バイトずつの文字、タグの説明も見る', () => {
      const names = ['Icon\r', 'a\u2028b.ts', 'a b.ts', 'a\nb.ts'];
      const { found } = look((git, write) => {
        for (const [at, name] of names.entries()) write(name, `"${KEY}" ${at}`);
        write('wide.txt', Buffer.from(KEY, 'utf16le').toString('latin1'));
        git('tag', '-a', 'v1', '-m', KEY);
      });
      expect(found).toHaveLength(names.length + 2);
      expect(found.at(-1)).toMatch(/^wide\.txt|^タグの説明/);
      expect(found.join('\n')).toContain('タグの説明 (');
      expect(found.join('\n')).toContain('Icon\r (');
    });

    test('TC-164-08: 名前に入った鍵を見つけ、記録には出さない', () => {
      const { found } = look((_, write) => {
        write(`${KEY}.txt`, `"${KEY}"`);
      });
      expect(found).toEqual([
        'ファイルの名前: Stripe の鍵',
        expect.stringMatching(/^\(名前は伏せる\) \([0-9a-f]{40}\): Stripe の鍵$/),
      ]);
    });

    test('TC-164-04: 履歴の一部しかなければ、通さずに止まる', () => {
      const cut = (made: string) => {
        const part = join(made, '..', 'part');
        execFileSync('git', ['clone', '-q', '--depth=1', `file://${made}`, part]);
        return part;
      };
      const build = (_: unknown, write: (name: string, text: string) => void) => {
        write('a.ts', '1');
        write('a.ts', '2');
      };
      expect(() => look(build, cut)).toThrow('履歴の一部しかありません');
    });

    test('TC-164-05: わけを書いた見本だけを、中身の番号で通す', () => {
      const sample = (reason: string) =>
        look(
          (_, write) => {
            write('a.ts', `"${KEY}"`);
            write('b.ts', `"${KEY}";`);
          },
          undefined,
          (git) => ({ [git('rev-parse', 'HEAD:a.ts')]: reason }),
        ).found.map((line) => line.replace(/ .*/, ''));
      expect(sample('見本')).toEqual(['b.ts']);
      expect(sample(' ').sort()).toEqual(['a.ts', 'b.ts']);
    });

    test('TC-164-06: 自動処理は、すべてのコミットを取り出して調べる', () => {
      const audit = /\n {2}audit:\n([^]*?)\n\n/.exec(
        readFileSync(`${root}.github/workflows/test.yml`, 'utf8'),
      )?.[1];
      expect(audit).toContain('fetch-depth: 0\n');
      expect(audit).toContain('- run: node scripts/check-keys.ts');
    });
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
    ['そのまま使って', good.replace('pnpm e2e', 'echo ${{ github.event.pull_request.title }}')],
    ['そのまま使って', good.replace('pnpm e2e', 'echo ${{ toJSON(github.event) }}')],
    ['そのまま使って', good.replace('pnpm e2e', 'echo ${{ toJSON(github) }}')],
    [
      'そのまま使って',
      good.replace('pnpm e2e', 'echo "PR #1 ${{ github.event.pull_request.title }}"'),
    ],
    ['そのまま使って', good.replace('pnpm e2e', "echo ${{ format('{0}', github.actor) }}")],
    ['版が固定', good.replace('pnpm e2e', 'x\n      - uses: ./.github/actions/x')],
    ['秘密の値が', good.replace('pnpm e2e', 'echo ${{ secrets.KEY }}')],
    ['秘密の値が', good.replace('pnpm e2e', 'echo "issue #1 ${{ secrets.KEY }}"')],
  ])('TC-29-04: 「%s」の決まりを破ると見つかる', (words, broken) => {
    expect(broken).not.toBe(good);
    expect(problemsIn('test.yml', broken).join('\n')).toContain(words);
  });

  /** jobs の下を、名前ごとに分ける。説明の行は除く。 */
  const jobs = new Map(
    good
      .slice(good.indexOf('\njobs:\n') + 7)
      .replace(/^ *#.*\n/gm, '')
      .split(/^(?= {2}[\w-]+:$)/m)
      .map((part) => [/^ {2}([\w-]+):$/m.exec(part)?.[1] ?? '', part]),
  );
  const runsOf = (job: string) =>
    [...(jobs.get(job) ?? '').matchAll(/^ {6}- run: (.*)$/gm)].map(([, command]) => command);

  test('TC-171-01: 分けて動かす検査は、必須の verify がすべて待ち、どれかが落ちても飛ばされない', () => {
    // audit と e2e は、それだけで必須。image は、本番用のイメージの検査。
    expect([...jobs.keys()]).toEqual(['style', 'tests', 'verify', 'image', 'audit', 'e2e']);
    expect(jobs.get('verify')?.trimEnd()).toBe(`  verify:
    if: \${{ always() }}
    needs: [style, tests]
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - run: test "$RESULTS" = 'success success'
        env:
          RESULTS: \${{ join(needs.*.result, ' ') }}`);
    // 落ちても合格とみなす書き方や、手順だけを飛ばす書き方は、置かない。
    expect(good).not.toMatch(/continue-on-error|\|\| true/);
    for (const name of ['style', 'tests']) expect(jobs.get(name)).not.toMatch(/^ {6,}(- )?if:/m);
    // 組は 1 から順に、抜けなく並べる。分ける数は、組の数から決まる。
    const parts = /^ +part: \[(.*)\]$/m.exec(jobs.get('tests') ?? '')?.[1]?.split(', ') ?? [];
    expect(parts.length).toBeGreaterThan(0);
    expect(parts).toEqual(parts.map((_, i) => String(i + 1)));
    // 手元の pnpm verify と、同じことをする。
    const { scripts } = JSON.parse(readFileSync(`${root}package.json`, 'utf8')) as {
      scripts: { verify: string };
    };
    const install = 'pnpm install --frozen-lockfile';
    const shard = ' --shard=${{ matrix.part }}/${{ strategy.job-total }}';
    expect(runsOf('tests')).toEqual([install, `pnpm test${shard}`]);
    expect([...runsOf('style'), 'pnpm test']).toEqual([install, ...scripts.verify.split(' && ')]);
  });

  test('TC-171-02: verify は、すべてが success のときだけ通る', () => {
    const command = /run: (test .*)/.exec(jobs.get('verify') ?? '')?.[1] ?? '';
    const passes = (results: string) =>
      spawnSync('bash', ['-e', '-c', command], { env: { ...process.env, RESULTS: results } })
        .status === 0;
    expect(passes('success success')).toBe(true);
    for (const bad of ['failure', 'cancelled', 'skipped', ''])
      for (const results of [`${bad} success`, `success ${bad}`])
        expect(passes(results)).toBe(false);
    expect(passes('')).toBe(false);
    expect(passes('success')).toBe(false);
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

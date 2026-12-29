/** 使っている部品と、配っている SDK に、不正なコードが混ざっていないかの確かめ。 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { fillSettings, type ProofSettings } from '@game-api/sdk/proof';
import { bundleScripts } from '@game-api/server';
import { useHarness } from './support/harness.ts';
import { packagesIn, tooNew } from '../scripts/check-ages.ts';
import { thumbprint, whyDifferent } from '../scripts/check-sdk.ts';

const h = await useHarness();
const root = new URL('../', import.meta.url);
const NOW = Date.parse('2027-01-10T00:00:00Z');

describe('公開したての部品', () => {
  /** 部品の名前だけを替えた、ロックファイル。 */
  const lock = (...names: string[]) =>
    [
      "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n\nimporters:\n\n  .: {}\n\npackages:\n",
      ...names.map(
        (name) =>
          `  ${name}:\n    resolution: {integrity: sha512-AA==}\n    engines: {node: '>=1'}\n`,
      ),
      'snapshots:\n',
      ...names.map((name) => `  ${name}: {}\n`),
    ].join('\n');
  const published = (name: string) => {
    const time: Record<string, string> =
      name === '@scope/new'
        ? { '2.0.0': '2027-01-07T00:00:01Z', '1.0.0': '2027-01-06T23:59:59Z' }
        : {};
    const dist = { integrity: 'sha512-AA==' };
    return Promise.resolve({ time, versions: { '1.0.0': { dist }, '2.0.0': { dist } } });
  };

  test('TC-143-01: 本物のロックファイルから、すべての部品の名前と版を読める', () => {
    const text = readFileSync(new URL('pnpm-lock.yaml', root), 'utf8');
    const [, section = ''] = text.split(/^packages:$|^snapshots:$/m);
    const found = packagesIn(text);
    expect(found.size).toBe(section.match(/^ {4}resolution:/gm)?.length);
  });

  test('TC-143-02: 新しく入った部品のうち、3日たっていないものと、時刻の分からないものを見つける', async () => {
    const before = lock('old@1.0.0');
    const after = lock('old@1.0.0', "'@scope/new@1.0.0'", "'@scope/new@2.0.0'", 'unknown@1.0.0');
    const look = (early: Record<string, string>) =>
      tooNew({ before, after, early }, published, NOW);
    expect(await look({})).toEqual([
      '@scope/new@2.0.0: 公開は 2027-01-07T00:00:01Z',
      'unknown@1.0.0: 公開した時刻が分かりません',
    ]);
    // わけを書いた版だけを通す。
    expect(await look({ '@scope/new@2.0.0': '弱点の直し', 'unknown@1.0.0': ' ' })).toEqual([
      'unknown@1.0.0: 公開した時刻が分かりません',
    ]);
    expect(await tooNew({ before: after, after, early: {} }, published, NOW)).toEqual([]);
  });

  test('TC-143-05: pnpm がいつも書く形から外れたロックファイルを断る', () => {
    const good = lock('old@1.0.0', 'more@1.0.0');
    const line = '    resolution: {integrity: sha512-AA==}\n';
    const [url, value] = ['https://example.com/a.tgz', '{integrity: sha512-AA==}'];
    const [entry, snapshot] = [`  old@1.0.0:\n${line}`, '  old@1.0.0: {}\n'];
    const bad: Record<string, string> = {
      '1行で書く': good.replace(entry, `  old@1.0.0: {resolution: ${value}}\n`),
      よそから取る: good.replace('sha512-AA==}', `sha512-AA==, tarball: ${url}}`),
      よそから取る名前: good.replaceAll('old@1.0.0', `old@${url}`),
      値を次の行に書く: good.replace(line, '    resolution:\n      integrity: sha512-AA==\n'),
      '2つ目の resolution': good.replace(line, `${line}    resolution: {tarball: ${url}}\n`),
      引用符の付いた2つ目: good.replace(line, `${line}    'resolution': {tarball: ${url}}\n`),
      同じ部品が2つ: good.replace('more@1.0.0', 'old@1.0.0'),
      '? で始まる名前': good.replace('  more@1.0.0', '  ? more@1.0.0'),
      別の改行: good.replaceAll('\n', '\r\n'),
      '2つ目の一覧': `${good}\npackages:\n\n  late@1.0.0:\n${line}`,
      '2つ目の文書': `${good}\n---\n${good}`,
      版の書き換え: good.replace(line, `${line}    version: 6.6.6\n`),
      'snapshots での版の書き換え': good.replace(snapshot, '  old@1.0.0:\n    version: 6.6.6\n'),
      'snapshots の1行の書き方': good.replace(snapshot, '  old@1.0.0: {version: 6.6.6}\n'),
      'snapshots だけの部品': `${good}\n  late@6.6.6: {}\n`,
      'snapshots で取る所を決める': `${good}\n  late@6.6.6:\n    resolution: ${value}\n`,
      閉じない引用符: good.replace(line, `${line}    deprecated: 'a\n`),
      閉じない二重引用符: good.replace(line, `${line}    deprecated: "a\n`),
      かっこの中の二重引用符: good.replace(line, `    engines: {node: "}\n${line}`),
      角かっこの中の二重引用符: good.replace(line, `    cpu: ["]\n${line}`),
      かっこの中の途中の引用符: good.replace(line, `    engines: {node: a'b, npm: 'c}\n${line}`),
      角かっこの中の途中の引用符: good.replace(line, `    cpu: [a'b, 'c]\n${line}`),
      かっこの中の注記: good.replace(line, `    engines: {node: a #}\n${line}`),
      一覧の閉じない引用符: good.replace(line, `    cpu:\n      - 'x\n${line}`),
      終わらない引用符の列: good.replace(line, `    engines: {${"'".repeat(99)}\n${line}`),
      前に置いた引用符: good.replace('settings:', "x: 'a\n\nsettings:"),
      複数行の文字: good.replace(line, `${line}    deprecated: |\n      a: b\n`),
      続きの行: good.replace(line, `${line}    deprecated: a\n      b: c\n`),
      別の所の写し: good.replace(line, `${line}    <<: *a\n`),
      部品がない: good.replace(/^packages:\n[^]*(?=^snapshots:)/m, ''),
      空のファイル: '',
    };
    expect(packagesIn(good).size).toBe(2);
    for (const [name, text] of Object.entries(bad)) {
      expect(text, name).not.toBe(good);
      expect(() => packagesIn(text), name).toThrow(/ロックファイル|部品/);
    }
  });

  test('TC-143-06: 中身が npm の置き場にあるものと違えば、わけを書いてあっても断る', async () => {
    const before = lock('old@1.0.0');
    const after = before.replace('sha512-AA==', 'sha512-BB==');
    expect(await tooNew({ before, after, early: { 'old@1.0.0': '急ぎ' } }, published, NOW)).toEqual(
      ['old@1.0.0: 中身が、npm の置き場にあるものと違います'],
    );
  });

  test('TC-143-07: ロックファイルを通らずに部品を入れる設定や、別の置き場の設定がない', () => {
    const text = (path: string) => readFileSync(new URL(path, root), 'utf8');
    const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n');
    const settings = files.filter((path) =>
      /(^|\/)(\.npmrc|\.pnpmfile\.c?js|pnpm-[^/]*)$/.test(path),
    );
    expect(settings).toEqual(['.npmrc', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']);
    expect(text('.npmrc')).toBe('engine-strict=true\n');
    const keys = [...text('pnpm-workspace.yaml').matchAll(/^([^ \t\r\n#][^:]*):/gm)];
    const allowed = ['packages', 'minimumReleaseAge', 'minimumReleaseAgeExclude'];
    const names = keys.map(([, key = '']) => key);
    for (const name of names) expect(allowed).toContain(name);
    expect(names).toEqual(expect.arrayContaining(['packages', 'minimumReleaseAge']));
  });

  test('TC-143-03: 部品を選ぶときも、公開から3日待つ', () => {
    const options = { cwd: root, encoding: 'utf8' } as const;
    const minutes = execFileSync('pnpm', ['config', 'get', 'minimumReleaseAge'], options);
    expect(minutes.trim()).toBe(String(3 * 24 * 60));
  });
});

describe('配っている SDK', () => {
  const setup = async () => {
    const { sdk: own } = await bundleScripts();
    // 番号は、サーバーが付けるものと同じになる。
    const { keys } = await h.core.proofKeys();
    const [{ kid = '', x = '', y = '' } = {}] = keys;
    expect(thumbprint({ x, y })).toBe(kid);
    const key = { kid, x, y };
    const other = { kid: thumbprint({ x: y, y: x }), x: y, y: x };
    const look = (served: string) => whyDifferent({ own, served, keys: [kid] }, NOW);
    return { own, key, other, look };
  };

  test('TC-143-04: 同じなら通り、1文字でも違えば、どこが違うかを伝える', async () => {
    const { own, key, other, look } = await setup();
    const today = NOW - 60_000;
    const good = fillSettings(own, { keys: [key], today });
    expect(look(good)).toBeNull();
    for (const bad of [`${good};`, `;${good}`, good.replace('fetch', 'fetcH'), good.slice(1), '']) {
      expect(look(bad)).toContain('このコミットから作ったものと違います');
    }
    expect(look(own)).toContain('違います');
    // 鍵を足されるか、番号だけを写した別の鍵にすり替えられた。
    expect(look(fillSettings(own, { keys: [key, other], today }))).toContain(other.kid);
    const swapped = { ...other, kid: key.kid };
    expect(look(fillSettings(own, { keys: [swapped], today }))).toContain(other.kid);
    expect(look(fillSettings(own, { keys: [], today }))).toContain('入っていません');
    // 日付がないか数字でなければ、端末の再確認が止まる。知らない項目も断る。
    const { keys } = { keys: [key] };
    const odd = [{ keys }, { keys, today: `${today}` }, { keys, today, more: 1 }, { today, keys }];
    for (const settings of odd) {
      expect(look(fillSettings(own, settings as ProofSettings))).toContain(
        '決まった形ではありません',
      );
    }
    const old = fillSettings(own, { keys: [key], today: NOW - 3 * 24 * 60 * 60 * 1000 });
    expect(look(old)).toContain('日付がずれています');
  });
});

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
  const lock = (...names: string[]) =>
    `lockfileVersion: '9.0'\n\npackages:\n\n${names
      .map(
        (name) =>
          `  ${name}:\n    resolution: {integrity: sha512-AA==}\n    engines: {node: '>=1'}\n`,
      )
      .join('\n')}\nsnapshots:\n\n  other@1.0.0:\n    dependencies:\n      a: 1.0.0\n`;
  const published = (name: string) =>
    Promise.resolve<Record<string, string>>(
      name === '@scope/new'
        ? { '2.0.0': '2027-01-07T00:00:01Z', '1.0.0': '2027-01-06T23:59:59Z' }
        : {},
    );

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

  test('TC-143-05: 読めない書き方、npm 以外から取る部品、同じ版のまま替わった中身を断る', async () => {
    const good = lock('old@1.0.0', 'more@1.0.0');
    const line = '    resolution: {integrity: sha512-AA==}\n';
    const bad = [
      good.replace(`old@1.0.0:\n${line}`, 'old@1.0.0: {resolution: {integrity: sha512-AA==}}\n'),
      good.replace('sha512-AA==}', 'sha512-AA==, tarball: https://example.com/a.tgz}'),
      good.replace(line, '    resolution:\n      integrity: sha512-AA==\n'),
      good.replace(line, `${line}    resolution: {tarball: https://example.com/a.tgz}\n`),
      good.replace(line, `${line}    'resolution': {tarball: https://example.com/a.tgz}\n`),
      good.replace('old@1.0.0', 'old@https://example.com/a.tgz'),
      good.replace('more@1.0.0', 'old@1.0.0'),
      good.replace('  more@1.0.0', '? more@1.0.0'),
      good.replace('  more@1.0.0', '  ? more@1.0.0'),
      good.replaceAll('\n', '\r\n'),
      `${good}\npackages:\n\n  late@1.0.0:\n${line}`,
      lock(),
      '',
    ];
    expect(packagesIn(good).size).toBe(2);
    for (const text of bad) expect(() => packagesIn(text), text).toThrow(/部品/);
    const after = good.replace('sha512-AA==', 'sha512-BB==');
    expect(await tooNew({ before: good, after, early: {} }, published, NOW)).toEqual([
      'old@1.0.0: 同じ版なのに、中身が替わっています',
    ]);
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

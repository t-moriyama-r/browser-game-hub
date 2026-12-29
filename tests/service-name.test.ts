/** サービスの名前は仮。あとから1か所を直せば、替わるようにしておく。 */
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, test, vi } from 'vitest';
import * as service from '@game-api/sdk/service';

const root = new URL('../', import.meta.url);
/** ひらがなと半角のカナで書いたものも見つける。 */
const hiragana = service.SERVICE_NAME.replace(/[ァ-ヶ]/g, (c) =>
  String.fromCharCode(c.charCodeAt(0) - 0x60),
);
const names = new RegExp([service.SERVICE_NAME, hiragana, service.SERVICE_NAME_EN].join('|'), 'i');
/** 文字ではないもの。 */
const PICTURES = /\.(png|webp|gif|jpe?g|mp4|woff2?|ico)$/;

const escape = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

test('TC-131-01: 名前を書いているのは、名前を決める所と README だけ。貼るコード、保存するデータ、Cookie、SQL には入れない', async () => {
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], {
    cwd: fileURLToPath(root),
    encoding: 'utf8',
  }).split('\n');
  const found: string[] = [];
  let count = 0;
  for (const file of files.filter((name) => name && !PICTURES.test(name))) {
    // なくなったファイルは、まだ一覧に残っていることがある。
    const text = await readFile(new URL(file, root), 'utf8').catch(() => '');
    count += 1;
    if (names.test(`${file}\n${text}`.normalize('NFKC'))) found.push(file);
  }
  expect(count).toBeGreaterThan(150);
  // docs/guide の直下と AI_GUIDE は、作り直すと替わる。
  const made = /^(docs\/guide\/[\w-]+\.(md|html)|examples\/gacha-game\/AI_GUIDE(\.en)?\.md)$/;
  expect(found.filter((file) => !made.test(file)).sort()).toEqual([
    'README.md',
    'packages/sdk/src/service.ts',
  ]);
  expect(service.SDK_GLOBAL).not.toMatch(names);
});

test('TC-131-02: 別の名前にして作り直すと、使い方のページと AI に渡す文に、前の名前が残らない', async () => {
  vi.resetModules();
  const [ja, en] = ['ナナシ', 'Nanashi'];
  vi.doMock('@game-api/sdk/service', () => ({
    ...service,
    ...{ SERVICE_NAME: ja, SERVICE_NAME_EN: en, SERVICE_NAMES: { ja, en } },
  }));
  const { buildGuide } = await import('../scripts/guide.ts');
  const { integrationGuide } = await import('../packages/sdk/src/guide.ts');
  const { integrationGuideEn } = await import('../packages/sdk/src/guide-en.ts');
  const { lockedGuide } = await import('../packages/sdk/src/locked-guide.ts');
  vi.doUnmock('@game-api/sdk/service');
  const input = {
    ...{ serviceOrigin: 'https://pay.example', products: [] },
    game: { id: 'g', name: 'x' },
  };
  // 使い方のページは、見本の AI_GUIDE をそのまま載せる。先に作り直しておくものなので、替えておく。
  const placed = await readFile(new URL('examples/gacha-game/AI_GUIDE.md', root), 'utf8');
  const lines = new Set(placed.split('\n').flatMap((line) => [line, escape(line)]));
  const pages = [...buildGuide().values()].join('\n').split('\n');
  const texts = [
    pages.filter((line) => !lines.has(line.replace(/<\/code>.*/, ''))).join('\n'),
    integrationGuide(input),
    lockedGuide([{ path: 'a.png', item: { id: 'a', name: 'a' } }]),
  ];
  for (const text of texts) {
    expect(text).toContain(ja);
    expect(text).not.toMatch(names);
    // ゲームに貼るコードは変わらない。
    expect(text).toContain(`${service.SDK_GLOBAL}.`);
  }
  expect(integrationGuideEn(input)).toContain(en);
  expect(integrationGuideEn(input)).not.toMatch(names);
});

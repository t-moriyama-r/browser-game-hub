import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Part } from '@game-api/api';
import { accountParts, consoleParts } from '@game-api/console';
import { operatorParts } from '@game-api/ops';
import { sdkPart, windowParts } from '@game-api/window';

const ENTRIES = {
  sdk: 'packages/sdk/src/browser.ts',
  window: 'apps/window/src/browser.ts',
  console: 'apps/console/src/browser.ts',
  account: 'apps/console/src/account-browser.ts',
  ops: 'apps/ops/src/browser.ts',
};
type Name = keyof typeof ENTRIES;
/** 画面ごとに、ブラウザで動くものを1つにまとめたもの。 */
export type Scripts = Record<Name, string>;

const root = new URL('../../../', import.meta.url);
const names = Object.keys(ENTRIES) as Name[];
const gather = async (read: (name: Name) => Promise<string>) =>
  Object.fromEntries(
    await Promise.all(names.map(async (name) => [name, await read(name)] as const)),
  ) as Scripts;

/** その場で組み立てる。手元とテストで使い、本番では、出す前に buildFiles で済ませておく。 */
export async function bundleScripts({ minify = true } = {}): Promise<Scripts> {
  // 組み立てる道具は大きいので、要るときにだけ読む。
  const { build } = await import('esbuild');
  return gather(async (name) => {
    const { outputFiles } = await build({
      entryPoints: [fileURLToPath(new URL(ENTRIES[name], root))],
      ...{ bundle: true, write: false, minify, format: 'iife', target: 'es2022' },
    });
    const [file] = outputFiles;
    if (!file) throw new Error(`${ENTRIES[name]} をまとめられませんでした`);
    return file.text;
  });
}

const scriptParts = (scripts: Scripts): Record<Name, Part> => ({
  sdk: sdkPart(scripts.sdk),
  window: windowParts(scripts.window).script,
  console: consoleParts(scripts.console).script,
  account: accountParts(scripts.account).script,
  ops: operatorParts(scripts.ops).script,
});

/** 前に置く配信網や倉庫から、サーバーの代わりに配れるファイル。 */
export const staticParts = (scripts: Scripts): Part[] => [
  ...Object.values(scriptParts(scripts)),
  windowParts(scripts.window).style,
  consoleParts(scripts.console).style,
  operatorParts(scripts.ops).style,
];

/** 作っておいたものの一覧。files は住所と付けるヘッダー、scripts は画面ごとのスクリプトの住所。 */
interface FileList {
  scripts: Record<Name, string>;
  files: Pick<Part, 'path' | 'headers'>[];
}
const LIST = 'files.json';
const placeOf = (folder: string, path: string) => join(folder, 'files', path);

/** 出す前に組み立てて、folder に置く。files の下を、そのまま同じ住所で配れる。 */
export async function buildFiles(folder: string): Promise<Part[]> {
  const scripts = await bundleScripts();
  const parts = staticParts(scripts);
  for (const { path, body } of parts) {
    const place = placeOf(folder, path);
    await mkdir(dirname(place), { recursive: true });
    await writeFile(place, body);
  }
  const own = scriptParts(scripts);
  const list: FileList = {
    scripts: Object.fromEntries(names.map((name) => [name, own[name].path])) as FileList['scripts'],
    files: parts.map(({ path, headers }) => ({ path, headers })),
  };
  // 途中で止まったものを、できあがりと読み違えないように、一覧は最後に書く。
  await writeFile(join(folder, LIST), `${JSON.stringify(list, null, 2)}\n`);
  return parts;
}

/** buildFiles で作っておいたものを読む。 */
export async function readScripts(folder: string): Promise<Scripts> {
  const { scripts } = JSON.parse(await readFile(join(folder, LIST), 'utf8')) as FileList;
  return gather((name) => readFile(placeOf(folder, scripts[name]), 'utf8'));
}

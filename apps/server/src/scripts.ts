import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Part } from '@game-api/api';
import { approveFiles } from '@game-api/approve';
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
  return gather((name) => bundle(ENTRIES[name], minify));
}

async function bundle(entry: string, minify: boolean): Promise<string> {
  const { build } = await import('esbuild');
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL(entry, root))],
    ...{ bundle: true, write: false, minify, format: 'iife', target: 'es2022' },
    // 近くの tsconfig.json を読ませない。イメージには入れないので、作る場所で中身が変わってしまう。
    tsconfigRaw: { compilerOptions: { strict: true } },
  });
  const [file] = outputFiles;
  if (!file) throw new Error(`${entry} をまとめられませんでした`);
  return file.text;
}

const scriptParts = (scripts: Scripts): Record<Name, Part> => ({
  sdk: sdkPart(scripts.sdk),
  window: windowParts(scripts.window).script,
  console: consoleParts(scripts.console).script,
  account: accountParts(scripts.account).script,
  ops: operatorParts(scripts.ops).script,
});

/** 前に置く配信網や倉庫から、サーバーの代わりに配れるファイル。sdk.js には鍵と日付が入るので、サーバーが配る。 */
export const staticParts = (scripts: Scripts): Part[] => [
  ...Object.entries(scriptParts(scripts)).flatMap(([name, part]) => (name === 'sdk' ? [] : part)),
  windowParts(scripts.window).style,
  consoleParts(scripts.console).style,
  operatorParts(scripts.ops).style,
];

const APPROVE = 'apps/approve/src/browser.ts';

/** 運営が振込を承認する画面のファイル。サーバーは配らず、別の住所に、動かないファイルとして置く。 */
export async function bundleApproval({ minify = true } = {}): Promise<
  ReturnType<typeof approveFiles>
> {
  const styles = ['@game-api/console/style.css', '@game-api/approve/style.css'];
  const texts = await Promise.all(
    styles.map((name) => readFile(fileURLToPath(import.meta.resolve(name)), 'utf8')),
  );
  return approveFiles(await bundle(APPROVE, minify), texts.join('\n'));
}

/** 作っておいたものの一覧。files は住所と付けるヘッダー、scripts は画面ごとのスクリプトの、folder の中の場所。 */
interface FileList {
  scripts: Record<Name, string>;
  files: Pick<Part, 'path' | 'headers'>[];
}
const LIST = 'files.json';
/** 鍵と日付を入れる前の SDK。このままでは配れない。 */
const SDK_FILE = 'sdk.js';
/** 承認の画面。index.html の中の運営の画面の住所は、置くときに入れる。 */
export const APPROVE_FOLDER = 'approve';

/** 出す前に組み立てて、folder に置く。files の下を、そのまま同じ住所で配れる。 */
export async function buildFiles(folder: string): Promise<Part[]> {
  const scripts = await bundleScripts();
  const parts = staticParts(scripts);
  const own = scriptParts(scripts);
  const places = Object.fromEntries(
    names.map((name) => [name, name === 'sdk' ? SDK_FILE : join('files', own[name].path)]),
  ) as FileList['scripts'];
  const write = async (place: string, body: Part['body']) => {
    await mkdir(dirname(join(folder, place)), { recursive: true });
    await writeFile(join(folder, place), body);
  };
  for (const { path, body } of parts) await write(join('files', path), body);
  await write(SDK_FILE, scripts.sdk);
  for (const [name, { body }] of Object.entries(await bundleApproval()))
    await write(join(APPROVE_FOLDER, name), body);
  const list: FileList = {
    scripts: places,
    files: parts.map(({ path, headers }) => ({ path, headers })),
  };
  // 途中で止まったものを、できあがりと読み違えないように、一覧は最後に書く。
  await writeFile(join(folder, LIST), `${JSON.stringify(list, null, 2)}\n`);
  return parts;
}

/** buildFiles で作っておいたものを読む。 */
export async function readScripts(folder: string): Promise<Scripts> {
  const { scripts } = JSON.parse(await readFile(join(folder, LIST), 'utf8')) as FileList;
  return gather((name) => readFile(join(folder, scripts[name]), 'utf8'));
}

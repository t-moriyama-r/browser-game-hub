import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Plugin } from 'esbuild';
import { buildFiles } from './scripts.ts';

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** 1つにまとめられず、そのまま隣に置く部品。どちらも、自分のフォルダの中のファイルを探しに行く。 */
const BESIDE = {
  esbuild: '../package.json',
  'playwright-core': '../../../packages/checks/package.json',
};
/** Lambda の機械。esbuild には、機械ごとの実行ファイルが要る。 */
const MACHINE = '@esbuild/linux-x64';

const READ_STYLE =
  /readFileSync\(\s*(?:new URL\('([\w.-]+)', import\.meta\.url\)|fileURLToPath\(import\.meta\.resolve\('([^']+)'\)\)),\s*'utf8',?\s*\)/g;

/** 画面の見た目は、起動のときに隣のファイルから読む。まとめると隣ではなくなるので、中身を書き込んでおく。 */
const styles: Plugin = {
  name: 'styles',
  setup(build) {
    build.onLoad({ filter: /apps\/\w+\/src\/server\.ts$/ }, async ({ path }) => {
      let contents = await readFile(path, 'utf8');
      for (const [call, near, named] of contents.matchAll(READ_STYLE)) {
        const url = near ? new URL(near, pathToFileURL(path)) : import.meta.resolve(named ?? '');
        const style = await readFile(fileURLToPath(url), 'utf8');
        contents = contents.replace(call, () => JSON.stringify(style));
      }
      if (contents.includes('import.meta'))
        throw new Error(`${path}: まとめると読めなくなるファイルがあります`);
      return { contents, loader: 'ts' };
    });
  },
};

/**
 * Lambda に置くひとそろいを folder に作る。
 *   app/index.mjs   web、jobs、sweep、command の入口
 *   migrations/     データベースの形を変える SQL
 *   built/          画面の部品。built/files の下は、ファイルの倉庫にも置く
 *   node_modules/   まとめられない部品
 */
export async function buildLambda(folder: string): Promise<void> {
  const { build } = await import('esbuild');
  await build({
    entryPoints: [at('lambda-main.ts')],
    outfile: join(folder, 'app/index.mjs'),
    ...{ bundle: true, platform: 'node', format: 'esm', target: 'node22', minifySyntax: true },
    external: [...Object.keys(BESIDE), 'pg-native'],
    plugins: [styles],
    // require で読む古い書き方の部品が、Node のもとからある部品を読めるようにする。
    banner: {
      js: "import { createRequire as makeRequire } from 'node:module'; const require = makeRequire(import.meta.url);",
    },
    logLevel: 'error',
  });
  await cp(at('../../../packages/db/migrations'), join(folder, 'migrations'), { recursive: true });
  await buildFiles(join(folder, 'built'));
  const copy = async (name: string, resolve: NodeJS.Require['resolve']) => {
    const from = dirname(resolve(`${name}/package.json`));
    await cp(from, join(folder, 'node_modules', name), { recursive: true, dereference: true });
    return from;
  };
  for (const [name, user] of Object.entries(BESIDE))
    await copy(name, createRequire(at(user)).resolve);
  const esbuild = createRequire(createRequire(import.meta.url).resolve('esbuild/package.json'));
  try {
    await copy(MACHINE, esbuild.resolve);
  } catch {
    throw new Error(`${MACHINE} がありません。Linux(x64)の上で作ってください`);
  }
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'package.json'), '{ "type": "module" }\n');
}

/**
 * 過去のすべてのコミットに、鍵の形をした文字や `.env` のファイルが残っていないかを確かめる。CI から使う。
 * 足したあとで消した鍵も、履歴を開けば読める。取り込む前に見つければ、公開の履歴に残さずに済む。
 * 使い方: node scripts/check-keys.ts [<調べるフォルダ>]
 * 値は出さず、場所と種類だけを出す。
 * 見本の文字が当たったときは、scripts/known-samples.json に「中身の番号」とわけを書くと通る。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { findKeys } from './keys.ts';

const LF = 0x0a;

/** 値の入った設定を置くファイル。見本は、名前だけで値が空なので置いてよい。 */
export const isSettingsFile = (path: string): boolean => /(^|\/)\.env(?!\.example$)/.test(path);

/** いまの場所とタグからたどれる、すべてのコミットを調べる。見つけた場所と種類を返す。 */
export function keysInHistory(
  folder: string,
  samples: Record<string, string> = {},
): { commits: number; found: string[] } {
  const git = (args: string[], input?: string) =>
    execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
      ...{ cwd: folder, input, maxBuffer: 2 ** 31 - 1 },
    });
  // 一部だけを取り出した所では、調べていないコミットがあるのに通ってしまう。
  if (git(['rev-parse', '--is-shallow-repository']).toString().trim() !== 'false') {
    throw new Error('履歴の一部しかありません。すべてのコミットを取り出してください');
  }

  const from = ['HEAD', '--tags'];
  /** 番号ごとの、最初に見つけた場所。コミットとタグには場所がない。 */
  const places = new Map<string, string>();
  const paths = new Set<string>();
  for (const line of git(['rev-list', '--objects', ...from])
    .toString()
    .split('\n')) {
    if (!line) continue;
    // 名前にはどんな文字も入るので、最初の空白だけで分ける。
    const [id = ''] = line.split(' ', 1);
    const path = line.slice(id.length + 1);
    places.set(id, path);
    if (path) paths.add(path);
  }
  // 同じ中身のファイルは、番号が1つになる。名前は、すべてのコミットの一覧から別に集める。
  const names = git(['log', '--format=', '--name-only', '-z', '--diff-merges=separate', ...from]);
  for (const path of names.toString().split('\0')) if (path) paths.add(path.trim());

  // 名前に鍵が入っていれば、記録にも出さない。
  const shown = (path: string) => (findKeys(path).length > 0 ? '(名前は伏せる)' : path);
  const found = [...paths].flatMap((path) => [
    ...findKeys(path).map((key) => `ファイルの名前: ${key}`),
    ...(isSettingsFile(path) ? [`${shown(path)}: 設定のファイル`] : []),
  ]);
  let [commits, read] = [0, 0];
  const all = git(['cat-file', '--batch'], [...places.keys()].join('\n') + '\n');
  // 「番号 種類 長さ」の行、中身、改行が、頼んだ順に並ぶ。
  for (let at = 0; at < all.length;) {
    const end = all.indexOf(LF, at);
    const [id = '', kind = '', size = ''] = all.toString('latin1', at, end).split(' ');
    const [start, stop] = [end + 1, end + 1 + Number(size)];
    if (!places.has(id) || !Number.isInteger(stop)) throw new Error('履歴を読めません');
    at = stop + 1;
    read += 1;
    if (kind === 'commit') commits += 1;
    if (kind === 'tree' || samples[id]?.trim()) continue;
    const notes: Record<string, string> = { commit: 'コミットの説明', tag: 'タグの説明' };
    const where = notes[kind] ?? shown(places.get(id) ?? '');
    for (const key of findKeys(all.toString('latin1', start, stop))) {
      found.push(`${where} (${id}): ${key}`);
    }
  }
  if (read !== places.size) throw new Error('履歴を最後まで読めません');
  return { commits, found };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const samples = JSON.parse(
    readFileSync(new URL('known-samples.json', import.meta.url), 'utf8'),
  ) as Record<string, string>;
  const { commits, found } = keysInHistory(process.argv[2] ?? process.cwd(), samples);
  if (found.length > 0) {
    console.error(found.join('\n'));
    console.error(
      '\n本物の鍵なら、先にその鍵を無効にしてください。消すコミットを足しても残ります。',
    );
    process.exit(1);
  }
  console.log(`✓ ${commits} 件のコミットに、鍵の形をした文字はありません`);
}

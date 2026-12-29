/**
 * pnpm-lock.yaml に新しく入った部品が、公開から決めた日数たっているかを確かめる。CI から使う。
 * 使い方: node scripts/check-ages.ts <比べる元の pnpm-lock.yaml>
 * 急ぎの弱点の直しは、scripts/early-packages.json に「名前@版」とわけを書くと通る。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DAY = 24 * 60 * 60 * 1000;
export const WAIT_DAYS = 3;

type Tree = Map<string, Tree | string>;

const QUOTED = "'(?:[^']|'')*'";
/** かっこの中の、1つずつの項目。引用符は、項目の先頭でだけ始まる。途中の ' は、pnpm ではただの文字になる。 */
const NAME = `(?:${QUOTED}|[\\w.-]+)`;
const ONE = `(?:${QUOTED}|[\\w.^~*<>=!][^{}[\\]'"#,:]*)`;
/** pnpm が書く、1行で閉じる値。引用符やかっこが次の行に続くと、pnpm と読み方がずれる。 */
const VALUE = [
  QUOTED,
  `\\{(?:${NAME}: ${ONE}(?:, ${NAME}: ${ONE})*)?\\}`,
  `\\[(?:${ONE}(?:, ${ONE})*)?\\]`,
  '[\\w.^~](?:(?! #|: ).)*',
].join('|');
const LINE = new RegExp(`^((?: {2})*)(${QUOTED}|[\\w.][^\\s:'"#]*):(?: (${VALUE}))?$`);
const ITEM = /^ {6}- (?:'[@\w./-]+'|[\w./-]+)$/;

/**
 * ロックファイルを読む。YAML のうち、pnpm がいつも書く形だけを読み、ほかの書き方は断る。
 * 読み方が pnpm と少しでも違うと、確かめていない部品を隠せる。
 */
function read(lock: string): Tree {
  const top: Tree = new Map();
  /** いま書いている所の、外側から順の入れ物。 */
  let open = [top];
  for (const line of lock.split('\n')) {
    if (line === '' || ITEM.test(line)) continue;
    const [, indent = '', key = '', value] = LINE.exec(line) ?? [];
    const depth = indent.length / 2;
    const parent = open[depth];
    const name = key.replace(/^'(.*)'$/, '$1');
    if (!key || !parent || parent.has(name) || /[^ -~]/.test(line)) {
      throw new Error(`ロックファイルに読めない行があります: ${line}`);
    }
    const child: Tree = new Map();
    parent.set(name, value ?? child);
    open = [...open.slice(0, depth + 1), ...(value === undefined ? [child] : [])];
  }
  return top;
}

const PARTS = ['lockfileVersion', 'settings', 'importers', 'packages', 'snapshots'];
const ABOUT = [
  ...['resolution', 'engines', 'cpu', 'os', 'libc', 'hasBin', 'deprecated'],
  ...['peerDependencies', 'peerDependenciesMeta', 'bundledDependencies'],
];
const LINKS = ['dependencies', 'optionalDependencies', 'transitivePeerDependencies', 'optional'];

/**
 * ロックファイルにある部品の「名前@版」と、中身から決まる値。
 * 版を書き換える項目や、npm の置き場以外から取る指定など、知らない書き方があれば断る。
 */
export function packagesIn(lock: string): Map<string, string> {
  const top = read(lock);
  const [version, , , packages, snapshots] = PARTS.map((part) => top.get(part));
  if ([...top.keys()].join() !== PARTS.join() || version !== "'9.0'") {
    throw new Error('ロックファイルの作りが、知っているものと違います');
  }
  const found = new Map<string, string>();
  const entries = (tree: Tree | string | undefined, fields: string[]) => {
    if (!(tree instanceof Map)) throw new Error('ロックファイルに部品の一覧がありません');
    return [...tree].map(([name, about]) => {
      const known = about === '{}' ? new Map<string, never>() : about;
      if (typeof known === 'string' || [...known.keys()].some((key) => !fields.includes(key))) {
        throw new Error(`ロックファイルに、知らない書き方の部品があります: ${name}`);
      }
      return [name, known] as const;
    });
  };
  for (const [name, about] of entries(packages, ABOUT)) {
    const resolution = about.get('resolution') ?? '';
    const text = typeof resolution === 'string' ? resolution : '';
    const [, value = ''] = /^\{integrity: (sha512-[\w+/=]+)\}$/.exec(text) ?? [];
    if (!value || !/^(@[\w.-]+\/)?[\w.-]+@\d+\.\d+\.\d+[\w.+-]*$/.test(name)) {
      throw new Error(`npm の置き場から取ると分からない部品があります: ${name}`);
    }
    found.set(name, value);
  }
  for (const [name] of entries(snapshots, LINKS)) {
    if (!found.has(name.replace(/\(.*$/, ''))) throw new Error(`一覧にない部品があります: ${name}`);
  }
  return found;
}

/** npm の置き場にある、部品の版ごとの、公開した時刻と中身から決まる値。 */
export interface Published {
  time?: Record<string, string>;
  versions?: Record<string, { dist?: { integrity?: string } }>;
}

/** 新しく入ったか中身の替わった部品のうち、入れてはいけないもの。分からないものも入れる。 */
export async function tooNew(
  { before, after, early }: { before: string; after: string; early: Record<string, string> },
  published: (name: string) => Promise<Published>,
  now = Date.now(),
): Promise<string[]> {
  const known = packagesIn(before);
  const found: string[] = [];
  for (const [one, value] of packagesIn(after)) {
    if (known.get(one) === value) continue;
    const at = one.lastIndexOf('@');
    const [name, version] = [one.slice(0, at), one.slice(at + 1)];
    const { time = {}, versions = {} } = await published(name);
    const day = time[version];
    if (versions[version]?.dist?.integrity !== value) {
      found.push(`${one}: 中身が、npm の置き場にあるものと違います`);
    } else if (!early[one]?.trim() && !(Date.parse(day ?? '') <= now - WAIT_DAYS * DAY)) {
      // 分からない時刻は、比べると必ず偽になる。
      found.push(`${one}: ${day ? `公開は ${day}` : '公開した時刻が分かりません'}`);
    }
  }
  return found;
}

const fromRegistry = async (name: string): Promise<Published> => {
  const response = await fetch(`https://registry.npmjs.org/${name.replace('/', '%2f')}`);
  if (!response.ok) throw new Error(`${name} の公開した時刻を取れません: ${response.status}`);
  return (await response.json()) as Published;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [base = ''] = process.argv.slice(2);
  const text = (path: string | URL) => readFileSync(path, 'utf8');
  const found = await tooNew(
    {
      ...{ before: text(base), after: text(new URL('../pnpm-lock.yaml', import.meta.url)) },
      early: JSON.parse(text(new URL('early-packages.json', import.meta.url))) as Record<
        string,
        string
      >,
    },
    fromRegistry,
  );
  if (found.length > 0) {
    console.error(
      `入れられない部品があります。公開から${WAIT_DAYS}日待つか、わけを書いてください\n${found.join('\n')}`,
    );
    process.exit(1);
  }
  console.log(`✓ 新しく入った部品は、どれも公開から${WAIT_DAYS}日たっています`);
}

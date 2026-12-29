/**
 * pnpm-lock.yaml に新しく入った部品が、公開から決めた日数たっているかを確かめる。CI から使う。
 * 使い方: node scripts/check-ages.ts <比べる元の pnpm-lock.yaml>
 * 急ぎの弱点の直しは、scripts/early-packages.json に「名前@版」とわけを書くと通る。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DAY = 24 * 60 * 60 * 1000;
export const WAIT_DAYS = 3;

/**
 * ロックファイルにある部品の「名前@版」と、中身から決まる値。
 * 読み落とした部品は確かめられないので、pnpm が書く決まった形から少しでも外れていれば、読まずに断る。
 * npm の置き場以外から取る部品も、中身の値だけの形にならないので、ここで断る。
 */
export function packagesIn(lock: string): Map<string, string> {
  const [, section, ...others] = lock.split(/^packages:\n/m);
  if (section === undefined || others.length > 0) throw new Error('部品の一覧が1つではありません');
  const [body = '', next = ''] = section.split(/^(?=\S)/m);
  if (!next.startsWith('snapshots:\n')) throw new Error('部品の一覧の終わりが分かりません');
  const found = new Map<string, string>();
  for (const entry of body.split(/^(?= {2}\S)/m)) {
    if (entry.trim() === '') continue;
    const [first = '', second = '', ...rest] = entry.trimEnd().split('\n');
    const [, , name = ''] =
      /^ {2}('?)((?:@[\w.-]+\/)?[\w.-]+@\d+\.\d+\.\d+[\w.+-]*)\1:$/.exec(first) ?? [];
    const [, value = ''] = /^ {4}resolution: \{integrity: (sha512-[\w+/=]+)\}$/.exec(second) ?? [];
    const isPlain = rest.every((line) => /^ {4}(?!resolution\b)[a-zA-Z]+:|^ {6}/.test(line));
    if (!name || !value || !isPlain || found.has(name))
      throw new Error(`読めない部品があります: ${first.trim()}`);
    found.set(name, value);
  }
  if (found.size === 0) throw new Error('部品が1つもありません');
  return found;
}

/** 部品の、版ごとの公開した時刻。 */
type Published = (name: string) => Promise<Record<string, string>>;

/** 新しく入ったのに、まだ待ち終わっていない部品。公開した時刻が分からないものも入れる。 */
export async function tooNew(
  { before, after, early }: { before: string; after: string; early: Record<string, string> },
  published: Published,
  now = Date.now(),
): Promise<string[]> {
  const known = packagesIn(before);
  const found: string[] = [];
  for (const [one, value] of packagesIn(after)) {
    if (known.get(one) === value) continue;
    if (known.has(one)) {
      found.push(`${one}: 同じ版なのに、中身が替わっています`);
      continue;
    }
    if (early[one]?.trim()) continue;
    const at = one.lastIndexOf('@');
    const time = (await published(one.slice(0, at)))[one.slice(at + 1)];
    // 分からない時刻は、比べると必ず偽になる。
    if (!(Date.parse(time ?? '') <= now - WAIT_DAYS * DAY)) {
      found.push(`${one}: ${time ? `公開は ${time}` : '公開した時刻が分かりません'}`);
    }
  }
  return found;
}

const fromRegistry: Published = async (name) => {
  const response = await fetch(`https://registry.npmjs.org/${name.replace('/', '%2f')}`);
  if (!response.ok) throw new Error(`${name} の公開した時刻を取れません: ${response.status}`);
  return ((await response.json()) as { time?: Record<string, string> }).time ?? {};
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [base = ''] = process.argv.slice(2);
  const read = (path: string | URL) => readFileSync(path, 'utf8');
  const found = await tooNew(
    {
      ...{ before: read(base), after: read(new URL('../pnpm-lock.yaml', import.meta.url)) },
      early: JSON.parse(read(new URL('early-packages.json', import.meta.url))) as Record<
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

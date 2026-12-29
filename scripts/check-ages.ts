/**
 * pnpm-lock.yaml に新しく入った部品が、公開から決めた日数たっているかを確かめる。CI から使う。
 * 使い方: node scripts/check-ages.ts <比べる元の pnpm-lock.yaml>
 * 急ぎの弱点の直しは、scripts/early-packages.json に「名前@版」とわけを書くと通る。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DAY = 24 * 60 * 60 * 1000;
export const WAIT_DAYS = 3;

/** ロックファイルにある、部品の「名前@版」のすべて。 */
export function packagesIn(lock: string): Set<string> {
  const [, section = ''] = /^packages:\n([\s\S]*?)(?=^\S)/m.exec(`${lock}\nend:`) ?? [];
  const names = [...section.matchAll(/^ {2}'?([^\s'][^\n']*?)'?:$/gm)];
  return new Set(names.map(([, name = '']) => name));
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
  const added = [...packagesIn(after)].filter((one) => !known.has(one));
  const found: string[] = [];
  for (const one of added) {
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
    console.error(`公開から${WAIT_DAYS}日たっていない部品があります\n${found.join('\n')}`);
    process.exit(1);
  }
  console.log(`✓ 新しく入った部品は、どれも公開から${WAIT_DAYS}日たっています`);
}

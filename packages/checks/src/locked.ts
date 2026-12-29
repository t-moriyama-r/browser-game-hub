import { LOCKED, lockedItemOf, openedType, openLocked } from '@game-api/contracts/locked';
import type { FetchedFile, FetchFile } from './files.ts';

/**
 * 守ったファイルを、持っている品の鍵で開く。
 * not_owned は持っていない品のもの、broken は開けないもの、null はファイルがないとき。
 */
export type OpenFile = (
  url: string,
  owned: string[],
) => Promise<FetchedFile | 'not_owned' | 'broken' | null>;

/** 品の ID ごとの鍵。 */
export type LockedKeys = ReadonlyMap<string, string>;

/** 1つの確認で覚えておく、守る前のファイルの数と、名前の長さ。名前はゲームのページが決めるので、限りを付ける。 */
const MAX_EXPOSED = 20;
const MAX_PATH = 200;

/** 鍵はここだけで使う。ゲームを動かす側には、開いた中身だけを渡す。 */
export function lockedFiles(
  { fetchFile, peek }: { fetchFile: FetchFile; peek: FetchFile },
  { page, keys }: { page: string; keys: LockedKeys },
) {
  /** 品の ID ごとの、守る前のまま公開されているファイルの場所。 */
  const exposed = new Map<string, Set<string>>();
  const looked = new Set<string>();
  const openFile: OpenFile = async (asked, owned) => {
    const file = await fetchFile(asked);
    if (!file) return null;
    const item = lockedItemOf(file.body);
    if (item === null) return 'broken';
    if (!owned.includes(item)) return 'not_owned';
    const body = await open(file, keys.get(item));
    if (!body) return 'broken';
    const { origin, pathname } = new URL(asked);
    const path = pathname.slice(0, -LOCKED.length);
    const isNamed = pathname.endsWith(LOCKED) && path.length <= MAX_PATH;
    if (isNamed && origin === new URL(page).origin && !looked.has(path)) {
      looked.add(path);
      if (await isSame(peek, `${origin}${path}`, body)) {
        exposed.set(item, (exposed.get(item) ?? new Set()).add(path));
      }
    }
    return { body, contentType: openedType(path) ?? 'application/octet-stream' };
  };
  return {
    openFile,
    exposedFor: (items: { id: string }[]) =>
      items.flatMap(({ id }) => [...(exposed.get(id) ?? [])]).slice(0, MAX_EXPOSED),
  };
}

/** paths のうち、いまも守る前の中身が公開されているもの。つながらないだけなら、残っているものとする。 */
export async function stillExposed(
  paths: string[],
  { page, keys, fetchFile }: { page: string; keys: LockedKeys; fetchFile: FetchFile },
): Promise<string[]> {
  const { origin } = new URL(page);
  const isLeft = async (path: string) => {
    try {
      const locked = await fetchFile(`${origin}${path}${LOCKED}`);
      const body = locked && (await open(locked, keys.get(lockedItemOf(locked.body) ?? '')));
      return body !== null && (await isSame(fetchFile, `${origin}${path}`, body));
    } catch {
      return true;
    }
  };
  const left = [];
  for (const path of paths) if (await isLeft(path)) left.push(path);
  return left;
}

const open = async ({ body }: FetchedFile, key: string | undefined) =>
  key === undefined ? null : openLocked(new Uint8Array(body), key).catch(() => null);

/** 中身まで同じか。ないファイルの代わりに、ふつうのページを返す置き場所もある。 */
const isSame = async (fetchFile: FetchFile, url: string, content: Uint8Array) => {
  const plain = await fetchFile(url);
  return plain !== null && Buffer.compare(plain.body, content) === 0;
};

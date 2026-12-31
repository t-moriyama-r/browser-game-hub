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

/** 1つの品で覚えておくファイルの数と、名前の長さ。名前はゲームのページが決めるので、限りを付ける。 */
const MAX_FILES = 20;
const MAX_PATH = 200;

/** 鍵はここだけで使う。ゲームを動かす側には、開いた中身だけを渡す。 */
export function lockedFiles(
  fetchFile: FetchFile,
  { page, keys }: { page: string; keys: LockedKeys },
) {
  /** 品の ID ごとの、ゲームが読んだファイルの場所。守る前の名前で覚える。開けなかったものも、見張るために覚える。 */
  const asked = new Map<string, Set<string>>();
  /** いまの鍵で開けなかったファイルのある品の ID。ほかのサイトに置いたファイルも数える。 */
  const closed = new Set<string>();
  /** そのうち、場所を覚えたもの。 */
  const closedPaths = new Set<string>();
  /** 何度頼まれても、開くのは1回だけにする。 */
  const contents = new Map<string, Promise<FetchedFile | 'broken'>>();
  const contentOf = async (url: string, item: string, file: FetchedFile) => {
    const { origin, pathname } = new URL(url);
    const path = pathname.slice(0, -LOCKED.length);
    const isNamed = pathname.endsWith(LOCKED) && path.length <= MAX_PATH;
    if (isNamed && origin === new URL(page).origin) {
      asked.set(item, (asked.get(item) ?? new Set()).add(path));
    }
    const body = await open(file, keys.get(item));
    if (!body) {
      closed.add(item);
      closedPaths.add(path);
      return 'broken';
    }
    return { body, contentType: openedType(path) ?? 'application/octet-stream' };
  };
  const openFile: OpenFile = async (url, owned) => {
    const file = await fetchFile(url);
    if (!file) return null;
    const item = lockedItemOf(file.body);
    if (item === null) return 'broken';
    if (!owned.includes(item)) return 'not_owned';
    const content = contents.get(url) ?? contentOf(url, item, file);
    contents.set(url, content);
    return content;
  };
  return {
    openFile,
    askedFor: (items: { id: string }[]) => {
      const locked = items.flatMap(({ id }) => [...(asked.get(id) ?? [])]).slice(0, MAX_FILES);
      return {
        locked,
        unopened: locked.filter((path) => closedPaths.has(path)),
        isAllOpened: !items.some(({ id }) => closed.has(id)),
      };
    },
  };
}

/** 守ったファイルを、公開中の場所で見た結果。分からなかったことは null。 */
export interface LockedLook {
  /** 守る前の中身も、同じ場所に公開されたままか。 */
  isLeftOpen: boolean | null;
  /** いまの鍵で開かないか。 */
  isClosed: boolean | null;
  /** どの品のファイルか。 */
  item: string | null;
}

export async function lookAtLocked(
  path: string,
  { page, keys, fetchFile }: { page: string; keys: LockedKeys; fetchFile: FetchFile },
): Promise<LockedLook> {
  const { origin } = new URL(page);
  const unseen = { isLeftOpen: null, isClosed: null, item: null };
  const locked = await fetchFile(`${origin}${path}${LOCKED}`).catch(() => undefined);
  if (locked === undefined) return unseen;
  const item = locked && lockedItemOf(locked.body);
  const key = keys.get(item ?? '');
  if (!locked || key === undefined) return { isLeftOpen: false, isClosed: false, item };
  const body = await open(locked, key);
  const plain = await fetchFile(`${origin}${path}`).catch(() => undefined);
  // 比べる中身がないので、元のファイルがなくなったことだけが分かる。
  if (!body) return { isLeftOpen: plain === null ? false : null, isClosed: true, item };
  // ないファイルの代わりに、ふつうのページを返す置き場所もある。中身まで比べる。
  const isLeftOpen = plain === undefined ? null : !!plain && !Buffer.compare(plain.body, body);
  return { isLeftOpen, isClosed: false, item };
}

/** 一度に取りに行くファイルの数。 */
const AT_ONCE = 5;

/**
 * 守ったファイルが、いまの鍵で開くかをすべて見る。opened は開いた品の ID、closed は開かなかった場所と、その品の ID。
 * failed は、取れなかったか、時間が足りなかった場所。なくなったファイルは、どれにも入れない。
 */
export async function openAll(
  paths: string[],
  {
    page,
    keys,
    fetchFile,
    until,
  }: { page: string; keys: LockedKeys; fetchFile: FetchFile; until: number },
): Promise<{ opened: Set<string>; closed: Map<string, string>; failed: Set<string> }> {
  const { origin } = new URL(page);
  const [opened, closed, failed] = [
    new Set<string>(),
    new Map<string, string>(),
    new Set<string>(),
  ];
  const left = [...paths];
  const look = async () => {
    for (let path = left.pop(); path !== undefined; path = left.pop()) {
      const file =
        Date.now() > until
          ? undefined
          : await fetchFile(`${origin}${path}${LOCKED}`).catch(() => undefined);
      if (file === undefined) failed.add(path);
      const item = file ? lockedItemOf(file.body) : null;
      if (!file || item === null) continue;
      if (await open(file, keys.get(item))) opened.add(item);
      else closed.set(path, item);
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, look));
  return { opened, closed, failed };
}

const open = async ({ body }: FetchedFile, key: string | undefined) =>
  key === undefined ? null : openLocked(new Uint8Array(body), key).catch(() => null);

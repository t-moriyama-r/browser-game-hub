import { createHash } from 'node:crypto';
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
export const MAX_FILES = 20;
export const MAX_PATH = 200;

/** 品を持っているときだけゲームが読む、同じサイトのファイル。中身が変わったら、確かめ直す。 */
export interface PaidFile {
  /** サイトの中の場所。守ったファイルなら、守ったあとの名前。 */
  path: string;
  /** 中身から作った値。守ったファイルは、開いた中身から作るので、同じ中身を守り直しても変わらない。 */
  sum: string;
  /** 守ったファイルなら、その品の ID。 */
  item: string | null;
}

/** 見張っている場所が、頼まれた場所と同じか。`?` より後ろを除いて覚えたものは、何が付いていても同じとみなす。 */
export const isSamePath = (watched: string, asked: string): boolean =>
  watched === asked || (!watched.includes('?') && asked.split('?')[0] === watched);

const sumOf = (body: Uint8Array) => createHash('sha256').update(body).digest('hex');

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
  /** 開いた中身から作った値。場所ごと。 */
  const sums = new Map<string, string>();
  /** 品を持って頼んだのに、中身を渡せなかった場所。守ったあとの名前。 */
  const lost = new Set<string>();
  /** 通信に失敗して、分からなかった場所。 */
  const unread = new Set<string>();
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
    sums.set(path, sumOf(body));
    return { body, contentType: openedType(path) ?? 'application/octet-stream' };
  };
  const load: OpenFile = async (url, owned) => {
    const file = await fetchFile(url);
    if (!file) return null;
    const item = lockedItemOf(file.body);
    if (item === null) return 'broken';
    if (!owned.includes(item)) return 'not_owned';
    const content = contents.get(url) ?? contentOf(url, item, file);
    contents.set(url, content);
    return content;
  };
  const openFile: OpenFile = async (url, owned) => {
    const opened = await load(url, owned).catch((error: unknown) => {
      unread.add(new URL(url).pathname);
      throw error;
    });
    const isGiven = opened !== null && typeof opened !== 'string';
    if (!isGiven && owned.length > 0) lost.add(new URL(url).pathname);
    return opened;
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
    /** 開いたファイルと、その中身から作った値。 */
    paidFor: (items: { id: string }[]) =>
      items.flatMap(({ id }) =>
        [...(asked.get(id) ?? [])].flatMap((path): PaidFile[] => {
          const sum = sums.get(path);
          return sum === undefined ? [] : [{ path: `${path}${LOCKED}`, sum, item: id }];
        }),
      ),
    /** 1度でも開けた場所は、渡せている。ほかの品だけを持つ回に頼んだだけ。 */
    lost: () => [...lost].filter((path) => !sums.has(path.slice(0, -LOCKED.length))),
    unread: () => [...unread],
  };
}

/** 守ったファイルを、公開中の場所で見た結果。分からなかったことは null。 */
export interface LockedLook {
  /** 守る前の中身も、同じ場所に公開されたままか。 */
  isLeftOpen: boolean | null;
  /** いまの鍵で開かないか。 */
  isClosed: boolean | null;
  /** ファイルがないか、守ったファイルの形をしていないか。 */
  isMissing: boolean | null;
  /** どの品のファイルか。 */
  item: string | null;
  /** 開いた中身から作った値。開かなければ null。 */
  sum: string | null;
}

export async function lookAtLocked(
  path: string,
  { page, keys, fetchFile }: { page: string; keys: LockedKeys; fetchFile: FetchFile },
): Promise<LockedLook> {
  const { origin } = new URL(page);
  const unseen = { isLeftOpen: null, isClosed: null, isMissing: null, item: null, sum: null };
  const locked = await fetchFile(`${origin}${path}${LOCKED}`).catch(() => undefined);
  if (locked === undefined) return unseen;
  const item = locked && lockedItemOf(locked.body);
  const key = keys.get(item ?? '');
  const isMissing = item === null;
  if (!locked || key === undefined) {
    return { isLeftOpen: false, isClosed: false, isMissing, item, sum: null };
  }
  const body = await open(locked, key);
  const plain = await fetchFile(`${origin}${path}`).catch(() => undefined);
  // 比べる中身がないので、元のファイルがなくなったことだけが分かる。
  if (!body) {
    const isLeftOpen = plain === null ? false : null;
    return { isLeftOpen, isClosed: true, isMissing, item, sum: null };
  }
  // ないファイルの代わりに、ふつうのページを返す置き場所もある。中身まで比べる。
  const isLeftOpen = plain === undefined ? null : !!plain && !Buffer.compare(plain.body, body);
  return { isLeftOpen, isClosed: false, isMissing, item, sum: sumOf(body) };
}

const PAGE_NAME = /(\/|\.html?)$/i;

/**
 * 守っていないファイルを見る。なければ null、分からなければ undefined。
 * ないファイルの代わりに、ふつうのページを返す置き場所もあるので、ページが返ったら、ないとみなす。
 */
export async function lookAtPlain(
  path: string,
  { page, fetchFile }: { page: string; fetchFile: FetchFile },
): Promise<string | null | undefined> {
  const url = new URL(path, page);
  const file = await fetchFile(url.href).catch(() => undefined);
  if (!file) return file;
  const isPage = /^text\/html\b/i.test(file.contentType) && !PAGE_NAME.test(url.pathname);
  return isPage ? null : sumOf(file.body);
}

/** 持っているときだけ頼んだファイルを、守っていない有料のファイルとして覚える。 */
export async function plainPaid(
  { having, without }: { having: string[]; without: string[] },
  { page, known, fetchFile }: { page: string; known: string[]; fetchFile: FetchFile },
): Promise<{ paid: PaidFile[]; lost: string[]; unread: string[] }> {
  const { origin } = new URL(page);
  const usual = new Set([...without, ...known]);
  const paths = [...new Set(having.filter((url) => !usual.has(url)))].flatMap((url) => {
    const { origin: from, pathname, search } = new URL(url);
    const path = `${pathname}${search}`;
    const isOurs = from === origin && !pathname.endsWith(LOCKED) && path.length <= MAX_PATH;
    return isOurs ? [path] : [];
  });
  const paid = new Map<string, PaidFile>();
  const [lost, unread]: [string[], string[]] = [[], []];
  const look = (path: string) => lookAtPlain(path, { page, fetchFile });
  for (const path of paths.slice(0, MAX_FILES)) {
    const sum = await look(path);
    if (sum === null) lost.push(path);
    else if (sum === undefined) unread.push(path);
    else {
      // `?v=` のように毎回変わる印は、なくても同じ中身なら、除いて覚える。
      const [plain = path] = path.split('?');
      const name = plain === path || (await look(plain)) !== sum ? path : plain;
      paid.set(name, { path: name, sum, item: null });
    }
  }
  return { paid: [...paid.values()], lost, unread };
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

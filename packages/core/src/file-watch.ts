import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { schema, type Database, type Transaction, type WatchedFile } from '@game-api/db';
import type { Steps } from '@game-api/checks';
import type { FileWaits } from './context.ts';

const { fileWatches } = schema;

export type Watch = typeof fileWatches.$inferSelect;

/** ファイルが渡せないか、使えないものに替わったので止めた。同じ中身が戻れば、また売る。 */
export const FILES_MISSING = 'files_missing';
/** 売りながら人に回すわけ。ファイルが取れないままか、変わったあと自動では決められない。 */
export const FILES_UNSEEN = 'files_unseen';
export const FILES_CHANGED = 'files_changed';
/** 前に買った人へ渡せないまま、商品の内容が変わったので、人に回すわけ。 */
export const FILES_LEFT = 'files_left';
export const isAboutFiles = (cause: string | null): boolean =>
  cause === FILES_UNSEEN || cause === FILES_CHANGED;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const defaultWaits: FileWaits = {
  ...{ again: 10 * MINUTE, stopped: [HOUR, 6 * HOUR, 24 * HOUR] },
  ...{ notice: 24 * HOUR, unseen: 72 * HOUR },
};

/** same は前と同じ中身、other は違う中身、gone は渡せないと分かった、unseen は取れなくて分からない。 */
type State = NonNullable<WatchedFile['last']>['state'];
export interface FileLook {
  file: WatchedFile;
  state: State;
  sum: string | null;
}

/** 見た結果。sum は、なければ null、取れなければ undefined。 */
export function lookedAt(file: WatchedFile, sum: string | null | undefined, now: Date): FileLook {
  const state =
    sum === undefined ? 'unseen' : sum === null ? 'gone' : sum === file.sum ? 'same' : 'other';
  const seen = { state, sum: sum ?? null } as const;
  return { file: { ...file, last: { at: now.toISOString(), ...seen } }, ...seen };
}

/** 時間が足りずに、今回は見ていない。前に見た様子のままとみなす。それも古ければ、分からない。 */
export function notLookedAt(file: WatchedFile, okAt: Date, now: Date, waits: FileWaits): FileLook {
  const last = file.last ?? { at: okAt.toISOString(), state: 'same' as const, sum: file.sum };
  const isOld = now.getTime() - Date.parse(last.at) >= waits.unseen;
  return isOld
    ? { file, state: 'unseen', sum: null }
    : { file: { ...file, last }, state: last.state, sum: last.sum };
}

/** 最後に見たとき、すべて前と同じ中身だったか。 */
export const wasFine = ({ files }: Watch): boolean =>
  files.every(({ last }) => (last?.state ?? 'same') === 'same');

/** いまの商品の内容に関わるファイル。商品から外した品のファイルは、もう数えない。 */
export const filesFor = (files: WatchedFile[], items: { id: string }[]): WatchedFile[] =>
  files.filter(({ item }) => item === null || items.some(({ id }) => id === item));

/** 見た様子の印。同じ様子なら、ゲームを動かして確かめ直すのは1回でよい。 */
export const markOf = (files: WatchedFile[]) =>
  createHash('sha256')
    .update(
      JSON.stringify(
        files.map(({ path, sum, last }) => [path, last ? (last.sum ?? last.state) : sum]).sort(),
      ),
    )
    .digest('hex');

/** 最後に見た様子のままでよいと、人が決めた。違う中身はそれをもとにし、ないものは、もう見張らない。 */
const asSeen = (files: WatchedFile[]): WatchedFile[] =>
  files.flatMap(({ path, sum, item, last }) =>
    last?.state === 'gone'
      ? []
      : [{ path, item, sum: last?.state === 'other' ? (last.sum ?? sum) : sum }],
  );

/** 人が「売ってよい」と決めたあとの見張り。ないと分かったばかりで、人がまだ知らないファイルは、見張り続ける。 */
export function whenApproved(watch: Watch, isKnown: boolean): Partial<Watch> {
  const has = (state: State) => watch.files.some(({ last }) => last?.state === state);
  const isOpen = has('gone') || (has('unseen') && !isKnown);
  const isNews = watch.stoppedAt === null && markOf(watch.files) !== watch.tried && isOpen;
  if (!isNews) return { ...calm, okAt: new Date(), files: asSeen(watch.files) };
  // 通した中身は、もとにする。
  const files = watch.files.map((file) =>
    file.last?.state === 'other' && file.last.sum !== null
      ? { ...file, sum: file.last.sum, last: { ...file.last, state: 'same' as const } }
      : file,
  );
  return { files, tried: null };
}

/** 運営が売らないと決めたあとで、開発者がファイルを直したか。取れないだけのときは、まだ分からない。 */
export const isMended = (watch: Watch | undefined): boolean =>
  watch !== undefined &&
  watch.refused !== null &&
  watch.files.every(({ last }) => last?.state !== 'unseen') &&
  markOf(watch.files) !== watch.refused;

/** 前に買った人へ渡していたファイルが、すべて元のままあるか。 */
export const isGivenBack = (looks: FileLook[]): boolean =>
  looks.every(({ file, state }) => file.isNew || state === 'same');

export const calm = {
  ...{ goneAt: null, pendingAt: null, tried: null, isWanted: false, nextLookAt: null },
  ...{ stoppedAt: null, countedFrom: null, toldAt: null },
} satisfies Partial<Watch>;

export interface Verdict {
  set: Partial<Watch>;
  /** すべて、確かめたときの中身のまま。 */
  isFine: boolean;
  /** 決められないまま日がたったので、人に回す。 */
  isLate: boolean;
  /** 止めたまま直らないので、買った人に知らせる。 */
  isDue: boolean;
}

const after = (from: Date, ms: number) => new Date(from.getTime() + ms);
/** 予定の時刻に見られなかったとき、見直すまで。止めた品を最初に見直すまでと同じにする。 */
const soon = ({ stopped, again }: FileWaits) => stopped[0] ?? again;

/** サイトは開けているときに、ファイルを見た結果から、次にすることを決める。 */
export function judgeLooks(
  watch: Watch,
  looks: FileLook[],
  {
    isStopped,
    isKnownBad,
    canTry,
    now,
    waits,
  }: {
    isStopped: boolean;
    /** ゲームを動かして、使えないと分かったので止めた。人が見なかっただけのときは false。 */
    isKnownBad: boolean;
    /** 売らないと決まった品は、もう動かさない。前と同じ中身に戻るのを待つ。 */
    canTry: boolean;
    now: Date;
    waits: FileWaits;
  },
): Verdict {
  const has = (state: FileLook['state']) => looks.some((look) => look.state === state);
  const [isGone, isOther, isUnseen] = [has('gone'), has('other'), has('unseen')];
  const isThere = !isGone && !isUnseen;
  const base = { isFine: false, isLate: false, isDue: false };
  const found = markOf(looks.map(({ file }) => file));
  if (isThere && !isOther) {
    const isCalm = !isStopped;
    return { ...base, isFine: true, set: { ...(isCalm ? { ...calm, okAt: now } : {}), found } };
  }
  // 取れないファイルがある間は、中身が替わっただけでは動かさない。取れてから決める。
  const isNews = canTry && found !== watch.tried;
  const isPlayable = isNews && (isGone || !isUnseen);
  if (isStopped) {
    const countedFrom = watch.countedFrom ?? now;
    const isBad = isGone || (isThere && !isNews && isKnownBad);
    const tellAt = after(countedFrom, waits.notice);
    const isDue = isBad && !watch.toldAt && tellAt <= now;
    const mustTell = !watch.toldAt && !isDue;
    const again = mustTell ? [tellAt > now ? tellAt : after(now, soon(waits))] : [];
    const set = {
      ...{ found, countedFrom, ...(isDue ? { toldAt: now } : {}) },
      // 止めたあとは、違う中身に替わったときだけ動かす。
      isWanted: isPlayable && !isGone,
      nextLookAt: nextAfter(watch, waits, now, again),
    };
    return { ...base, isDue, set };
  }
  const pendingAt = isUnseen || isNews ? (watch.pendingAt ?? now) : null;
  const isLate = pendingAt !== null && after(pendingAt, waits.unseen) <= now;
  const goneAt = isGone ? (watch.goneAt ?? now) : null;
  const at = goneAt && after(goneAt, waits.again);
  const isAgain = at === null || at <= now;
  const set = {
    ...{ found, pendingAt, goneAt, isWanted: isPlayable && isAgain },
    nextLookAt: isPlayable && !isAgain ? at : null,
  };
  return { ...base, isLate, set };
}

/** サイトごと落ちている間は、ファイルのことは決めない。知らせるまでの時間は、戻ってから数え直す。 */
export function whileDown(watch: Watch, now: Date, waits: FileWaits): Partial<Watch> {
  if (watch.stoppedAt) {
    return {
      ...(watch.toldAt ? {} : { countedFrom: null }),
      nextLookAt: nextAfter(watch, waits, now),
    };
  }
  if (!watch.goneAt) return { nextLookAt: null };
  // もう一度見るはずだった。しばらく戻らなければ、毎日の見回りに任せる。
  const isSoon = now.getTime() - watch.goneAt.getTime() < waits.notice;
  return isSoon ? { nextLookAt: after(now, soon(waits)) } : { goneAt: null, nextLookAt: null };
}

function nextAfter(
  { stoppedAt }: Watch,
  { stopped }: FileWaits,
  now: Date,
  others: Date[] = [],
): Date | null {
  const planned = stoppedAt ? stopped.map((ms) => after(stoppedAt, ms)) : [];
  const times = [...planned, ...others].filter((at) => at > now).map((at) => at.getTime());
  return times.length > 0 ? new Date(Math.min(...times)) : null;
}

/** いまの様子のまま「動く」とは答えられない品か。 */
export const isUneasy = (watch: Watch | undefined): boolean =>
  watch !== undefined &&
  watch.stoppedAt === null &&
  (watch.goneAt !== null || watch.pendingAt !== null || watch.isWanted || watch.tried !== null);

export const watchOf = (tx: Database | Transaction, productId: string) =>
  tx.query.fileWatches.findFirst({ where: eq(fileWatches.productId, productId) });

/** 確かめたときに読んだファイルと手順を覚え、見張りを始め直す。provenHash と promise は、動くと分かったときのページと商品。 */
export async function startWatch(
  tx: Transaction,
  productId: string,
  {
    steps,
    files,
    ...rest
  }: Pick<Watch, 'files' | 'provenHash' | 'promise'> & {
    steps: Steps | null;
    /** いま動かして使えると分かった品の記録。 */
    runs?: Watch['runs'];
  },
): Promise<void> {
  const values = {
    ...{ ...calm, okAt: new Date(), found: null, refused: null, ...rest },
    files: files.map(({ path, sum, item, last }) => ({ path, sum, item, ...(last && { last }) })),
    ...(steps && { steps }),
  };
  await tx
    .insert(fileWatches)
    .values({ productId, ...values })
    .onConflictDoUpdate({ target: fileWatches.productId, set: values });
}

/** ファイルを渡せるか分からないまま、人が販売を止めた。渡せると分かるまで、売上は振り込まずに待つ。 */
export async function holdForFiles(
  tx: Transaction,
  productId: string,
  { isTold }: { isTold: boolean },
): Promise<void> {
  const watch = await watchOf(tx, productId);
  if (!watch || !isUneasy(watch)) return;
  const at = new Date();
  await setWatch(tx, productId, {
    ...{ stoppedAt: at, isWanted: false, goneAt: null, pendingAt: null },
    ...(isTold ? { toldAt: at } : {}),
  });
}

export const setWatch = (tx: Transaction, productId: string, set: Partial<Watch>) =>
  tx.update(fileWatches).set(set).where(eq(fileWatches.productId, productId));

import { AsyncLocalStorage } from 'node:async_hooks';
import type { ErrandKind, JobQueue } from './queue.ts';

/**
 * あとで片付ける仕事を、もとの処理が済んでから列に入れる。
 * 書いたものが確かに残ってから頼むので、早く取り出されて「何もない」で終わることがない。
 * 列に入れそこねても、仕事そのものはデータベースに残っていて、ときどきの見回りが見つける。
 */
interface Asked {
  queue: JobQueue;
  errands: Map<string, { kind: ErrandKind; at: number }>;
  /** 頼まれても、することがない仕事。 */
  idle: readonly ErrandKind[];
}
const asked = new AsyncLocalStorage<Asked>();

/** 同じ1分のうちの分は、1つにまとめる。 */
const MINUTE = 60_000;

/** この仕事を、at になったらするように頼む。省くと、すぐ。 */
export function askFor(kind: ErrandKind, at: Date = new Date()): void {
  const isLater = at.getTime() > Date.now();
  // 切り上げるので、早すぎることはない。
  const time = isLater ? Math.ceil(at.getTime() / MINUTE) * MINUTE : 0;
  const store = asked.getStore();
  if (!store?.idle.includes(kind)) store?.errands.set(`${kind}:${time}`, { kind, at: time });
}

/**
 * 買えなくなった支払いの画面を、閉じに行くように頼む。
 * 止めたのと同じときに作っている途中の画面は、まだ見えないので、1分後にもう一度見る。
 */
export function askToCloseCheckouts(): void {
  askFor('checkouts');
  askFor('checkouts', new Date(Date.now() + MINUTE));
}

async function send({ queue, errands }: Asked): Promise<void> {
  const list = [...errands.values()];
  errands.clear();
  const now = Date.now();
  await Promise.allSettled(
    list.map(({ kind, at }) =>
      queue.send({ kind, at: new Date(Math.max(at, now)).toISOString() }, Math.max(0, at - now)),
    ),
  );
}

/**
 * ここまでに頼まれた分を、終わりを待たずに列に入れる。何件も順に片付ける長い仕事が、1件ごとに呼ぶ。
 * 書いたものが残ったあとに呼ぶ。トランザクションの中では呼ばない。
 */
export async function sendAsked(): Promise<void> {
  const store = asked.getStore();
  if (store) await send(store);
}

/** work の間に頼まれた分を、終わったあとで列に入れる。途中で失敗しても、そこまでに済んだ分は残っているので、頼む。 */
function during<T>(queue: JobQueue, idle: readonly ErrandKind[], work: () => T): T {
  if (asked.getStore()) return work();
  const store: Asked = { queue, errands: new Map(), idle };
  const result = asked.run(store, work);
  return result instanceof Promise ? (result.finally(() => send(store)) as T) : result;
}

/** 外から呼ばれる入口のすべてで、頼まれた分を列に入れる。 */
export const withErrands = <T extends object>(
  queue: JobQueue,
  entries: T,
  idle: readonly ErrandKind[] = [],
): T =>
  Object.fromEntries(
    Object.entries(entries).map(([name, entry]: [string, unknown]) => [
      name,
      typeof entry === 'function'
        ? (...given: unknown[]) =>
            during(queue, idle, () => (entry as (...g: unknown[]) => unknown)(...given))
        : entry,
    ]),
  ) as T;

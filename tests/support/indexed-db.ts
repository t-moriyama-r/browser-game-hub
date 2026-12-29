/** jsdom にない、保存と暗号の部品を足す。端末の中身は devices に入り、渡した先の画面どうしで分け合う。 */
import { webcrypto } from 'node:crypto';

export type Devices = Map<string, unknown>;

const later = <T>(result: () => T) => {
  const request = { result: undefined as T | undefined } as {
    result: T | undefined;
    onsuccess?: () => void;
    onupgradeneeded?: () => void;
  };
  setTimeout(() => {
    request.result = result();
    request.onupgradeneeded?.();
    request.onsuccess?.();
  });
  return request;
};

/** 前のトランザクションが終わるまで。同じブラウザのタブは、順番に読み書きする。 */
const turns = new WeakMap<Devices, Promise<void>>();

/** 空きのないブラウザ。書けたと答えたあとの、確定のときに取り消す。 */
export const full = new WeakSet<Devices>();

/** 続きの依頼がないまま一巡すると確定する。 */
function transaction(devices: Devices) {
  const own: { oncomplete?: () => void; onabort?: () => void } = {};
  const undo: (() => void)[] = [];
  const before = turns.get(devices) ?? Promise.resolve();
  let finish = () => {};
  turns.set(devices, new Promise((resolve) => (finish = resolve)));
  let waiting = 0;
  let isDone = false;
  const request = <T>(work: () => T) => {
    if (isDone) throw new Error('TransactionInactiveError');
    waiting += 1;
    const asked: { result?: T; onsuccess?: () => void } = {};
    void before.then(() =>
      setTimeout(() => {
        asked.result = work();
        waiting -= 1;
        asked.onsuccess?.();
        setTimeout(() => {
          if (waiting > 0 || isDone) return;
          isDone = true;
          if (undo.length > 0 && full.has(devices)) {
            for (const back of undo) back();
            own.onabort?.();
          } else own.oncomplete?.();
          finish();
        });
      }),
    );
    return asked;
  };
  return Object.assign(own, {
    objectStore: () => ({
      get: (key: string) => request(() => devices.get(key)),
      put: (value: object, key: string) =>
        request(() => {
          const before = devices.get(key);
          undo.push(() => void (before ? devices.set(key, before) : devices.delete(key)));
          devices.set(key, { ...value });
        }),
    }),
  });
}

/** SDK が使う分だけの IndexedDB。blocked なら、保存を止めたブラウザのように、触ると例外になる。 */
const fakeIndexedDB = (devices: Devices) => ({
  open: () =>
    later(() => ({
      createObjectStore: () => undefined,
      close: () => undefined,
      transaction: () => transaction(devices),
    })),
});

export function giveStorage(
  window: { location: Location },
  devices: Devices,
  { blocked = false } = {},
) {
  const { protocol, hostname } = window.location;
  const isSecureContext =
    protocol === 'https:' || hostname === 'localhost' || hostname.endsWith('.localhost');
  Object.assign(window, { isSecureContext, TextEncoder, TextDecoder });
  Object.defineProperty(window, 'crypto', { value: webcrypto });
  Object.defineProperty(window, 'indexedDB', {
    get: () => {
      if (blocked) throw new Error('SecurityError');
      return fakeIndexedDB(devices);
    },
  });
}

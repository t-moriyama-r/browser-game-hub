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

/** SDK が使う分だけの IndexedDB。blocked なら、保存を止めたブラウザのように、触ると例外になる。 */
const fakeIndexedDB = (devices: Devices) => ({
  open: () =>
    later(() => ({
      createObjectStore: () => undefined,
      close: () => undefined,
      transaction: () => ({
        objectStore: () => ({
          get: (key: string) => later(() => devices.get(key)),
          put: (value: object, key: string) => later(() => void devices.set(key, { ...value })),
        }),
      }),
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

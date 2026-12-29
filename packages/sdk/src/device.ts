/**
 * 買った人の端末に残すもの。鍵は、取り出せない形のままブラウザに預けるので、IndexedDB を使う。
 * 保存できない設定のブラウザでは、このページを開いている間だけ覚えておく。
 */
import { holderMessage, type DeviceKey } from '@game-api/contracts';

export interface DeviceRecord {
  keys: CryptoKeyPair;
  /** 購入の証明。 */
  proof?: string | undefined;
  /** 証明を受け取ったときの、この端末の時計。 */
  receivedAt?: number | undefined;
  /** ゲームの公開かサイトの登録が止まっていると断られたときの、この端末の時計。 */
  suspendedAt?: number | undefined;
  /** まだ証明に替えていない、購入画面から受け取ったトークン。 */
  token?: string | undefined;
}

const DATABASE = 'purchase';
const STORE = 'devices';
const SIGNING = { name: 'ECDSA', hash: 'SHA-256' };

const settle = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB'));
  });

export function deviceStore(window: Pick<Window, 'indexedDB'>, gameId: string) {
  let inMemory: DeviceRecord | undefined;

  async function use<T>(work: (store: IDBObjectStore) => Promise<T>): Promise<T> {
    const opening = window.indexedDB.open(DATABASE, 1);
    opening.onupgradeneeded = () => void opening.result.createObjectStore(STORE);
    const database = await settle(opening);
    try {
      return await work(database.transaction(STORE, 'readwrite').objectStore(STORE));
    } finally {
      database.close();
    }
  }

  return {
    async load(): Promise<DeviceRecord | undefined> {
      return (
        inMemory ??
        (await use((store) =>
          settle(store.get(gameId) as IDBRequest<DeviceRecord | undefined>),
        ).catch(() => undefined))
      );
    },

    /** 残せたかを返す。残せなくても、このページの間は使える。 */
    async save(record: DeviceRecord): Promise<boolean> {
      try {
        await use((store) => settle(store.put(record, gameId)));
        inMemory = undefined;
        return true;
      } catch {
        inMemory = record;
        return false;
      }
    },

    /** 初めての端末なら鍵を作る。同じゲームを2つの画面で開いていても、鍵は1つにする。 */
    async create(): Promise<DeviceRecord> {
      const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
        'sign',
        'verify',
      ]);
      const made: DeviceRecord = { keys };
      try {
        return await use(async (store) => {
          const known = await settle(store.get(gameId) as IDBRequest<DeviceRecord | undefined>);
          if (known) return known;
          await settle(store.put(made, gameId));
          return made;
        });
      } catch {
        inMemory ??= made;
        return inMemory;
      }
    },
  };
}

export async function publicKeyOf({ publicKey }: CryptoKeyPair): Promise<DeviceKey> {
  const { x = '', y = '' } = await crypto.subtle.exportKey('jwk', publicKey);
  return { kty: 'EC', crv: 'P-256', x, y };
}

/** 端末の鍵の指紋(RFC 7638)。 */
export async function thumbprintOf({ kty, crv, x, y }: DeviceKey): Promise<string> {
  const text = JSON.stringify({ crv, kty, x, y });
  return toBase64Url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

export async function signWith({ privateKey }: CryptoKeyPair, tokenOrProof: string) {
  return toBase64Url(await crypto.subtle.sign(SIGNING, privateKey, holderMessage(tokenOrProof)));
}

/** 公開鍵だけをほかの端末から写して、別の鍵と組にしたものではないか。 */
export async function isPair({ privateKey, publicKey }: CryptoKeyPair): Promise<boolean> {
  const text = crypto.getRandomValues(new Uint8Array(16));
  const signature = await crypto.subtle.sign(SIGNING, privateKey, text);
  return crypto.subtle.verify(SIGNING, publicKey, signature, text);
}

function toBase64Url(bytes: ArrayBuffer): string {
  const text = String.fromCharCode(...new Uint8Array(bytes));
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

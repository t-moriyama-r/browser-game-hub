/**
 * 買った人の端末に残すもの。鍵は、取り出せない形のままブラウザに預けるので、IndexedDB を使う。
 * 保存できない設定のブラウザでは、このページを開いている間だけ覚えておく。
 */
import { holderMessage, toBase64Url, type DeviceKey } from '@game-api/contracts';

export interface DeviceRecord {
  /** 本人の端末だと示す署名の鍵。 */
  keys: CryptoKeyPair;
  /** 品の鍵が入った箱を開ける鍵。 */
  boxKeys: CryptoKeyPair;
  /** 品の鍵が入った箱。証明と一緒に届く。 */
  box?: string | undefined;
  /** 購入の証明。 */
  proof?: string | undefined;
  /** 攻撃力などの性能のファイル。 */
  itemData?: string | undefined;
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

export type DeviceStore = ReturnType<typeof deviceStore>;

export function deviceStore(window: Pick<Window, 'indexedDB'>, gameId: string) {
  /** 保存できなかった分。このページを開いている間だけ使う。 */
  let inMemory: DeviceRecord | undefined;

  async function use<T>(work: (store: IDBObjectStore) => Promise<T>): Promise<T> {
    const opening = window.indexedDB.open(DATABASE, 1);
    opening.onupgradeneeded = () => void opening.result.createObjectStore(STORE);
    const database = await settle(opening);
    try {
      const transaction = database.transaction(STORE, 'readwrite');
      // 書けたと答えたあとでも、容量が足りなければ取り消される。確定するまで待つ。
      const committed = new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB'));
      });
      committed.catch(() => undefined);
      const result = await work(transaction.objectStore(STORE));
      await committed;
      return result;
    } finally {
      database.close();
    }
  }
  const read = (store: IDBObjectStore) =>
    settle(store.get(gameId) as IDBRequest<DeviceRecord | undefined>);

  return {
    load: async (): Promise<DeviceRecord | undefined> =>
      inMemory ?? (await use(read).catch(() => undefined)),

    /**
     * いま保存してある内容を読み、変えた内容を書くまでを、続けて行う。ほかのタブが書いた分を消さない。
     * isKept は、次に開くページにも残せたか。
     */
    async change(
      edit: (now: DeviceRecord | undefined) => DeviceRecord,
    ): Promise<{ record: DeviceRecord; isKept: boolean }> {
      try {
        const record = await use(async (store) => {
          const next = edit(inMemory ?? (await read(store)));
          await settle(store.put(next, gameId));
          return next;
        });
        inMemory = undefined;
        return { record, isKept: true };
      } catch {
        inMemory = edit(inMemory);
        return { record: inMemory, isKept: false };
      }
    },
  };
}

export const newKeys = (): Promise<CryptoKeyPair> =>
  crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);

export const newBoxKeys = (): Promise<CryptoKeyPair> =>
  crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);

export async function publicKeyOf({ publicKey }: CryptoKeyPair): Promise<DeviceKey> {
  const { x = '', y = '' } = await crypto.subtle.exportKey('jwk', publicKey);
  return { kty: 'EC', crv: 'P-256', x, y };
}

/** 端末の鍵の指紋(RFC 7638)。 */
export async function thumbprintOf({ kty, crv, x, y }: DeviceKey): Promise<string> {
  const text = JSON.stringify({ crv, kty, x, y });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return toBase64Url(new Uint8Array(digest));
}

/** 証明を受け取るか延ばす依頼に付ける、2つの公開鍵と署名。 */
export async function claimWith(
  { keys, boxKeys }: Pick<DeviceRecord, 'keys' | 'boxKeys'>,
  tokenOrProof: string,
) {
  const [key, boxKey] = await Promise.all([publicKeyOf(keys), publicKeyOf(boxKeys)]);
  const message = holderMessage(tokenOrProof, boxKey);
  const signature = await crypto.subtle.sign(SIGNING, keys.privateKey, message);
  return { key, boxKey, signature: toBase64Url(new Uint8Array(signature)) };
}

/** 公開鍵だけをほかの端末から写して、別の鍵と組にしたものではないか。 */
export async function isPair({ privateKey, publicKey }: CryptoKeyPair): Promise<boolean> {
  const text = crypto.getRandomValues(new Uint8Array(16));
  const signature = await crypto.subtle.sign(SIGNING, privateKey, text);
  return crypto.subtle.verify(SIGNING, publicKey, signature, text);
}

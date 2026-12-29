/**
 * 買った人だけが開けるファイル。形は RFC 8188 の aes128gcm で、見出しに品の ID を入れる。
 * 作るのは開発者のブラウザ、開くのは買った人のブラウザと、品を確かめるサーバー。
 */
import { fromBase64Url } from './values.ts';

/** 守ったファイルの名前の終わりに付ける。 */
export const LOCKED = '.lock';

/** 途中まで届いたファイルや書き換えたファイルに気付けるように、この大きさごとに確かめる印を付ける。 */
const RECORD = 65_536;
/**
 * 1つの区切りで受け取る長さ。大きな数で場所を使いすぎたり、小さな数で何十万回も開いたりしないようにする。
 * サーバーも、よその人が置いたファイルを開く。
 */
const MIN_RECORD = 4_096;
const MAX_RECORD = 16 * 1024 * 1024;
const TAG = 16;
const SALT = 16;
const HEAD = SALT + 4 + 1;
const ITEM_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** 区切りの中身の終わりに付ける印。最後の区切りだけ、違う印にする。 */
const MORE = 1;
const LAST = 2;

type Bytes = Uint8Array<ArrayBuffer>;

/** 壊れているか、違う鍵で開こうとした。どちらかは分からない。 */
export class LockedFileError extends Error {
  constructor() {
    super('the locked file could not be opened');
  }
}

/** key は base64url の32バイト。 */
export async function lockFile(
  content: Bytes,
  { itemId, key }: { itemId: string; key: string },
): Promise<Bytes> {
  const name = new TextEncoder().encode(itemId);
  if (!ITEM_ID.test(itemId)) throw new Error('品の ID が正しくありません');
  const salt = crypto.getRandomValues(new Uint8Array(SALT));
  const { cipher, nonceAt } = await keysFrom(key, salt, 'encrypt');
  const room = RECORD - TAG - 1;
  const count = Math.max(1, Math.ceil(content.length / room));
  const file = new Uint8Array(HEAD + name.length + content.length + count * (TAG + 1));
  file.set(salt);
  new DataView(file.buffer).setUint32(SALT, RECORD);
  file[HEAD - 1] = name.length;
  file.set(name, HEAD);
  for (let index = 0; index < count; index += 1) {
    const part = content.subarray(index * room, (index + 1) * room);
    const record = new Uint8Array(part.length + 1);
    record.set(part);
    record[part.length] = index === count - 1 ? LAST : MORE;
    const sealed = await crypto.subtle.encrypt(nonceAt(index), cipher, record);
    file.set(new Uint8Array(sealed), HEAD + name.length + index * RECORD);
  }
  return file;
}

/**
 * どの品のファイルか。守ったファイルの形をしていなければ null。
 * ないファイルの代わりに、ふつうのページを返す置き場所もある。区切りの大きさと ID の形まで見て、見分ける。
 */
export function lockedItemOf(file: Uint8Array): string | null {
  const length = file[HEAD - 1];
  if (!length || file.length < HEAD + length + TAG + 1) return null;
  const size = sizeOf(file);
  if (size < MIN_RECORD || size > MAX_RECORD) return null;
  const itemId = new TextDecoder().decode(file.subarray(HEAD, HEAD + length));
  return ITEM_ID.test(itemId) ? itemId : null;
}
const sizeOf = (file: Uint8Array) =>
  new DataView(file.buffer, file.byteOffset, file.length).getUint32(SALT);

/** 1文字でも違うか、途中で切れているか、鍵が違えば、開かずに例外を投げる。 */
export async function openLocked(file: Bytes, key: string): Promise<Bytes> {
  if (lockedItemOf(file) === null) throw new LockedFileError();
  const size = sizeOf(file);
  const { cipher, nonceAt } = await keysFrom(key, file.slice(0, SALT), 'decrypt');
  const body = file.subarray(HEAD + (file[HEAD - 1] ?? 0));
  const count = Math.ceil(body.length / size);
  const content = new Uint8Array(body.length);
  let written = 0;
  for (let index = 0; index < count; index += 1) {
    const part = body.subarray(index * size, (index + 1) * size);
    const record = await crypto.subtle
      .decrypt(nonceAt(index), cipher, part)
      .then((opened) => new Uint8Array(opened))
      .catch(() => {
        throw new LockedFileError();
      });
    // 印の後ろの0は、長さを隠すための詰め物。
    let end = record.length - 1;
    while (end >= 0 && record[end] === 0) end -= 1;
    if (record[end] !== (index === count - 1 ? LAST : MORE)) throw new LockedFileError();
    content.set(record.subarray(0, end), written);
    written += end;
  }
  return content.slice(0, written);
}

/** 画像や音声は、種類を書いておかないと使えないブラウザがある。 */
const TYPES: Record<string, string> = {
  ...{ json: 'application/json', txt: 'text/plain', csv: 'text/csv', xml: 'application/xml' },
  ...{ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif' },
  ...{ webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml' },
  ...{ mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4' },
  ...{ mp4: 'video/mp4', webm: 'video/webm' },
};
/** 開いた中身の種類。path は、守る前の名前。 */
export const openedType = (path: string): string | undefined =>
  TYPES[path.split('.').at(-1)?.toLowerCase() ?? ''];

/** ファイルごとに違う salt から、暗号の鍵と、区切りごとの番号を作る。 */
async function keysFrom(key: string, salt: Bytes, usage: 'encrypt' | 'decrypt') {
  const secret = await crypto.subtle.importKey('raw', fromBase64Url(key), 'HKDF', false, [
    'deriveBits',
  ]);
  const derive = async (name: string, bytes: number) => {
    const info = new TextEncoder().encode(`Content-Encoding: ${name}\0`);
    const algorithm = { name: 'HKDF', hash: 'SHA-256', salt, info };
    return new Uint8Array(await crypto.subtle.deriveBits(algorithm, secret, bytes * 8));
  };
  const [cipher, base] = await Promise.all([derive('aes128gcm', 16), derive('nonce', 12)]);
  return {
    cipher: await crypto.subtle.importKey('raw', cipher, 'AES-GCM', false, [usage]),
    nonceAt: (index: number) => {
      const iv = base.slice();
      const view = new DataView(iv.buffer);
      view.setUint32(8, view.getUint32(8) ^ index);
      return { name: 'AES-GCM', iv };
    },
  };
}

/** 品の鍵が入った箱を、端末の鍵で開ける。形は JWE で、ECDH-ES と A256GCM の組み合わせだけを受け付ける。 */
import { fromBase64Url, type DeviceKey, type ItemKeys } from '@game-api/contracts';

const CURVE = { name: 'ECDH', namedCurve: 'P-256' };

export async function openBox(box: string, { privateKey }: CryptoKeyPair): Promise<ItemKeys> {
  const [head = '', , iv = '', sealed = '', tag = ''] = box.split('.');
  const { alg, enc, epk } = JSON.parse(new TextDecoder().decode(fromBase64Url(head))) as {
    alg: string;
    enc: string;
    epk: DeviceKey;
  };
  if (alg !== 'ECDH-ES' || enc !== 'A256GCM') throw new Error('知らない形の箱です');
  const sender = await crypto.subtle.importKey('jwk', epk, CURVE, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: sender }, privateKey, 256);
  const key = await crypto.subtle.importKey(
    ...(['raw', await deriveKey(shared, enc), 'AES-GCM', false, ['decrypt']] as const),
  );
  const algorithm = {
    ...{ name: 'AES-GCM', iv: fromBase64Url(iv) },
    additionalData: new TextEncoder().encode(head),
  };
  const content = join([fromBase64Url(sealed), fromBase64Url(tag)]);
  const opened = await crypto.subtle.decrypt(algorithm, key, content);
  return JSON.parse(new TextDecoder().decode(opened)) as ItemKeys;
}

/** RFC 7518 の 4.6.2。相手と共有した値から、この箱だけの鍵を作る。apu と apv は使わない。 */
async function deriveKey(shared: ArrayBuffer, enc: string): Promise<ArrayBuffer> {
  const name = new TextEncoder().encode(enc);
  const parts = [number(1), new Uint8Array(shared), number(name.length), name];
  return crypto.subtle.digest('SHA-256', join([...parts, number(0), number(0), number(256)]));
}

function number(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
}

function join(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const all = new Uint8Array(parts.reduce((total, { length }) => total + length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

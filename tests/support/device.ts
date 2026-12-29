/** 買った人の端末の代わり。取り出せない鍵を持ち、証明の再確認に署名する。 */
import {
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  KeyObject,
  sign,
  verify,
} from 'node:crypto';
import { expect } from 'vitest';
import {
  holderMessage,
  type DeviceKey,
  type ItemKeys,
  type ProofClaims,
} from '@game-api/contracts';

export async function newDevice() {
  const curve = { namedCurve: 'P-256' };
  const { subtle } = crypto;
  const signing = await subtle.generateKey({ name: 'ECDSA', ...curve }, false, ['sign', 'verify']);
  const boxes = await subtle.generateKey({ name: 'ECDH', ...curve }, true, ['deriveBits']);
  const publicOf = async ({ publicKey }: CryptoKeyPair): Promise<DeviceKey> => {
    const { x = '', y = '' } = await subtle.exportKey('jwk', publicKey);
    return { kty: 'EC', crv: 'P-256', x, y };
  };
  const [key, boxKey] = [await publicOf(signing), await publicOf(boxes)];
  const claim = async (tokenOrProof: string) => {
    const message = holderMessage(tokenOrProof, boxKey);
    const algorithm = { name: 'ECDSA', hash: 'SHA-256' };
    const signature = await subtle.sign(algorithm, signing.privateKey, message);
    return { key, boxKey, signature: Buffer.from(signature).toString('base64url') };
  };
  return {
    key,
    boxKey,
    /** ゲームに渡ったトークンで、証明を受け取るとき。 */
    claim,
    renewal: async (proof: string) => ({ proof, ...(await claim(proof)) }),
    /** 箱を開けて、中身を読む。本物のコードとは別の部品を使う。 */
    openBox: (box = ''): ItemKeys => {
      const [head = '', none, ...rest] = box.split('.');
      const [iv, sealed, tag] = rest.map((text) => Buffer.from(text, 'base64url'));
      const { epk, ...form } = headerOf(box) as object as { epk: JsonWebKey };
      expect(form).toEqual({ alg: 'ECDH-ES', enc: 'A256GCM', typ: 'item-keys+jwe' });
      expect(none).toBe('');
      const privateKey = KeyObject.from(boxes.privateKey);
      const shared = diffieHellman({
        ...{ privateKey, publicKey: createPublicKey({ key: epk, format: 'jwk' }) },
      });
      const size = (value: number) => Buffer.from([0, 0, value >> 8, value & 255]);
      const key = createHash('sha256')
        .update(Buffer.concat([size(1), shared, size(7), Buffer.from('A256GCM')]))
        .update(Buffer.concat([size(0), size(0), size(256)]))
        .digest();
      const cipher = createDecipheriv('aes-256-gcm', key, iv ?? '')
        .setAAD(Buffer.from(head))
        .setAuthTag(tag ?? Buffer.of());
      const text = Buffer.concat([cipher.update(sealed ?? ''), cipher.final()]).toString();
      return JSON.parse(text) as ItemKeys;
    },
  };
}

/** 確かめずに、中身だけを読む。 */
export const claimsOf = (proof: string) =>
  JSON.parse(Buffer.from(proof.split('.')[1] ?? '', 'base64url').toString()) as ProofClaims;

const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
export const headerOf = (jwt: string) =>
  JSON.parse(Buffer.from(jwt.split('.')[0] ?? '', 'base64url').toString()) as {
    alg: string;
    kid: string;
    typ: string;
  };

/** 本物と同じ見出しで、好きな中身に署名する。 */
export function signAs(proof: string, claims: object, key: KeyObject): string {
  const text = `${proof.split('.')[0] ?? ''}.${part(claims)}`;
  const signature = sign('sha256', Buffer.from(text), { key, dsaEncoding: 'ieee-p1363' });
  return `${text}.${signature.toString('base64url')}`;
}

/** 配っている公開鍵で確かめる。本物のコードとは別の部品を使う。 */
export function isSignedBy(proof: string, jwk: JsonWebKey): boolean {
  const [head = '', body = '', signature = ''] = proof.split('.');
  const key = createPublicKey({ key: jwk, format: 'jwk' });
  return verify(
    ...(['sha256', Buffer.from(`${head}.${body}`)] as const),
    { key, dsaEncoding: 'ieee-p1363' },
    Buffer.from(signature, 'base64url'),
  );
}

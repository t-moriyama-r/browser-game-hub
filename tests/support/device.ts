/** 買った人の端末の代わり。取り出せない鍵を持ち、証明の再確認に署名する。 */
import { createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { holderMessage, type DeviceKey, type ProofClaims } from '@game-api/contracts';

export async function newDevice() {
  const algorithm = { name: 'ECDSA', namedCurve: 'P-256' };
  const { publicKey, privateKey } = await crypto.subtle.generateKey(algorithm, false, [
    'sign',
    'verify',
  ]);
  const { x = '', y = '' } = await crypto.subtle.exportKey('jwk', publicKey);
  const key: DeviceKey = { kty: 'EC', crv: 'P-256', x, y };
  const signProof = async (proof: string) =>
    Buffer.from(
      await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        privateKey,
        holderMessage(proof),
      ),
    ).toString('base64url');
  return {
    key,
    sign: signProof,
    /** ゲームに渡ったトークンで、証明を受け取るとき。 */
    claim: async (token: string) => ({ key, signature: await signProof(token) }),
    renewal: async (proof: string) => ({ proof, key, signature: await signProof(proof) }),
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

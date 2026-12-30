import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';

/** 承認の文への署名。承認の画面で端末が返したものを、そのまま残す。どれも base64url。 */
export interface SignedApproval {
  passkeyId: string;
  clientData: string;
  authenticatorData: string;
  signature: string;
}

/** 承認してよい人のパスキー。サーバーの設定ではなく、振込のプログラムの設定に書く。 */
export interface Approver {
  id: string;
  publicKey: KeyObject;
}

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest();
const bytes = (text: string) => Buffer.from(text, 'base64url');

/** 端末が付ける印。本人が触れたことと、指紋や顔などで本人と確かめたこと。 */
const CONFIRMED = 0x01 | 0x04;

/** 承認の画面が登録のときに出した「番号:公開鍵」を並べたもの。1つでも形が違えば null。 */
export function readApprovers(text: string): Approver[] | null {
  const lines = text.split(/[\s,]+/).filter(Boolean);
  const approvers = lines.map((line) => {
    const [id = '', key = '', ...rest] = line.split(':');
    if (!/^[\w-]{16,}$/.test(id) || rest.length > 0) return null;
    try {
      const publicKey = createPublicKey({ key: bytes(key), format: 'der', type: 'spki' });
      return ['ec', 'rsa'].includes(publicKey.asymmetricKeyType ?? '') ? { id, publicKey } : null;
    } catch {
      return null;
    }
  });
  const found = approvers.filter((approver) => approver !== null);
  return found.length > 0 && found.length === lines.length ? found : null;
}

/** この文について、承認の画面で作られた答えか。署名は確かめないので、間違いを早く知らせるときだけ使う。 */
export function isForStatement(
  approveOrigin: string,
  challenge: string,
  { clientData }: Pick<SignedApproval, 'clientData'>,
): boolean {
  try {
    const said = JSON.parse(bytes(clientData).toString('utf8')) as Record<string, unknown>;
    return (
      said.type === 'webauthn.get' &&
      said.origin === approveOrigin &&
      said.challenge === challenge &&
      // ほかのサイトに埋め込まれた画面では、何に署名しているかを隠せる。
      said.crossOrigin !== true
    );
  } catch {
    return false;
  }
}

/**
 * 残しておいた承認が、決めた人の端末で、この文に、承認の画面で、本人と確かめて署名したものか。
 * challenge は、文から計算し直した値。データベースの中身は、何も信じない。
 * 使った回数は、あとからでは確かめられない。同じ承認が2回使われないことは、送った記録で防ぐ。
 */
export function isApproved(
  approveOrigin: string,
  approvers: Approver[],
  challenge: string,
  signed: SignedApproval,
): boolean {
  const approver = approvers.find(({ id }) => id === signed.passkeyId);
  if (!approver || !isForStatement(approveOrigin, challenge, signed)) return false;
  const [client, device] = [signed.clientData, signed.authenticatorData].map(bytes);
  if (!client || !device || device.length < 37) return false;
  const isHere = device.subarray(0, 32).equals(sha256(new URL(approveOrigin).hostname));
  if (!isHere || ((device[32] ?? 0) & CONFIRMED) !== CONFIRMED) return false;
  const data = Buffer.concat([device, sha256(client)]);
  return verify('sha256', data, approver.publicKey, bytes(signed.signature));
}

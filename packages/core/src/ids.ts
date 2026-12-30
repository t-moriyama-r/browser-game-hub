import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { CoreContext } from './context.ts';

/** データベースの番号の形。違う形の文字で探すと、データベースが断ってしまう。 */
export const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

type Secrets = Pick<CoreContext, 'itemSecret' | 'formerItemSecrets'>;
type Kind = 'game' | 'secret-key';

/** 末尾に入れる印の長さ。でたらめな番号が当たるのは、280兆回に1回。 */
const STAMP = 6;

const stampOf = (secret: string, kind: Kind, body: Buffer) =>
  createHmac('sha256', secret).update(`${kind}:`).update(body).digest().subarray(0, STAMP);

/** 末尾を、こちらで作ったことを示す印に替える。 */
export const stamp = ({ itemSecret }: Pick<Secrets, 'itemSecret'>, kind: Kind, bytes: Buffer) => {
  const body = bytes.subarray(0, -STAMP);
  return Buffer.concat([body, stampOf(itemSecret, kind, body)]);
};

/** こちらで作ったものか。いまもあるかどうかは、データベースに聞かないと分からない。 */
export const isStamped = (
  { itemSecret, formerItemSecrets }: Secrets,
  kind: Kind,
  bytes: Buffer,
): boolean => {
  const [body, end] = [bytes.subarray(0, -STAMP), bytes.subarray(-STAMP)];
  return [itemSecret, ...formerItemSecrets].some((secret) =>
    timingSafeEqual(stampOf(secret, kind, body), end),
  );
};

/** ゲームの番号。UUID のうち、中身を自由に決めてよい版(8)にする。 */
export function newGameId(secrets: Pick<Secrets, 'itemSecret'>): string {
  const bytes = randomBytes(16);
  bytes.writeUInt8((bytes.readUInt8(6) & 0x0f) | 0x80, 6);
  bytes.writeUInt8((bytes.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = stamp(secrets, 'game', bytes).toString('hex');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

export const isGameId = (secrets: Secrets, value: string): boolean =>
  UUID.test(value) && isStamped(secrets, 'game', Buffer.from(value.replaceAll('-', ''), 'hex'));

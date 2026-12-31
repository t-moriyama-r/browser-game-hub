import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { CoreContext } from './context.ts';

/** データベースの番号の形。違う形の文字で探すと、データベースが断ってしまう。 */
export const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

type Secrets = Pick<CoreContext, 'itemSecret' | 'formerItemSecrets' | 'formerGames'>;
type Kind = 'game' | 'secret-key' | 'former-game';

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

const bytesOf = (gameId: string) => Buffer.from(gameId.replaceAll('-', ''), 'hex');

/** 印を作った値を失くしたゲームの、短い目印。番号を変えられないので、設定に並べておいて見分ける。 */
const formerMark = (secret: string, gameId: string) =>
  stampOf(secret, 'former-game', bytesOf(gameId)).toString('base64url');

export const isGameId = (secrets: Secrets, value: string): boolean =>
  UUID.test(value) && (isStamped(secrets, 'game', bytesOf(value)) || isFormerGame(secrets, value));

const isFormerGame = (
  { itemSecret, formerItemSecrets, formerGames }: Secrets,
  value: string,
): boolean =>
  formerGames.size > 0 &&
  [itemSecret, ...formerItemSecrets].some((secret) => formerGames.has(formerMark(secret, value)));

/** いまの合言葉になってから作ったゲームか。 */
export const isNewGame = ({ itemSecret }: Pick<Secrets, 'itemSecret'>, gameId: string): boolean =>
  stampOf(itemSecret, 'game', bytesOf(gameId).subarray(0, -STAMP)).equals(
    bytesOf(gameId).subarray(-STAMP),
  );

/** 印だけでは見分けられないゲームを、FORMER_GAMES に入れる1行にする。 */
export const formerGamesLine = (secrets: Secrets, gameIds: string[]): string =>
  gameIds
    .filter((id) => !isStamped(secrets, 'game', bytesOf(id)))
    .map((id) => formerMark(secrets.itemSecret, id))
    .join('');

/** FORMER_GAMES の1行を、1つずつの目印に分ける。形が違えば null。 */
export const readFormerGames = (line: string): ReadonlySet<string> | null =>
  /^([\w-]{8})*$/.test(line) ? new Set(line.match(/.{8}/g)) : null;

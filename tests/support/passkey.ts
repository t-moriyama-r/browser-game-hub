import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest();
const text = (data: Buffer) => data.toString('base64url');

/** 本人の端末にあるパスキーの代わり。ブラウザと同じ形の答えを、本物の署名で作る。 */
export class Passkey {
  readonly #id = randomBytes(16);
  readonly #keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  counter = 0;
  /** false は、端末の間で同期されるパスキー。使っても回数が増えない。 */
  counting = true;
  /** 指紋や顔で本人と確かめたか。 */
  verified = true;

  /** 承認の画面が登録のときに出す1行。 */
  get approverLine(): string {
    return `${text(this.#id)}:${text(this.#spki())}`;
  }
  #spki = () => this.#keys.publicKey.export({ format: 'der', type: 'spki' });

  #authenticatorData(rpId: string, extra = Buffer.alloc(0)): Buffer {
    if (this.counting) this.counter += 1;
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    const flags = 0x01 | (this.verified ? 0x04 : 0) | (extra.length > 0 ? 0x40 : 0);
    return Buffer.concat([sha256(rpId), Buffer.from([flags]), count, extra]);
  }

  /** ブラウザが署名に入れる中身を、これで書き換える。 */
  said: { origin?: string; crossOrigin?: boolean } = {};
  #clientData = (type: string, challenge: string, origin: string) =>
    Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false, ...this.said }));

  create({ challenge, rp }: { challenge: string; rp: { id?: string } }, origin: string) {
    const { x = '', y = '' } = this.#keys.publicKey.export({ format: 'jwk' });
    const key = isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        ...([
          [1, 2],
          [3, -7],
          [-1, 1],
        ] as const),
        [-2, new Uint8Array(Buffer.from(x, 'base64url'))],
        [-3, new Uint8Array(Buffer.from(y, 'base64url'))],
      ]),
    );
    const length = Buffer.from([0, this.#id.length]);
    const credential = Buffer.concat([Buffer.alloc(16), length, this.#id, key]);
    const authData = new Uint8Array(this.#authenticatorData(rp.id ?? '', credential));
    const attestation = isoCBOR.encode(
      new Map<string, string | Map<string, string> | Uint8Array>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData],
      ]),
    );
    return this.#answer({
      clientDataJSON: this.#clientData('webauthn.create', challenge, origin),
      attestationObject: Buffer.from(attestation),
    });
  }

  get({ challenge, rpId = '' }: { challenge: string; rpId?: string }, origin: string) {
    const clientDataJSON = this.#clientData('webauthn.get', challenge, origin);
    const authenticatorData = this.#authenticatorData(rpId);
    const signed = Buffer.concat([authenticatorData, sha256(clientDataJSON)]);
    const signature = sign('sha256', signed, this.#keys.privateKey);
    return this.#answer({ clientDataJSON, authenticatorData, signature });
  }

  #answer<T extends Record<string, Buffer>>(response: T) {
    const id = text(this.#id);
    return { id, rawId: this.#id, type: 'public-key' as const, response };
  }

  /** 通信で送る形。 */
  static toJSON({ id, response }: { id: string; response: Record<string, Buffer> }) {
    const encoded = Object.entries(response).map(([key, value]) => [key, text(value)]);
    return {
      ...{ id, rawId: id, type: 'public-key', clientExtensionResults: {} },
      response: Object.fromEntries(encoded) as Record<string, string>,
    };
  }

  /** 本人が、端末の確認の画面でやめた。 */
  canceled = false;

  /** そのページから、この端末のパスキーを使えるようにする。 */
  attach(window: Window): void {
    const { origin } = window.location;
    const challengeOf = (options: { challenge: ArrayBuffer }) =>
      text(Buffer.from(new Uint8Array(options.challenge)));
    const wrap = (answer: ReturnType<Passkey['create'] | Passkey['get']>) => ({
      ...answer,
      response: {
        ...answer.response,
        ...('attestationObject' in answer.response
          ? { getPublicKey: () => this.#spki(), getPublicKeyAlgorithm: () => -7 }
          : {}),
      },
      getClientExtensionResults: () => ({}),
    });
    const ask = <T>(answer: () => T): Promise<T> => {
      if (!this.canceled) return Promise.resolve(answer());
      const reason = 'The operation either timed out or was not allowed.';
      return Promise.reject(new DOMException(reason, 'NotAllowedError'));
    };
    Object.assign(window, { PublicKeyCredential: class {} });
    Object.defineProperty(window.navigator, 'credentials', {
      value: {
        create: ({ publicKey }: { publicKey: { challenge: ArrayBuffer; rp: { id: string } } }) =>
          ask(() =>
            wrap(this.create({ challenge: challengeOf(publicKey), rp: publicKey.rp }, origin)),
          ),
        get: ({ publicKey }: { publicKey: { challenge: ArrayBuffer; rpId: string } }) =>
          ask(() =>
            wrap(this.get({ challenge: challengeOf(publicKey), rpId: publicKey.rpId }, origin)),
          ),
      },
    });
  }
}

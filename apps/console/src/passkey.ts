import { startAuthentication, startRegistration } from '@simplewebauthn/browser';

interface Reasons {
  canceled: string;
  failed: string;
  known?: string;
}
type Options<F extends (input: never) => unknown> = Parameters<F>[0] extends {
  optionsJSON: infer O;
}
  ? O
  : never;

/** この端末にパスキーを作る。 */
export const createPasskey = (options: Options<typeof startRegistration>, reasons: Reasons) =>
  explained(reasons, () => startRegistration({ optionsJSON: options }));

/** この端末のパスキーで、本人と確かめる。 */
export const askPasskey = (options: Options<typeof startAuthentication>, reasons: Reasons) =>
  explained(reasons, () => startAuthentication({ optionsJSON: options }));

/** ブラウザが返す理由は英語なので、次にすることが分かる文に替える。 */
async function explained<T>(t: Reasons, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    if (name === 'InvalidStateError' && t.known) throw new Error(t.known, { cause: error });
    const reason = ['NotAllowedError', 'AbortError'].includes(name) ? t.canceled : t.failed;
    throw new Error(reason, { cause: error });
  }
}

export type RegisterOptions = Options<typeof startRegistration>;
export type LoginOptions = Options<typeof startAuthentication>;

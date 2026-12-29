/** 購入の証明を、端末の中だけで確かめる。 */
import { fromBase64Url, type ProofClaims } from '@game-api/contracts';

/** 証明の公開鍵と、サーバーの今日の日付。sdk.js を配るときに、サーバーが入れる。 */
export interface ProofSettings {
  keys: { kid: string; x: string; y: string }[];
  /** その日の始まり(ミリ秒)。端末の時計がずれていても、再確認の日が分かるようにする。 */
  today: number;
}

/** sdk.js の中の、置き換える所。どの引用符で書かれても壊れないように、base64url にして入れる。 */
export const SETTINGS_PLACE = '__PROOF_SETTINGS__';
export const fillSettings = (script: string, settings: ProofSettings): string =>
  script.replaceAll(SETTINGS_PLACE, btoa(JSON.stringify(settings)));
/** まだ入れていないときは、どの証明も認めない。 */
export function readSettings(text: string): ProofSettings {
  try {
    return JSON.parse(atob(text)) as ProofSettings;
  } catch {
    return { keys: [], today: 0 };
  }
}

const read = (part: string) => JSON.parse(new TextDecoder().decode(fromBase64Url(part))) as unknown;

/** 保存してある証明 kept のほうが、同じ人の、後の持ち物を書いたものか。 */
export function isNewer(kept: string | undefined, received: string): boolean {
  if (kept === undefined) return false;
  try {
    const [a, b] = [kept, received].map((proof) => read(proof.split('.')[1] ?? '') as ProofClaims);
    return a !== undefined && b !== undefined && a.sub === b.sub && a.asOf > b.asOf;
  } catch {
    return false;
  }
}

/** こちらの鍵で署名した、種類が typ のものなら中身を返す。 */
export async function openSigned<T>(
  text: string,
  { keys }: ProofSettings,
  typ: string,
): Promise<T | null> {
  try {
    const [head = '', body = '', signature = ''] = text.split('.');
    const header = read(head) as Record<string, unknown>;
    const known = keys.find(({ kid }) => kid === header.kid);
    if (header.alg !== 'ES256' || header.typ !== typ || !known) return null;
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', x: known.x, y: known.y },
      ...([{ name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']] as const),
    );
    const signed = new TextEncoder().encode(`${head}.${body}`);
    const algorithm = { name: 'ECDSA', hash: 'SHA-256' };
    const isOurs = await crypto.subtle.verify(algorithm, key, fromBase64Url(signature), signed);
    return isOurs ? (read(body) as T) : null;
  } catch {
    return null;
  }
}

/** こちらが署名した、このゲームとサイトの、この端末の証明なら中身を返す。期限は見ない。 */
export async function verifyProof(
  proof: string,
  settings: ProofSettings,
  expected: { gameId: string; origin: string; jkt: string },
): Promise<ProofClaims | null> {
  const claims = await openSigned<ProofClaims>(proof, settings, 'purchase-proof+jwt');
  const isOurs =
    claims?.aud === expected.gameId &&
    claims.origin === expected.origin &&
    claims.cnf.jkt === expected.jkt;
  return isOurs ? claims : null;
}

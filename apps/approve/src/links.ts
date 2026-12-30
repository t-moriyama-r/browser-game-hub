import type { RefundList, SignedRefunds } from '@game-api/contracts';

/** 運営の画面と承認の画面の行き来。中身は # の後ろに付けるので、どちらのサーバーにも送られない。 */
const pack = (text: string) => {
  const bytes = Array.from(new TextEncoder().encode(text), (byte) => String.fromCharCode(byte));
  return btoa(bytes.join('')).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
};

/** 形が違えば null。 */
export function unpack(packed: string): string | null {
  try {
    const bytes = atob(packed.replaceAll('-', '+').replaceAll('_', '/'));
    return new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(bytes, (char) => char.charCodeAt(0)),
    );
  } catch {
    return null;
  }
}

/** 承認の画面を、署名する文を見せて開く。 */
export const signLink = (approveOrigin: string, statement: string) =>
  `${approveOrigin}/#/sign/${pack(statement)}`;

/** 承認の画面を、返金の一覧を見せて開く。 */
export const signRefundsLink = (approveOrigin: string, list: RefundList) =>
  `${approveOrigin}/#/refunds/${pack(JSON.stringify(list))}`;

/** 運営の画面に、返金の一覧と署名を持って戻る。 */
export const signedRefundsLink = (serviceOrigin: string, signed: SignedRefunds) =>
  `${serviceOrigin}/ops#/refunded/${pack(JSON.stringify(signed))}`;

/** 運営の画面に、署名を持って戻る。 */
export const signedLink = (serviceOrigin: string, signed: object) =>
  `${serviceOrigin}/ops#/approved/${pack(JSON.stringify(signed))}`;

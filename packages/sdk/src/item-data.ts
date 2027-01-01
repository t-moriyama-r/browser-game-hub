/**
 * 攻撃力などの性能。買ったあとに1回ダウンロードし、端末に残したものを使う。
 * 署名と暗号を開くたびに確かめるので、残したものを書き換えても使われない。
 */
import {
  fromBase64Url,
  type ItemData,
  type ItemDataClaims,
  type ItemDataVersionView,
  type ProofClaims,
} from '@game-api/contracts';
import { openLocked } from '@game-api/contracts/locked';
import { openSigned, type ProofSettings } from './proof.ts';

/** 届くまで、ゲームに待たせる長さ。間に合わなければ、性能なしで返し、届いたら次から付ける。 */
const WAIT_MS = 5_000;
/** 受け取れなかったあと、次に取りに行くまでの間隔。初めは「もう一度試す」がすぐに効く長さにし、続くたびに倍にする。 */
const RETRY_MS = { first: 2_000, longest: 60_000 };

export interface ItemDataOptions {
  gameId: string;
  settings: ProofSettings;
  /** 配信網から読む。isFresh なら、どこにも控えさせずに読む。 */
  load: (path: string, isFresh: boolean) => Promise<Response>;
  /** 端末に残す。 */
  keep: (file: string) => Promise<unknown>;
}

export interface Holder {
  claims: ProofClaims | null;
  /** 端末に残してあるファイル。 */
  file: string | undefined;
  /** 持っている品の鍵。 */
  keys: Record<string, string>;
}

export function itemDataReader({ gameId, settings, load, keep }: ItemDataOptions) {
  let opened: { file: string; claims: ItemDataClaims } | null = null;
  let hasLooked = false;
  let failures = 0;
  let retryAt = 0;
  let loading: Promise<void> | undefined;
  const path = `/games/${gameId}/item-data`;

  async function open(file: string | undefined): Promise<ItemDataClaims | null> {
    if (file === undefined) return null;
    if (opened?.file === file) return opened.claims;
    const claims = await openSigned<ItemDataClaims>(file, settings, 'item-data+jwt');
    if (claims?.aud !== gameId) return null;
    opened = { file, claims };
    return claims;
  }

  /** 番号が version か、それより新しいファイルを受け取る。 */
  async function fetchFile(version: number, isFresh: boolean): Promise<void> {
    // 署名の鍵を替えたあとに、前の鍵で署名したものが、控えから出てこないようにする。
    const query = new URLSearchParams({
      version: String(version),
      key: settings.keys[0]?.kid ?? '',
    });
    const response = await load(`${path}?${query}`, isFresh);
    const file = response.ok ? await response.text() : undefined;
    const claims = await open(file);
    if (file === undefined || !claims || claims.version < version) throw new Error('item-data');
    await keep(file);
  }

  /** 足りないときは待ってもらい、新しいものがあるかは、ゲームを止めずに見に行く。 */
  async function refresh({ claims, file }: Holder): Promise<void> {
    // 性能を登録していないゲームでは、何も聞かない。
    if (claims?.data === undefined || claims.items.length === 0) return;
    const { data: needed, test: isTest } = claims;
    const held = (await open(file))?.version ?? 0;
    const isMissing = held < needed;
    if ((!isMissing && hasLooked) || Date.now() < retryAt) return;
    loading ??= (async () => {
      let version = needed;
      if (!isMissing) {
        hasLooked = true;
        const answer = await load(`${path}/version`, isTest);
        if (!answer.ok) return;
        ({ version } = (await answer.json()) as ItemDataVersionView);
        if (version <= held) return;
      }
      await fetchFile(version, isTest);
      failures = 0;
    })()
      .catch(() => {
        retryAt = Date.now() + Math.min(RETRY_MS.first * 2 ** failures, RETRY_MS.longest);
        failures += 1;
      })
      .finally(() => (loading = undefined));
    // 試している開発者には、貼り直した性能を、待ってでも見せる。
    if (isMissing || isTest)
      await Promise.race([loading, new Promise((next) => setTimeout(next, WAIT_MS))]);
  }

  return {
    refresh,

    /** 持っている品の性能。書き換えたもの、ほかのゲームのもの、前に出した古いものは使わない。 */
    async read({ claims, file, keys }: Holder) {
      const data = new Map<string, ItemData>();
      /** 持っている鍵で、開かないものがあった。 */
      let hasWrongKey = false;
      const content = claims?.data === undefined ? null : await open(file);
      if (!claims || !content || content.version < (claims.data ?? 0)) return { data, hasWrongKey };
      for (const { id } of claims.items) {
        // 「constructor」のような ID でも、登録したものだけを見る。
        if (!Object.hasOwn(content.items, id) || !Object.hasOwn(keys, id)) continue;
        const [sealed = '', key = ''] = [content.items[id], keys[id]];
        const bytes = await openLocked(new Uint8Array(fromBase64Url(sealed)), key).catch(
          () => null,
        );
        if (bytes) data.set(id, JSON.parse(new TextDecoder().decode(bytes)) as ItemData);
        else hasWrongKey = true;
      }
      return { data, hasWrongKey };
    },
  };
}

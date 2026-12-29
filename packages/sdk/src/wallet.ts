/**
 * 買った人の持ち物。ゲームを開くたびにはサーバーに聞かず、端末にある購入の証明を見る。
 * サーバーに聞くのは、証明を受け取るときと、7日に1回の再確認だけ。
 */
import type {
  DeviceKey,
  OwnedItem,
  ProofClaims,
  ProofView,
  SessionView,
} from '@game-api/contracts';
import {
  deviceStore,
  isPair,
  publicKeyOf,
  signWith,
  thumbprintOf,
  type DeviceRecord,
} from './device.ts';
import { verifyProof, type ProofSettings } from './proof.ts';
import { SdkError } from './protocol.ts';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** 支払いを待つ注文があるときに、聞き直す間隔。ゲームが何度 items() を呼んでも、これより詰めない。 */
const PENDING_MS = 2_000;
/** 再確認の返事を、ゲームに待たせる長さ。間に合わなければ、いまの証明で遊んでもらい、返事は次に使う。 */
const WAIT_MS = 3_000;

export interface WalletOptions {
  window: Pick<Window, 'indexedDB' | 'location'>;
  gameId: string;
  settings: ProofSettings;
  /** サーバーへ送る。混み合っていれば、空くまで待つ。 */
  send: (
    path: '/me/proof' | '/me/proof/renew',
    init: { body: object; token?: string },
  ) => Promise<ProofView>;
}

export type Wallet = ReturnType<typeof createWallet>;

export function createWallet({ window, gameId, settings, send }: WalletOptions) {
  const store = deviceStore(window, gameId);
  let record: DeviceRecord | undefined;
  let claims: ProofClaims | null = null;
  let isForced = false;
  let askedAt = -Infinity;
  let renewal: Promise<void> | undefined;
  /** 受け取ったばかりのトークンを残し終えるまで。 */
  let keeping: Promise<unknown> = Promise.resolve();

  /** 端末にあるものを読み、証明を確かめる。写してきたものや、書き換えたものは、ないものとして扱う。 */
  const loaded = (async () => {
    record = await store.load();
    if (!record) return;
    if (!(await isPair(record.keys).catch(() => false))) record = undefined;
    else claims = await check(record);
  })();

  async function check({ keys, proof }: DeviceRecord): Promise<ProofClaims | null> {
    if (proof === undefined) return null;
    const jkt = await thumbprintOf(await publicKeyOf(keys));
    return verifyProof(proof, settings, { gameId, origin: window.location.origin, jkt });
  }

  async function device(): Promise<DeviceRecord> {
    await loaded;
    return (record ??= await store.create());
  }

  /** 残せたかを返す。 */
  async function update(changes: Partial<DeviceRecord>): Promise<boolean> {
    const { keys } = await device();
    // 待っている間に、ほかの所が変えたものを消さない。
    record = { ...record, keys, ...changes };
    return store.save(record);
  }

  async function accept(proof: string, more: Partial<DeviceRecord> = {}): Promise<void> {
    const { keys } = await device();
    const checked = await check({ keys, proof });
    // 配っている公開鍵が古いと、新しい鍵の証明を確かめられない。次に開いたときに確かめる。
    await update({ ...more, proof, receivedAt: Date.now(), suspendedAt: undefined });
    claims = checked;
  }

  const erase = async () => {
    claims = null;
    if (record) await update({ proof: undefined, receivedAt: undefined });
  };

  /**
   * 証明を受け取ってからの長さを、端末の時計で測る。時計がずれている端末でも、進み方は同じになる。
   * 時計を戻して先延ばしにできないように、sdk.js に入っている、サーバーの日付とも比べる。
   */
  function isPast(limit: number, issued: number): boolean {
    const receivedAt = record?.receivedAt ?? -Infinity;
    return settings.today >= limit || Date.now() - receivedAt >= limit - issued;
  }

  function isDue(): boolean {
    if (!claims) return false;
    if (isForced) return true;
    const now = Date.now();
    const suspendedAt = record?.suspendedAt;
    if (suspendedAt !== undefined) return now - suspendedAt >= HOUR || now < suspendedAt;
    if (claims.pending) return now - askedAt >= PENDING_MS || now < askedAt;
    // 時計が大きく戻っている。どれだけたったのかが分からない。
    if (now < (record?.receivedAt ?? now) - DAY) return true;
    return isPast(claims.renew, claims.iat * 1000);
  }

  async function renew(): Promise<void> {
    const { keys, proof = '' } = await device();
    isForced = false;
    askedAt = Date.now();
    try {
      const body = { proof, key: await publicKeyOf(keys), signature: await signWith(keys, proof) };
      const next = await send('/me/proof/renew', { body });
      // 待っている間に、購入で新しい証明を受け取っていたら、そちらを残す。
      if (record?.proof === proof) await accept(next.proof);
    } catch (error) {
      if (record?.proof !== proof) return;
      const refusal = error instanceof SdkError ? error.proof : undefined;
      if (refusal === 'erase') await erase();
      if (refusal === 'suspend') await update({ suspendedAt: Date.now() });
      // 混み合いや通信切れでは、何も変えない。次に遊ぶときに、もう一度聞く。
    }
  }

  async function exchange(): Promise<void> {
    const { keys, token } = await device();
    if (token === undefined) return;
    try {
      const body = { key: await publicKeyOf(keys), signature: await signWith(keys, token) };
      const { proof } = await send('/me/proof', { body, token });
      await accept(proof, record?.token === token ? { token: undefined } : {});
    } catch (error) {
      if (!(error instanceof SdkError) || error.code !== 'unauthorized') throw error;
      if (record?.token === token) await update({ token: undefined });
    }
  }

  const usable = (): OwnedItem[] =>
    claims && record?.suspendedAt === undefined && !isExpired(claims) ? claims.items : [];
  const isExpired = ({ iat, exp }: ProofClaims) => isPast(exp * 1000, iat * 1000);

  return {
    /** 購入画面に渡す、端末の公開鍵。 */
    key: async (): Promise<DeviceKey> => publicKeyOf((await device()).keys),

    /** 購入画面から受け取ったトークンを残す。このページを閉じられても、次に開いたときに証明に替える。 */
    keep: ({ token }: SessionView): Promise<unknown> => (keeping = update({ token })),

    /** 鍵を、次に開くページでも使えるように残せるか。 */
    canKeep: (): Promise<boolean> => update({}),

    /** トークンを、証明に替える。 */
    receive: exchange,

    /** 次に開くまで待たずに、すぐ再確認する。 */
    recheck: async (): Promise<void> => {
      isForced = true;
      await loaded;
      if (isDue()) await (renewal ??= renew().finally(() => (renewal = undefined)));
    },

    /** もう持っている品か。小窓は押された処理の中で開くので、待たずに答える。 */
    owns: (item: string): boolean => usable().some(({ id }) => id === item),

    async items(): Promise<OwnedItem[]> {
      await loaded;
      await keeping;
      // 買ったばかりで、まだ証明に替えられていない。
      if (record?.token !== undefined) {
        await exchange().catch((error: unknown) => {
          if (!claims) throw error;
        });
      } else if (isDue()) {
        renewal ??= renew().finally(() => (renewal = undefined));
        await Promise.race([renewal, new Promise((done) => setTimeout(done, WAIT_MS))]);
      }
      return usable().map((item) => ({ ...item }));
    },
  };
}
